-- 033_edicion_directa_sin_revisar.sql
-- Spec: openspec/changes/edicion-directa-sin-revisar
--
-- Desde 017 toda edicion de fechas espera a que el administrador la aplique,
-- aunque nadie haya revisado todavia la solicitud. En ese caso la espera no
-- protege nada: RRHH va a revisar exactamente esas fechas en la etapa
-- siguiente. Mientras tanto el empleado no ve su cambio y la solicitud puede
-- avanzar con las fechas viejas.
--
-- solicitar_edicion_solicitud aplica ahora el cambio DE INMEDIATO cuando:
--   * la solicitud esta 'pendiente' y sigue en la etapa 'rrhh' (nadie la ha
--     aprobado aun), y
--   * el cambio no acorta la anticipacion que RRHH va a validar (031): el
--     nuevo inicio no se adelanta, o queda a 15 dias o mas de hoy, o la
--     solicitud es urgente / extemporanea y por eso no se le exige.
--
-- En cualquier otro caso se conserva el flujo de 017: la edicion queda
-- 'pendiente' para el administrador. Eso incluye las solicitudes aprobadas
-- (su saldo ya se desconto), las que ya avanzaron a Jefe inmediato o Mesa
-- Directiva (alguien ya autorizo esas fechas), las 'planeada' (no tienen
-- revision en curso) y los cambios que adelantan el inicio a menos de 15 dias.
--
-- La edicion directa queda igual en la bitacora (solicitudes_edicion con
-- antes/despues), valida el saldo como lo hace aplicar_edicion_solicitud,
-- avisa al grupo de WhatsApp y envia al empleado el correo de constancia. La
-- funcion devuelve la edicion: su estado ('aplicada' o 'pendiente') le dice a
-- la interfaz que mostrar. No requiere volver a desplegar Edge Functions.
--
-- Ejecutar despues de 032. Seguro de re-ejecutar.

begin;

create or replace function vacaciones.solicitar_edicion_solicitud(
  p_solicitud_id uuid,
  p_motivo text,
  p_fecha_inicio date,
  p_fecha_fin date,
  p_fecha_reintegro date default null
)
returns vacaciones.solicitudes_edicion
language plpgsql
security definer
set search_path = vacaciones, auth, public
as $$
declare
  solicitud vacaciones.solicitudes_ausencia%rowtype;
  actual vacaciones.solicitudes_ausencia%rowtype;
  resultado vacaciones.solicitudes_edicion%rowtype;
  v_directa boolean;
  v_antes jsonb;
  uso record;
