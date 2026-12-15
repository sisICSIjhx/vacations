-- 034_aprobacion_parcial.sql
-- RRHH y Mesa Directiva pueden aprobar solo una parte del periodo pedido
-- (p. ej. 6 de 10 dias). Al aprobar envian el nuevo inicio/fin, que debe quedar
-- dentro del periodo original: la solicitud se recorta antes de validar
-- anticipacion y saldo, de modo que solo se descuentan los dias aprobados. El
-- recorte queda en el comentario de la revision (historial y aviso al empleado).
-- Sin fechas nuevas la RPC se comporta igual que en 031.
--
-- Ejecutar despues de 033. Seguro de re-ejecutar.

begin;

drop function if exists vacaciones.revisar_solicitud(uuid, text, text, text);

create or replace function vacaciones.revisar_solicitud(
  p_solicitud_id uuid,
  p_etapa text,
  p_decision text,
  p_comentario text default null,
  p_fecha_inicio date default null,
  p_fecha_fin date default null
)
returns vacaciones.solicitudes_ausencia
language plpgsql
security definer
set search_path = vacaciones, auth, public
as $$
declare
  solicitud vacaciones.solicitudes_ausencia%rowtype;
  perfil vacaciones.perfiles_usuario%rowtype;
  es_admin boolean;
  autorizado boolean := false;
  etapa_siguiente text;
  estado_resultante text;
  resultado vacaciones.solicitudes_ausencia%rowtype;
  dias_anticipacion integer;
  uso record;
  v_inicio date;
  v_fin date;