begin
  select * into solicitud
  from vacaciones.solicitudes_ausencia
  where id = p_solicitud_id and eliminado_en is null
  for update;

  if not found then
    raise exception 'La solicitud no existe.';
  end if;

  if not (vacaciones.es_administrador() or solicitud.empleado_id = vacaciones.empleado_actual_id()) then
    raise exception 'Solo puedes pedir la edicion de tus propias solicitudes.';
  end if;

  if solicitud.estado not in ('planeada', 'pendiente', 'aprobada') then
    raise exception 'Una solicitud % no puede editarse.', solicitud.estado;
  end if;

  if coalesce(btrim(p_motivo), '') = '' then
    raise exception 'Indica el motivo de la edicion.';
  end if;

  if p_fecha_inicio is null or p_fecha_fin is null or p_fecha_fin < p_fecha_inicio then
    raise exception 'Revisa las fechas: la fecha final no puede ser anterior a la de inicio.';
  end if;

  if p_fecha_reintegro is not null and p_fecha_reintegro < p_fecha_fin then
    raise exception 'La fecha de reintegro no puede ser anterior a la fecha final.';
  end if;

  if exists (
    select 1 from vacaciones.solicitudes_edicion
    where solicitud_ausencia_id = p_solicitud_id and estado = 'pendiente'
  ) then
    raise exception 'Esta solicitud ya tiene una edicion pendiente de revisar por el administrador.';
  end if;

  -- Sin revisar y sin acortar la anticipacion: no hay nada que el
  -- administrador deba autorizar antes que RRHH.
  v_directa := solicitud.estado = 'pendiente'
    and solicitud.etapa_aprobacion = 'rrhh'
    and (
      p_fecha_inicio >= solicitud.fecha_inicio
      or coalesce(solicitud.comentarios, '') like '[URGENTE]%'
      or solicitud.registro_extemporaneo
      or p_fecha_inicio - (now() at time zone 'America/Mexico_City')::date >= 15
    );

  insert into vacaciones.solicitudes_edicion (
    solicitud_ausencia_id, empleado_id, motivo,
    fecha_inicio_propuesta, fecha_fin_propuesta, fecha_reintegro_propuesta,
    solicitado_por, solicitado_por_nombre
  ) values (
    p_solicitud_id, solicitud.empleado_id, btrim(p_motivo),
    p_fecha_inicio, p_fecha_fin, p_fecha_reintegro,
    auth.uid(), vacaciones.nombre_usuario_actual()
  )
  returning * into resultado;

  if not v_directa then
    perform vacaciones.notificar_edicion(resultado.id);
    return resultado;
  end if;

  v_antes := vacaciones.periodo_solicitud(solicitud.id);

  update vacaciones.solicitudes_ausencia
  set fecha_inicio = p_fecha_inicio,
      fecha_fin = p_fecha_fin,
      fecha_reintegro = p_fecha_reintegro
  where id = solicitud.id
  returning * into actual;

  -- Misma comprobacion de saldo que aplicar_edicion_solicitud (017) para una
  -- solicitud sin aprobar; si no alcanza, no se guarda nada.
  for uso in
    select
      extract(year from fecha_calendario)::integer as anio,
      sum(dias_descontados)::numeric(8,2) as dias
    from vacaciones.v_dias_solicitud_calendario
    where solicitud_ausencia_id = actual.id
    group by extract(year from fecha_calendario)::integer
  loop
    if actual.descuenta_saldo and uso.dias > 0 and not exists (
      select 1 from vacaciones.asignaciones_ausencia a
      where a.empleado_id = actual.empleado_id
        and a.tipo_ausencia_id = actual.tipo_ausencia_id
        and a.anio_asignacion = uso.anio
        and a.eliminado_en is null
        and a.dias_disponibles >= uso.dias
    ) then
      raise exception
        'Saldo insuficiente para el ano %: el nuevo periodo requiere % dia(s) disponibles.',
        uso.anio, uso.dias;
    end if;
  end loop;

  update vacaciones.solicitudes_edicion
  set estado = 'aplicada',
      respuesta = 'Aplicada de inmediato: la solicitud aun no habia sido revisada.',
      resuelto_por = auth.uid(),
      resuelto_por_nombre = 'Aplicación automática',
      resuelto_en = now(),
      valores_anteriores = v_antes,
      valores_nuevos = vacaciones.periodo_solicitud(actual.id)
  where id = resultado.id
  returning * into resultado;

  perform vacaciones.notificar_edicion(resultado.id);
  perform vacaciones.enviar_correo_edicion(resultado.id);
  return resultado;
end;
$$;

comment on function vacaciones.solicitar_edicion_solicitud(uuid, text, date, date, date) is
  'Edicion de fechas de una solicitud. Se aplica de inmediato si esta pendiente en RRHH y no acorta la anticipacion; si no, queda pendiente para el administrador. El estado de la edicion devuelta indica cual fue el caso.';

grant execute on function vacaciones.solicitar_edicion_solicitud(uuid, text, date, date, date)
  to authenticated, service_role;

commit;

-- Ediciones aplicadas de inmediato:
-- select e.nombre_completo, ed.motivo, ed.valores_anteriores, ed.valores_nuevos, ed.resuelto_en
-- from vacaciones.solicitudes_edicion ed
-- join vacaciones.empleados e on e.id = ed.empleado_id
-- where ed.resuelto_por_nombre = 'Aplicación automática'
-- order by ed.resuelto_en desc;