begin
  if p_etapa not in ('rrhh', 'jefe_inmediato', 'mesa_directiva') then
    raise exception 'Etapa no valida: %', p_etapa;
  end if;
  if p_decision not in ('aprobado', 'rechazado') then
    raise exception 'Decision no valida: %', p_decision;
  end if;

  select * into solicitud
  from vacaciones.solicitudes_ausencia
  where id = p_solicitud_id and eliminado_en is null
  for update;

  if not found then
    raise exception 'Solicitud no encontrada.';
  end if;

  if solicitud.etapa_aprobacion <> p_etapa then
    raise exception
      'La solicitud esta en la etapa % y no puede revisarse en %. No se pueden saltar etapas.',
      solicitud.etapa_aprobacion, p_etapa;
  end if;

  -- "planeada" es un balde distinto (historico/CSV, sin revision activa): una
  -- solicitud solo es accionable mientras esta realmente en curso ('pendiente').
  if solicitud.estado <> 'pendiente' then
    raise exception
      'La solicitud no esta en revision activa (estado %).', solicitud.estado;
  end if;

  es_admin := vacaciones.es_administrador();

  if es_admin then
    autorizado := true;
  else
    select * into perfil
    from vacaciones.perfiles_usuario
    where usuario_id = auth.uid()
      and activo
      and eliminado_en is null;

    if found then
      if p_etapa = 'rrhh' and perfil.rol = 'rrhh' then
        autorizado := true;
      elsif p_etapa = 'mesa_directiva' and perfil.rol = 'mesa_directiva' then
        autorizado := true;
      elsif p_etapa = 'jefe_inmediato' and perfil.empleado_id is not null then
        autorizado := exists (
          select 1 from vacaciones.empleados e
          where e.id = solicitud.empleado_id
            and e.jefe_inmediato_id = perfil.empleado_id
            and e.eliminado_en is null
        );
      end if;
    end if;
  end if;

  if not autorizado then
    raise exception 'No tiene autorizacion para revisar esta etapa de la solicitud.';
  end if;

  -- Aprobacion parcial: se recorta el periodo antes de las validaciones.
  if p_fecha_inicio is not null or p_fecha_fin is not null then
    if p_decision <> 'aprobado' or p_etapa not in ('rrhh', 'mesa_directiva') then
      raise exception 'Solo RRHH o Mesa Directiva pueden aprobar una parte del periodo.';
    end if;
    v_inicio := coalesce(p_fecha_inicio, solicitud.fecha_inicio);
    v_fin := coalesce(p_fecha_fin, solicitud.fecha_fin);
    if v_fin < v_inicio or v_inicio < solicitud.fecha_inicio or v_fin > solicitud.fecha_fin then
      raise exception 'El periodo aprobado debe quedar dentro del solicitado (del % al %).',
        to_char(solicitud.fecha_inicio, 'DD/MM/YYYY'), to_char(solicitud.fecha_fin, 'DD/MM/YYYY');
    end if;
    if v_inicio <> solicitud.fecha_inicio or v_fin <> solicitud.fecha_fin then
      if exists (
        select 1 from vacaciones.solicitudes_edicion
        where solicitud_ausencia_id = p_solicitud_id and estado = 'pendiente'
      ) then
        raise exception 'La solicitud tiene un cambio de fechas pendiente: resuelvelo antes de aprobar una parte.';
      end if;
      p_comentario := format('Aprobado parcialmente: del %s al %s (se pidio del %s al %s).',
        to_char(v_inicio, 'DD/MM/YYYY'), to_char(v_fin, 'DD/MM/YYYY'),
        to_char(solicitud.fecha_inicio, 'DD/MM/YYYY'), to_char(solicitud.fecha_fin, 'DD/MM/YYYY'))
        || coalesce(' ' || nullif(btrim(p_comentario), ''), '');
      update vacaciones.solicitudes_ausencia
      set fecha_inicio = v_inicio,
          fecha_fin = v_fin,
          -- El reintegro capturado ya no corresponde si cambia el ultimo dia.
          fecha_reintegro = case when v_fin = solicitud.fecha_fin then fecha_reintegro end
      where id = p_solicitud_id
      returning * into solicitud;
    end if;
  end if;

  if p_etapa = 'rrhh' and p_decision = 'aprobado' then
    if coalesce(solicitud.comentarios, '') not like '[URGENTE]%'
       and not solicitud.registro_extemporaneo then
      if solicitud.solicitado_en is null or not isfinite(solicitud.solicitado_en) then
        raise exception 'La solicitud no tiene fecha de solicitud valida para verificar la anticipacion.';
      end if;

      dias_anticipacion := solicitud.fecha_inicio
        - (solicitud.solicitado_en at time zone 'America/Mexico_City')::date;

      if dias_anticipacion < 15 then
        raise exception
          'La solicitud no cumple la anticipacion minima de 15 dias (faltan % dia(s) de anticipacion).',
          15 - dias_anticipacion;
      end if;
    end if;

    for uso in
      select
        extract(year from fecha_calendario)::integer as anio,
        sum(dias_descontados)::numeric(8,2) as dias
      from vacaciones.v_dias_solicitud_calendario
      where solicitud_ausencia_id = p_solicitud_id
      group by extract(year from fecha_calendario)::integer
    loop
      if solicitud.descuenta_saldo and uso.dias > 0 and not exists (
        select 1 from vacaciones.asignaciones_ausencia a
        where a.empleado_id = solicitud.empleado_id
          and a.tipo_ausencia_id = solicitud.tipo_ausencia_id
          and a.anio_asignacion = uso.anio
          and a.eliminado_en is null
          and a.dias_disponibles >= uso.dias
      ) then
        raise exception
          'Saldo insuficiente para el ano %: la solicitud requiere % dia(s) disponibles.',
          uso.anio, uso.dias;
      end if;
    end loop;
  end if;

  if p_decision = 'rechazado' then
    etapa_siguiente := 'rechazada';
    estado_resultante := 'rechazada';
  elsif p_etapa = 'mesa_directiva' then
    etapa_siguiente := 'aprobada';
    estado_resultante := 'aprobada';
  elsif p_etapa = 'rrhh' then
    -- Sin jefe inmediato no hay quien revise esa etapa, y si el jefe es Mesa
    -- Directiva aprobaria dos veces: en ambos casos pasa directo a Mesa
    -- Directiva en lugar de quedar atascada.
    if exists (
      select 1 from vacaciones.empleados e
      where e.id = solicitud.empleado_id
        and e.jefe_inmediato_id is not null
        and e.eliminado_en is null
        and not vacaciones.es_jefe_mesa_directiva(e.jefe_inmediato_id)
    ) then
      etapa_siguiente := 'jefe_inmediato';
    else
      etapa_siguiente := 'mesa_directiva';
    end if;
    estado_resultante := 'pendiente';
  else
    etapa_siguiente := 'mesa_directiva';
    estado_resultante := 'pendiente';
  end if;

  if estado_resultante = 'aprobada' and solicitud.descuenta_saldo then
    for uso in
      select
        extract(year from fecha_calendario)::integer as anio,
        sum(dias_descontados)::numeric(8,2) as dias
      from vacaciones.v_dias_solicitud_calendario
      where solicitud_ausencia_id = p_solicitud_id
      group by extract(year from fecha_calendario)::integer
    loop
      update vacaciones.asignaciones_ausencia
      set dias_disponibles = dias_disponibles - uso.dias,
          fecha_corte_saldo = current_date
      where empleado_id = solicitud.empleado_id
        and tipo_ausencia_id = solicitud.tipo_ausencia_id
        and anio_asignacion = uso.anio
        and eliminado_en is null
        and dias_disponibles >= uso.dias;

      if not found then
        raise exception 'Saldo insuficiente o asignacion inexistente para el ano %.', uso.anio;
      end if;
    end loop;
  end if;

  update vacaciones.solicitudes_ausencia
  set etapa_aprobacion = etapa_siguiente,
      etapa_rechazo = case when p_decision = 'rechazado' then p_etapa else etapa_rechazo end,
      estado = estado_resultante,
      resuelto_en = case when etapa_siguiente in ('aprobada', 'rechazada') then now() else resuelto_en end,
      resuelto_por = case when etapa_siguiente in ('aprobada', 'rechazada') then auth.uid()::text else resuelto_por end
  where id = p_solicitud_id
  returning * into resultado;

  insert into vacaciones.revisiones_solicitud (
    solicitud_ausencia_id, etapa, decision, estado_resultante, usuario_id, comentario
  ) values (
    p_solicitud_id, p_etapa, p_decision, etapa_siguiente, auth.uid(), p_comentario
  );

  return resultado;
end;
$$;

grant execute on function vacaciones.revisar_solicitud(uuid, text, text, text, date, date)
  to authenticated, service_role;

commit;
