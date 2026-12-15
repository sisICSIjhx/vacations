"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { differenceInCalendarDays, parseISO } from "date-fns";
import { datosDemostracion, revisionesDemostracion } from "../data/demo";
import { obtenerSupabase, supabaseConfigurado } from "../lib/supabase";
import { comentarioConUrgencia, separarUrgencia } from "../lib/urgente";
import { diasVacaciones, siguienteDiaHabil } from "../lib/diaHabil";
import { cambiosDemo, filtrarHistorial, historialSolicitudExistente, puedeVerEvento, type EventoActividad, type FiltrosHistorial } from "../lib/historial";
import { consultarHistorialRemoto } from "../lib/consultarHistorial";
import { cambioSaldo, validarAjusteSaldo } from "../lib/ajusteSaldo";
import { mensajeUsoDerecho, usoDiasPorDerecho } from "../lib/proyeccionSaldo";
import { destinoEdicion, type ResultadoEdicion } from "../lib/edicionDirecta";
import { leerPaginado } from "../lib/leerPaginado";
import type {
  Catalogo,
  DatosVacaciones,
  DecisionRevision,
  EdicionSolicitud,
  Empleado,
  EmpleadoFormulario,
  EstadoSolicitud,
  EtapaAprobacion,
  PerfilUsuario,
  RepeticionFestivo,
  RevisionSolicitud,
  SolicitudAusencia,
  SolicitudFormulario,
} from "../types";

type TipoCatalogo = "sedes" | "proyectos" | "categorias";

const copiarDemo = (): DatosVacaciones => structuredClone(datosDemostracion);

function periodoDesdeJson(valor: unknown): EdicionSolicitud["anterior"] {
  if (!valor || typeof valor !== "object") return undefined;
  const p = valor as Record<string, unknown>;
  return {
    fechaInicio: String(p.fecha_inicio),
    fechaFin: String(p.fecha_fin),
    fechaReintegro: p.fecha_reintegro ? String(p.fecha_reintegro) : undefined,
    dias: p.dias === undefined || p.dias === null ? undefined : Number(p.dias),
  };
}

function edicionDesdeFila(fila: Record<string, unknown>): EdicionSolicitud {
  return {
    id: String(fila.id),
    solicitudId: String(fila.solicitud_ausencia_id),
    empleadoId: String(fila.empleado_id),
    estado: fila.estado as EdicionSolicitud["estado"],
    motivo: String(fila.motivo ?? ""),
    propuesta: {
      fechaInicio: String(fila.fecha_inicio_propuesta),
      fechaFin: String(fila.fecha_fin_propuesta),
      fechaReintegro: fila.fecha_reintegro_propuesta ? String(fila.fecha_reintegro_propuesta) : undefined,
    },
    solicitadoPor: fila.solicitado_por_nombre ? String(fila.solicitado_por_nombre) : undefined,
    solicitadoEn: String(fila.solicitado_en),
    respuesta: fila.respuesta ? String(fila.respuesta) : undefined,
    resueltoPor: fila.resuelto_por_nombre ? String(fila.resuelto_por_nombre) : undefined,
    resueltoEn: fila.resuelto_en ? String(fila.resuelto_en) : undefined,
    anterior: periodoDesdeJson(fila.valores_anteriores),
    nuevo: periodoDesdeJson(fila.valores_nuevos),
  };
}

const ANTICIPACION_MINIMA_DIAS = 15;

// Refleja exactamente la secuencia obligatoria RRHH -> Jefe inmediato -> Mesa
// Directiva que hace cumplir vacaciones.revisar_solicitud en la base de datos.
// Se usa solo en modo demostracion (sin Supabase) para poder probar el flujo
// completo de punta a punta sin una base real.
function siguienteEtapa(etapa: EtapaAprobacion, decision: DecisionRevision, tieneJefe: boolean): { etapa: EtapaAprobacion; estado: EstadoSolicitudResultante } {
  if (decision === "rechazado") return { etapa: "rechazada", estado: "rechazada" };
  if (etapa === "mesa_directiva") return { etapa: "aprobada", estado: "aprobada" };
  if (etapa === "rrhh") return { etapa: tieneJefe ? "jefe_inmediato" : "mesa_directiva", estado: "pendiente" };
  return { etapa: "mesa_directiva", estado: "pendiente" };
}

type EstadoSolicitudResultante = "pendiente" | "aprobada" | "rechazada";

function codigoDesdeNombre(nombre: string) {
  return nombre
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
}

export function useVacationSystem(habilitado: boolean, anio: number, perfil: PerfilUsuario | null = null) {
  const [estadoDatos, setEstadoDatos] = useState(() => {
    const datos = copiarDemo();
    return { datos, eventos: datos.solicitudes.flatMap(s => historialSolicitudExistente(s, [], datos.ediciones.filter(e => e.solicitudId === s.id))) };
  });
  const { datos, eventos: eventosDemo } = estadoDatos;
  const actorDemo = perfil?.nombreVisible ?? "Autor no registrado";
  const setDatos = useCallback((actualizar: DatosVacaciones | ((datos: DatosVacaciones) => DatosVacaciones), ajuste?: { empleadoId?: string; motivo?: string }) => {
    const fecha = new Date().toISOString();
    setEstadoDatos(actual => {
      const siguiente = typeof actualizar === "function" ? actualizar(actual.datos) : actualizar;
      const eventos = cambiosDemo(actual.datos, siguiente, actorDemo, fecha).map(evento =>
        ajuste && evento.modulo === "saldos" && evento.empleadoId === ajuste.empleadoId
          ? { ...evento, actorId: perfil?.usuarioId, motivo: ajuste.motivo?.trim() } : evento);
      return { datos: siguiente, eventos: supabaseConfigurado ? [] : [...actual.eventos, ...eventos] };
    });
  }, [actorDemo, perfil?.usuarioId]);
  const [cargando, setCargando] = useState(supabaseConfigurado);
  const [error, setError] = useState<string | null>(null);
  const [actualizando, setActualizando] = useState(false);

  const cargarDesdeSupabase = useCallback(async () => {
    const supabase = obtenerSupabase();
    if (!supabase || !habilitado) return;

    setCargando(true);
    setError(null);
    const db = supabase.schema("vacaciones");
    const desde = `${anio}-01-01`;
    const hasta = `${anio}-12-31`;
    // Las solicitudes no dependen del año del calendario: RRHH y Mesa Directiva
    // deben ver también las de años siguientes (p. ej. 2027) para revisarlas.
    // La vista trae una fila por día: sin paginar, el límite de 1000 filas
    // dejaba fuera solicitudes (las aprobadas, reescritas al final de la tabla).
    const leerDiasSolicitudes = () => leerPaginado<Record<string, unknown>, { message: string }>((inicio, fin) =>
      db.from("v_dias_solicitud_calendario").select("*")
        .order("solicitud_ausencia_id").order("fecha_calendario")
        .range(inicio, fin));

    const [
      empleadosResultado,
      saldosResultado,
      calendarioResultado,
      festivosResultado,
      sedesResultado,
      proyectosResultado,
      categoriasResultado,
      tiposResultado,
      edicionesResultado,
      cancelacionesResultado,
    ] = await Promise.all([
      db.from("empleados").select("*").is("eliminado_en", null).order("nombre_completo"),
      db.from("v_saldo_vacaciones_empleado").select("*").eq("anio_asignacion", anio),
      // Todos los días de cada solicitud, aunque crucen de año (22 dic – 4 ene):
      // "Días solicitados" es el total del periodo, igual que el aviso de WhatsApp.
      leerDiasSolicitudes(),
      // Los festivos anuales (019) de cualquier año más los de una sola fecha del año.
      db.from("dias_festivos").select("*").is("eliminado_en", null).or(`repeticion.neq.ninguna,and(fecha.gte.${desde},fecha.lte.${hasta})`).order("fecha"),
      db.from("sedes").select("id,codigo,nombre").eq("activo", true).is("eliminado_en", null).order("nombre"),
      db.from("proyectos").select("id,codigo,nombre").eq("activo", true).is("eliminado_en", null).order("nombre"),
      db.from("categorias_empleado").select("id,codigo,nombre,color").eq("activo", true).is("eliminado_en", null).order("nombre"),
      db.from("tipos_ausencia").select("id,codigo,nombre,color").eq("activo", true).is("eliminado_en", null).order("nombre"),
      // RLS: cada quien ve las ediciones de las solicitudes que puede ver (017)
      db.from("solicitudes_edicion").select("*").order("solicitado_en", { ascending: false }),
      // Motivo de los días cancelados (022); la vista de días no lo incluye.
      db.from("solicitudes_ausencia").select("id,motivo_cancelacion,cancelado_por_nombre,cancelado_en").not("motivo_cancelacion", "is", null),
    ]);

    const resultados = [
      empleadosResultado,
      saldosResultado,
      calendarioResultado,
      festivosResultado,
      sedesResultado,
      proyectosResultado,
      categoriasResultado,
      tiposResultado,
      edicionesResultado,
    ];
    // cancelacionesResultado no bloquea la carga: sin la migración 022 la
    // columna no existe y solo se omite el motivo.
    const primerError = resultados.find((resultado) => resultado.error)?.error;
    if (primerError) {
      setError(primerError.message);
      setCargando(false);
      return;
    }

    const sedes = (sedesResultado.data ?? []) as Catalogo[];
    const proyectos = (proyectosResultado.data ?? []) as Catalogo[];
    const categorias = (categoriasResultado.data ?? []) as Catalogo[];
    const tiposAusencia = (tiposResultado.data ?? []) as Catalogo[];
    const sedePorId = new Map(sedes.map((item) => [item.id, item.nombre]));
    const proyectoPorId = new Map(proyectos.map((item) => [item.id, item.nombre]));
    const categoriaPorId = new Map(categorias.map((item) => [item.id, item.nombre]));
    const saldoPorEmpleado = new Map((saldosResultado.data ?? []).map((saldo: Record<string, unknown>) => [String(saldo.empleado_id), saldo]));
    const nombrePorEmpleado = new Map(
      (empleadosResultado.data ?? []).map((fila: Record<string, unknown>) => [String(fila.id), String(fila.nombre_completo)]),
    );

    const empleados: Empleado[] = (empleadosResultado.data ?? []).map((fila: Record<string, unknown>) => {
      const saldo = saldoPorEmpleado.get(String(fila.id)) as Record<string, unknown> | undefined;
      const jefeInmediatoId = fila.jefe_inmediato_id ? String(fila.jefe_inmediato_id) : undefined;
      return {
        id: String(fila.id),
        organizacionId: String(fila.organizacion_id),
        numeroEmpleado: String(fila.numero_empleado),
        nombre: String(fila.nombre_completo),
        correo: fila.correo_electronico ? String(fila.correo_electronico) : undefined,
        telefonoWhatsapp: fila.telefono_whatsapp ? String(fila.telefono_whatsapp) : undefined,
        curp: fila.curp ? String(fila.curp) : undefined,
        nss: fila.nss ? String(fila.nss) : undefined,
        color: String(fila.color_calendario ?? "#2563EB"),
        sedeId: fila.sede_id ? String(fila.sede_id) : undefined,
        sede: sedePorId.get(String(fila.sede_id)) ?? "Sin sede",
        proyectoId: fila.proyecto_id ? String(fila.proyecto_id) : undefined,
        proyecto: proyectoPorId.get(String(fila.proyecto_id)) ?? "Sin proyecto",
        categoriaId: fila.categoria_id ? String(fila.categoria_id) : undefined,
        categoria: categoriaPorId.get(String(fila.categoria_id)) ?? "Sin categoría",
        fechaIngreso: fila.fecha_ingreso ? String(fila.fecha_ingreso) : undefined,
        estado: fila.estado === "inactivo" ? "inactivo" : "activo",
        jefeInmediatoId,
        jefeInmediato: jefeInmediatoId ? nombrePorEmpleado.get(jefeInmediatoId) : undefined,
        diaDescanso: fila.dia_descanso === null || fila.dia_descanso === undefined ? undefined : Number(fila.dia_descanso),
        saldo: {
          anio,
          diasPorDerecho: Number(saldo?.dias_por_derecho ?? 0),
          diasAcumulados: Number(saldo?.dias_acumulados_a_fecha ?? 0),
          diasDisponibles: Number(saldo?.dias_disponibles ?? 0),
          diasTomados: Number(saldo?.dias_tomados_anio ?? 0),
          diasPlaneados: Number(saldo?.dias_planeados ?? 0),
          diasPendientes: Number(saldo?.dias_pendientes ?? 0),
          fechaCorte: String(saldo?.fecha_corte_saldo ?? `${anio}-01-01`),
          registrado: Boolean(saldo),
        },
      };
    });

    const cancelacionPorId = new Map((cancelacionesResultado.error ? [] : cancelacionesResultado.data ?? []).map((fila: Record<string, unknown>) => [String(fila.id), {
      motivo: String(fila.motivo_cancelacion),
      canceladoPor: fila.cancelado_por_nombre ? String(fila.cancelado_por_nombre) : undefined,
      canceladoEn: fila.cancelado_en ? String(fila.cancelado_en) : undefined,
    }]));
    const solicitudesPorId = new Map<string, SolicitudAusencia>();
    for (const fila of calendarioResultado.data ?? []) {
      const id = String(fila.solicitud_ausencia_id);
      const actual = solicitudesPorId.get(id);
      if (!actual) {
        solicitudesPorId.set(id, {
          id,
          organizacionId: String(fila.organizacion_id),
          empleadoId: String(fila.empleado_id),
          tipoAusenciaId: String(fila.tipo_ausencia_id),
          nombreEmpleado: String(fila.nombre_completo),
          colorEmpleado: String(fila.color_calendario ?? "#2563EB"),
          fechaSolicitud: fila.solicitado_en ? String(fila.solicitado_en) : undefined,
          fechaInicio: String(fila.fecha_inicio),
          fechaFin: String(fila.fecha_fin),
          fechaReintegro: fila.fecha_reintegro ? String(fila.fecha_reintegro) : undefined,
          estado: fila.estado as EstadoSolicitud,
          etapaAprobacion: (fila.etapa_aprobacion as SolicitudAusencia["etapaAprobacion"]) ?? "rrhh",
          etapaRechazo: fila.etapa_rechazo ? (fila.etapa_rechazo as SolicitudAusencia["etapaRechazo"]) : undefined,
          dias: Number(fila.dias_descontados ?? 0),
          comentarios: fila.comentarios ? String(fila.comentarios) : undefined,
          origen: fila.origen as SolicitudAusencia["origen"],
          registroExtemporaneo: fila.registro_extemporaneo === true,
          cancelacion: cancelacionPorId.get(id),
        });
      } else {
        actual.dias += Number(fila.dias_descontados ?? 0);
      }
    }

    setDatos({
      empleados,
      solicitudes: [...solicitudesPorId.values()],
      diasFestivos: (festivosResultado.data ?? []).map((fila: Record<string, unknown>) => ({
        id: String(fila.id),
        fecha: String(fila.fecha),
        nombre: String(fila.nombre),
        sedeId: fila.sede_id ? String(fila.sede_id) : undefined,
        repeticion: (fila.repeticion ?? "ninguna") as RepeticionFestivo,
      })),
      ediciones: (edicionesResultado.data ?? []).map(edicionDesdeFila),
      sedes,
      proyectos,
      categorias,
      tiposAusencia,
    });
    setCargando(false);
  }, [anio, habilitado, setDatos]);

  useEffect(() => {
    if (!supabaseConfigurado || !habilitado) return;
    const temporizador = window.setTimeout(() => void cargarDesdeSupabase(), 0);
    return () => window.clearTimeout(temporizador);
  }, [cargarDesdeSupabase, setDatos, actorDemo, habilitado]);

  const guardarEmpleado = useCallback(async (formulario: EmpleadoFormulario) => {
    const errorValidacion = validarAjusteSaldo(formulario, perfil);
    if (errorValidacion) { setError(errorValidacion); return false; }
    const soloSaldo = perfil?.rol === "mesa_directiva";
    const guardarSaldo = !formulario.saldoAnterior || cambioSaldo(formulario);
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => {
        const existente = formulario.id ? actual.empleados.find((item) => item.id === formulario.id) : undefined;
        const sede = actual.sedes.find((item) => item.id === formulario.sedeId)?.nombre ?? "Sin sede";
        const proyecto = actual.proyectos.find((item) => item.id === formulario.proyectoId)?.nombre ?? "Sin proyecto";
        const categoria = actual.categorias.find((item) => item.id === formulario.categoriaId)?.nombre ?? "Sin categoría";
        const jefeInmediato = actual.empleados.find((item) => item.id === formulario.jefeInmediatoId)?.nombre;
        const empleado: Empleado = {
          id: formulario.id ?? `emp-${Date.now()}`,
          organizacionId: existente?.organizacionId ?? "org-icsi",
          numeroEmpleado: formulario.numeroEmpleado,
          nombre: formulario.nombre,
          correo: formulario.correo || undefined,
          telefonoWhatsapp: formulario.telefonoWhatsapp || undefined,
          curp: formulario.curp || undefined,
          nss: formulario.nss || undefined,
          color: formulario.color,
          sedeId: formulario.sedeId || undefined,
          sede,
          proyectoId: formulario.proyectoId || undefined,
          proyecto,
          categoriaId: formulario.categoriaId || undefined,
          categoria,
          fechaIngreso: formulario.fechaIngreso || undefined,
          estado: existente?.estado ?? "activo",
          jefeInmediatoId: formulario.jefeInmediatoId || undefined,
          jefeInmediato,
          diaDescanso: formulario.diaDescanso === "" ? undefined : Number(formulario.diaDescanso),
          ...(soloSaldo && existente ? existente : {}),
          saldo: !guardarSaldo && existente ? existente.saldo : {
            anio,
            diasPorDerecho: formulario.diasPorDerecho,
            diasAcumulados: formulario.diasAcumulados,
            diasDisponibles: formulario.diasDisponibles,
            diasTomados: existente?.saldo.diasTomados ?? 0,
            diasPlaneados: existente?.saldo.diasPlaneados ?? 0,
            diasPendientes: existente?.saldo.diasPendientes ?? 0,
            fechaCorte: new Date().toISOString().slice(0, 10),
            registrado: true,
          },
        };
        return {
          ...actual,
          empleados: existente
            ? actual.empleados.map((item) => (item.id === empleado.id ? empleado : item))
            : [...actual.empleados, empleado],
        };
      }, { empleadoId: formulario.id, motivo: formulario.motivoAjuste });
      setActualizando(false);
      return true;
    }

    const db = supabase.schema("vacaciones");
    const { data: organizacion } = datos.empleados[0]?.organizacionId
      ? { data: { id: datos.empleados[0].organizacionId } }
      : await db.from("organizaciones").select("id").eq("codigo", "ICSI").single();
    const organizacionId = organizacion?.id;
    if (!organizacionId) {
      setError("No se encontró la organización ICSI.");
      setActualizando(false);
      return false;
    }

    const payload = {
      organizacion_id: organizacionId,
      numero_empleado: formulario.numeroEmpleado,
      nombre_completo: formulario.nombre,
      correo_electronico: formulario.correo || null,
      telefono_whatsapp: formulario.telefonoWhatsapp || null,
      curp: formulario.curp ? formulario.curp.toUpperCase() : null,
      nss: formulario.nss || null,
      color_calendario: formulario.color,
      sede_id: formulario.sedeId || null,
      proyecto_id: formulario.proyectoId || null,
      categoria_id: formulario.categoriaId || null,
      fecha_ingreso: formulario.fechaIngreso || null,
      jefe_inmediato_id: formulario.jefeInmediatoId || null,
      dia_descanso: formulario.diaDescanso === "" ? null : Number(formulario.diaDescanso),
    };

    let empleadoId = formulario.id;
    let operacionCorrecta = true;
    if (empleadoId && !soloSaldo) {
      const { error: updateError } = await db.from("empleados").update(payload).eq("id", empleadoId);
      if (updateError) {
        setError(updateError.message);
        operacionCorrecta = false;
      }
    } else if (!empleadoId && !soloSaldo) {
      const { data, error: insertError } = await db.from("empleados").insert(payload).select("id").single();
      if (insertError) {
        setError(insertError.message);
        operacionCorrecta = false;
      }
      empleadoId = data?.id;
    }

    if (empleadoId && operacionCorrecta && guardarSaldo) {
        const { error: saldoError } = await db.rpc("guardar_saldo_vacaciones", {
          p_empleado_id: empleadoId,
          p_anio: anio,
          p_dias_por_derecho: formulario.diasPorDerecho,
          p_dias_acumulados: formulario.diasAcumulados,
          p_dias_disponibles: formulario.diasDisponibles,
          p_anteriores: formulario.saldoAnterior ?? null,
          p_motivo: formulario.motivoAjuste?.trim() || null,
        });
        if (saldoError) {
          setError(saldoError.message);
          operacionCorrecta = false;
        }
    }
    if (operacionCorrecta) await cargarDesdeSupabase();
    setActualizando(false);
    return operacionCorrecta;
  }, [anio, cargarDesdeSupabase, datos.empleados, perfil, setDatos]);

  const guardarSolicitud = useCallback(async (formulario: SolicitudFormulario) => {
    setActualizando(true);
    setError(null);
    const empleado = datos.empleados.find((item) => item.id === formulario.empleadoId);
    if (!empleado) {
      setError("Selecciona un empleado válido.");
      setActualizando(false);
      return false;
    }
    const dias = diasVacaciones(formulario.fechaInicio, formulario.fechaFin, empleado.diaDescanso, datos.diasFestivos, empleado.sedeId);
    // El reintegro lo elige quien captura (por defecto, el siguiente día laboral
    // del empleado) y puede coincidir con la fecha final, pero no ser anterior.
    const fechaReintegro = formulario.fechaReintegro || siguienteDiaHabil(formulario.fechaFin, empleado.diaDescanso, datos.diasFestivos, empleado.sedeId);
    if (fechaReintegro < formulario.fechaFin) {
      setError("La fecha de reintegro no puede ser anterior a la fecha final.");
      setActualizando(false);
      return false;
    }
    const tipoVacaciones = datos.tiposAusencia.find((item) => item.codigo === "VACACIONES") ?? datos.tiposAusencia[0];
    const supabase = obtenerSupabase();
    if (!supabase) {
      const existente = formulario.id ? datos.solicitudes.find((item) => item.id === formulario.id) : undefined;
      if (formulario.id && existente?.etapaAprobacion !== "rrhh") {
        setError("La solicitud ya inició su revisión y no puede editarse.");
        setActualizando(false);
        return false;
      }
      if (formulario.urgente && !formulario.comentarios.trim()) {
        setError("Las solicitudes extraordinarias requieren un comentario que explique el motivo.");
        setActualizando(false);
        return false;
      }
      const extemporanea = Boolean(formulario.extemporanea && !formulario.id);
      const descuenta = !extemporanea || formulario.descontarSaldo !== false;
      const aprobadaDirecto = extemporanea && formulario.yaAprobada !== false;
      if (descuenta && dias > empleado.saldo.diasDisponibles) {
        setError(`Saldo insuficiente: la solicitud requiere ${dias} día(s) y el empleado tiene ${empleado.saldo.diasDisponibles} disponible(s).`);
        setActualizando(false);
        return false;
      }
      // Regla del aniversario (028): la base la valida con un disparador.
      const usoDerecho = descuenta ? usoDiasPorDerecho(formulario, empleado, datos.solicitudes, datos.diasFestivos, formulario.id) : null;
      if (usoDerecho?.excedido) {
        setError(mensajeUsoDerecho(usoDerecho));
        setActualizando(false);
        return false;
      }
      setDatos((actual) => ({
        ...actual,
        solicitudes: formulario.id
          ? actual.solicitudes.map((item) => item.id === formulario.id ? {
              ...item,
              empleadoId: empleado.id,
              nombreEmpleado: empleado.nombre,
              colorEmpleado: empleado.color,
              fechaInicio: formulario.fechaInicio,
              fechaFin: formulario.fechaFin,
              fechaReintegro,
              dias,
              comentarios: comentarioConUrgencia(formulario.comentarios, formulario.urgente) || undefined,
            } : item)
          : [...actual.solicitudes, {
              id: `sol-${Date.now()}`,
              empleadoId: empleado.id,
              nombreEmpleado: empleado.nombre,
              colorEmpleado: empleado.color,
              fechaSolicitud: extemporanea && formulario.fechaSolicitud ? `${formulario.fechaSolicitud}T12:00:00.000Z` : new Date().toISOString(),
              fechaInicio: formulario.fechaInicio,
              fechaFin: formulario.fechaFin,
              fechaReintegro,
              estado: aprobadaDirecto ? "aprobada" as const : "pendiente" as const,
              etapaAprobacion: aprobadaDirecto ? "aprobada" as const : "rrhh" as const,
              dias,
              comentarios: comentarioConUrgencia(formulario.comentarios, formulario.urgente) || undefined,
              origen: "empleado" as const,
              registroExtemporaneo: extemporanea,
            }],
        empleados: aprobadaDirecto && descuenta
          ? actual.empleados.map((item) => item.id === empleado.id ? {
              ...item,
              saldo: { ...item.saldo, diasDisponibles: item.saldo.diasDisponibles - dias, diasTomados: item.saldo.diasTomados + dias },
            } : item)
          : actual.empleados,
      }));
      setActualizando(false);
      return true;
    }

    if (formulario.extemporanea && !formulario.id) {
      const { error: rpcError } = await supabase.schema("vacaciones").rpc("registrar_solicitud_extemporanea", {
        p_empleado_id: empleado.id,
        p_tipo_ausencia_id: tipoVacaciones?.id,
        p_fecha_inicio: formulario.fechaInicio,
        p_fecha_fin: formulario.fechaFin,
        p_fecha_reintegro: fechaReintegro,
        p_comentarios: comentarioConUrgencia(formulario.comentarios, formulario.urgente) || null,
        p_solicitado_en: formulario.fechaSolicitud || null,
        p_ya_aprobada: formulario.yaAprobada !== false,
        p_descontar_saldo: formulario.descontarSaldo !== false,
      });
      if (rpcError) setError(rpcError.message);
      else await cargarDesdeSupabase();
      setActualizando(false);
      return !rpcError;
    }

    const { error: rpcError } = await supabase.schema("vacaciones").rpc("guardar_solicitud_vacaciones", {
      p_empleado_id: empleado.id,
      p_tipo_ausencia_id: tipoVacaciones?.id,
      p_fecha_inicio: formulario.fechaInicio,
      p_fecha_fin: formulario.fechaFin,
      p_fecha_reintegro: fechaReintegro,
      p_comentarios: comentarioConUrgencia(formulario.comentarios, formulario.urgente) || null,
      p_solicitud_id: formulario.id ?? null,
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos, datos.diasFestivos, datos.empleados, datos.solicitudes, datos.tiposAusencia]);

  const [revisionesDemo, setRevisionesDemo] = useState<Record<string, RevisionSolicitud[]>>(() => structuredClone(revisionesDemostracion));

  // periodo: aprobación parcial de RRHH/Mesa Directiva (034), dentro del periodo pedido.
  const revisarSolicitud = useCallback(async (id: string, etapa: Exclude<EtapaAprobacion, "aprobada" | "rechazada">, decision: DecisionRevision, comentario?: string, periodo?: { fechaInicio: string; fechaFin: string }) => {
    setActualizando(true);
    setError(null);
    const original = datos.solicitudes.find((item) => item.id === id);
    if (!original) {
      setError("La solicitud no existe.");
      setActualizando(false);
      return false;
    }
    const empleadoSolicitud = datos.empleados.find((item) => item.id === original.empleadoId);
    const recortada = periodo && (periodo.fechaInicio !== original.fechaInicio || periodo.fechaFin !== original.fechaFin);
    const solicitud = recortada ? {
      ...original,
      ...periodo,
      fechaReintegro: periodo.fechaFin === original.fechaFin ? original.fechaReintegro : undefined,
      dias: diasVacaciones(periodo.fechaInicio, periodo.fechaFin, empleadoSolicitud?.diaDescanso, datos.diasFestivos, empleadoSolicitud?.sedeId),
    } : original;
    if (solicitud.etapaAprobacion !== etapa) {
      setError(`La solicitud está en la etapa ${solicitud.etapaAprobacion} y no puede revisarse en ${etapa}. No se pueden saltar etapas.`);
      setActualizando(false);
      return false;
    }
    if (solicitud.estado !== "pendiente") {
      setError(`La solicitud no está en revisión activa (estado ${solicitud.estado}).`);
      setActualizando(false);
      return false;
    }

    const supabase = obtenerSupabase();
    if (!supabase) {
      if (etapa === "rrhh" && decision === "aprobado") {
        const diasAnticipacion = differenceInCalendarDays(parseISO(solicitud.fechaInicio), new Date());
        if (diasAnticipacion < ANTICIPACION_MINIMA_DIAS && !separarUrgencia(solicitud.comentarios).urgente && !solicitud.registroExtemporaneo) {
          setError(`La solicitud no cumple la anticipación mínima de ${ANTICIPACION_MINIMA_DIAS} días (faltan ${ANTICIPACION_MINIMA_DIAS - diasAnticipacion} día(s)).`);
          setActualizando(false);
          return false;
        }
        const empleado = datos.empleados.find((item) => item.id === solicitud.empleadoId);
        if (empleado && solicitud.dias > empleado.saldo.diasDisponibles) {
          setError(`Saldo insuficiente: la solicitud requiere ${solicitud.dias} día(s) y el empleado tiene ${empleado.saldo.diasDisponibles} disponible(s).`);
          setActualizando(false);
          return false;
        }
      }
      const { etapa: etapaSiguiente, estado: estadoResultante } = siguienteEtapa(
        etapa,
        decision,
        Boolean(datos.empleados.find((item) => item.id === solicitud.empleadoId)?.jefeInmediatoId),
      );
      setDatos((actual) => ({
        ...actual,
        solicitudes: actual.solicitudes.map((item) => item.id === id ? {
          ...item,
          ...(recortada ? { fechaInicio: solicitud.fechaInicio, fechaFin: solicitud.fechaFin, fechaReintegro: solicitud.fechaReintegro, dias: solicitud.dias } : {}),
          etapaAprobacion: etapaSiguiente,
          etapaRechazo: decision === "rechazado" ? etapa : item.etapaRechazo,
          estado: estadoResultante,
        } : item),
        empleados: estadoResultante === "aprobada"
          ? actual.empleados.map((empleado) => empleado.id === solicitud.empleadoId ? {
              ...empleado,
              saldo: {
                ...empleado.saldo,
                diasDisponibles: empleado.saldo.diasDisponibles - solicitud.dias,
                diasTomados: empleado.saldo.diasTomados + solicitud.dias,
              },
            } : empleado)
          : actual.empleados,
      }));
      setRevisionesDemo((actual) => ({
        ...actual,
        [id]: [...(actual[id] ?? []), {
          id: `rev-${Date.now()}`,
          solicitudId: id,
          etapa,
          decision,
          estadoResultante,
          comentario: [recortada && `Aprobado parcialmente: del ${solicitud.fechaInicio} al ${solicitud.fechaFin} (se pidió del ${original.fechaInicio} al ${original.fechaFin}).`, comentario].filter(Boolean).join(" ") || undefined,
          nombreRevisor: actorDemo,
          creadoEn: new Date().toISOString(),
        }],
      }));
      setActualizando(false);
      return true;
    }

    const { error: rpcError } = await supabase.schema("vacaciones").rpc("revisar_solicitud", {
      p_solicitud_id: id,
      p_etapa: etapa,
      p_decision: decision,
      p_comentario: comentario || null,
      ...(recortada ? { p_fecha_inicio: periodo.fechaInicio, p_fecha_fin: periodo.fechaFin } : {}),
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos, actorDemo, datos.empleados, datos.solicitudes, datos.diasFestivos]);

  const obtenerRevisiones = useCallback(async (solicitudId: string): Promise<RevisionSolicitud[]> => {
    const supabase = obtenerSupabase();
    if (!supabase) return revisionesDemo[solicitudId] ?? [];

    const { data, error: consultaError } = await supabase
      .schema("vacaciones")
      .from("revisiones_solicitud")
      .select("id, etapa, decision, estado_resultante, comentario, creado_en, usuario_id, perfiles_usuario(nombre_visible)")
      .eq("solicitud_ausencia_id", solicitudId)
      .order("creado_en", { ascending: true });
    if (consultaError) {
      setError(consultaError.message);
      return [];
    }
    return (data ?? []).map((fila: Record<string, unknown>) => ({
      id: String(fila.id),
      solicitudId,
      etapa: fila.etapa as RevisionSolicitud["etapa"],
      decision: fila.decision as RevisionSolicitud["decision"],
      estadoResultante: String(fila.estado_resultante),
      comentario: fila.comentario ? String(fila.comentario) : undefined,
      creadoEn: String(fila.creado_en),
      nombreRevisor: (fila.perfiles_usuario as { nombre_visible?: string } | null)?.nombre_visible,
    }));
  }, [revisionesDemo]);

  // Solo administrador (030): cambia o quita el comentario de una revisión ya
  // registrada, con motivo; la decisión y el estado no cambian.
  const editarComentarioRevision = useCallback(async (revision: RevisionSolicitud, comentario: string, motivo: string) => {
    setActualizando(true);
    setError(null);
    const texto = comentario.trim();
    if (!motivo.trim()) {
      setError("Indica el motivo del cambio.");
      setActualizando(false);
      return false;
    }
    if (revision.decision === "rechazado" && !texto) {
      setError("Un rechazo debe conservar su motivo: corrige el texto en lugar de quitarlo.");
      setActualizando(false);
      return false;
    }
    const supabase = obtenerSupabase();
    if (!supabase) {
      setRevisionesDemo((actual) => ({
        ...actual,
        [revision.solicitudId]: (actual[revision.solicitudId] ?? []).map((item) => item.id === revision.id ? { ...item, comentario: texto || undefined } : item),
      }));
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("editar_comentario_revision", {
      p_revision_id: revision.id,
      p_comentario: texto || null,
      p_motivo: motivo.trim(),
    });
    if (rpcError) setError(rpcError.message);
    setActualizando(false);
    return !rpcError;
  }, []);

  const consultarHistorial =useCallback(async (filtros: FiltrosHistorial) => {
    if (supabaseConfigurado) return consultarHistorialRemoto(filtros);
    const decisiones: EventoActividad[] = Object.values(revisionesDemo).flat().map(r => {
      const solicitud = datos.solicitudes.find(s => s.id === r.solicitudId);
      const anterior = eventosDemo.find(e => e.solicitudId === r.solicitudId);
      return { id: `revision:${r.id}`, ocurridoEn: r.creadoEn, actor: r.nombreRevisor ?? "Autor no registrado", modulo: "solicitudes", entidad: "revisiones_solicitud", registroId: r.id, solicitudId: r.solicitudId, empleadoId: solicitud?.empleadoId ?? anterior?.empleadoId, sujeto: anterior?.sujeto ?? solicitud?.nombreEmpleado ?? "Solicitud", accion: r.decision === "aprobado" ? "aprobacion" : "rechazo", motivo: r.comentario, anteriores: {}, nuevos: { etapa: r.etapa, estado_resultante: r.estadoResultante } };
    });
    return filtrarHistorial([...eventosDemo, ...decisiones].filter(e => puedeVerEvento(e, perfil, datos)), filtros);
  }, [datos, eventosDemo, perfil, revisionesDemo]);

  const eliminarSolicitud = useCallback(async (id: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, solicitudes: actual.solicitudes.filter((item) => item.id !== id) }));
      setActualizando(false);
      return true;
    }
    const { error: deleteError } = await supabase.schema("vacaciones").from("solicitudes_ausencia").delete().eq("id", id);
    if (deleteError) setError(deleteError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !deleteError;
  }, [cargarDesdeSupabase, setDatos]);

  // El empleado elimina su propia solicitud mientras no esté aprobada (032).
  // No tiene DELETE por RLS: la RPC valida que sea suya y que siga planeada o
  // pendiente. Sus días nunca se descontaron, así que el saldo no cambia.
  const eliminarSolicitudPropia = useCallback(async (id: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({
        ...actual,
        solicitudes: actual.solicitudes.filter((item) => item.id !== id),
        // Igual que 025: la edición pendiente se cierra al eliminar la solicitud.
        ediciones: actual.ediciones.map((item) => item.solicitudId === id && item.estado === "pendiente"
          ? { ...item, estado: "rechazada" as const, respuesta: "Cerrada automáticamente: la solicitud de vacaciones fue eliminada.", resueltoPor: "Sistema", resueltoEn: new Date().toISOString() }
          : item),
      }));
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("eliminar_solicitud_no_aprobada", { p_solicitud_id: id });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos]);

  const cambiarEstadoSolicitud = useCallback(async (id: string, estado: EstadoSolicitud) => {
    setActualizando(true);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, solicitudes: actual.solicitudes.map((solicitud) => solicitud.id === id ? { ...solicitud, estado } : solicitud) }));
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("cambiar_estado_solicitud", {
      p_solicitud_id: id,
      p_estado_nuevo: estado,
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos]);

  // Cancela los días de una solicitud aprobada sin eliminarla (022): queda
  // 'cancelada' en el historial, los días vuelven al saldo y el empleado recibe
  // el motivo por correo.
  const cancelarDiasSolicitud = useCallback(async (id: string, motivo: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => {
        const solicitud = actual.solicitudes.find((item) => item.id === id);
        if (!solicitud || solicitud.estado !== "aprobada") return actual;
        return {
          ...actual,
          solicitudes: actual.solicitudes.map((item) => item.id === id ? { ...item, estado: "cancelada", cancelacion: { motivo: motivo.trim(), canceladoPor: actorDemo, canceladoEn: new Date().toISOString() } } : item),
          empleados: actual.empleados.map((empleado) => empleado.id === solicitud.empleadoId
            ? { ...empleado, saldo: { ...empleado.saldo, diasDisponibles: empleado.saldo.diasDisponibles + solicitud.dias, diasTomados: Math.max(empleado.saldo.diasTomados - solicitud.dias, 0) } }
            : empleado),
        };
      });
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("cancelar_dias_solicitud", {
      p_solicitud_id: id,
      p_motivo: motivo.trim(),
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos, actorDemo]);

  const cambiarEstadoEmpleado = useCallback(async (id: string, estado: "activo" | "inactivo") => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, empleados: actual.empleados.map((item) => item.id === id ? { ...item, estado } : item) }));
      setActualizando(false);
      return true;
    }
    const { error: updateError } = await supabase.schema("vacaciones").from("empleados").update({ estado }).eq("id", id);
    if (updateError) setError(updateError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !updateError;
  }, [cargarDesdeSupabase, setDatos]);

  const eliminarEmpleado = useCallback(async (id: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, empleados: actual.empleados.filter((item) => item.id !== id) }));
      setActualizando(false);
      return true;
    }
    // DELETE directo: un disparador en la base lo convierte en borrado logico
    // (marca eliminado_en) en vez de eliminar la fila físicamente.
    const { error: deleteError } = await supabase.schema("vacaciones").from("empleados").delete().eq("id", id);
    if (deleteError) setError(deleteError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !deleteError;
  }, [cargarDesdeSupabase, setDatos]);

  const guardarCatalogo = useCallback(async (tipo: TipoCatalogo, entrada: { id?: string; nombre: string }) => {
    const limpio = entrada.nombre.trim();
    if (!limpio) return false;
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({
        ...actual,
        [tipo]: entrada.id
          ? actual[tipo].map((item) => (item.id === entrada.id ? { ...item, nombre: limpio, codigo: codigoDesdeNombre(limpio) } : item))
          : [...actual[tipo], { id: `${tipo}-${Date.now()}`, nombre: limpio, codigo: codigoDesdeNombre(limpio) }],
      }));
      setActualizando(false);
      return true;
    }

    const tabla = tipo === "categorias" ? "categorias_empleado" : tipo;
    const db = supabase.schema("vacaciones");

    if (entrada.id) {
      const { error: updateError } = await db.from(tabla).update({ nombre: limpio, codigo: codigoDesdeNombre(limpio) }).eq("id", entrada.id);
      if (updateError) setError(updateError.message);
      else await cargarDesdeSupabase();
      setActualizando(false);
      return !updateError;
    }

    const { data: organizacion } = datos.empleados[0]?.organizacionId
      ? { data: { id: datos.empleados[0].organizacionId } }
      : await db.from("organizaciones").select("id").eq("codigo", "ICSI").single();
    const organizacionId = organizacion?.id;
    if (!organizacionId) {
      setError("No se encontró la organización ICSI.");
      setActualizando(false);
      return false;
    }
    const { error: insertError } = await db.from(tabla).insert({ organizacion_id: organizacionId, nombre: limpio, codigo: codigoDesdeNombre(limpio) });
    if (insertError) setError(insertError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !insertError;
  }, [cargarDesdeSupabase, setDatos, datos.empleados]);

  const eliminarCatalogo = useCallback(async (tipo: TipoCatalogo, id: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, [tipo]: actual[tipo].filter((item) => item.id !== id) }));
      setActualizando(false);
      return true;
    }
    const tabla = tipo === "categorias" ? "categorias_empleado" : tipo;
    const db = supabase.schema("vacaciones");
    // DELETE directo: un disparador en la base lo convierte en borrado logico
    // (marca eliminado_en) en vez de eliminar la fila físicamente.
    const { error: deleteError } = await db.from(tabla).delete().eq("id", id);
    if (deleteError) setError(deleteError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !deleteError;
  }, [cargarDesdeSupabase, setDatos]);

  const guardarFestivo = useCallback(async (entrada: { id?: string; fecha: string; nombre: string; repeticion: RepeticionFestivo }) => {
    const nombre = entrada.nombre.trim();
    if (!nombre || !entrada.fecha) return false;
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({
        ...actual,
        diasFestivos: entrada.id
          ? actual.diasFestivos.map((item) => (item.id === entrada.id ? { ...item, fecha: entrada.fecha, nombre, repeticion: entrada.repeticion } : item))
          : [...actual.diasFestivos, { id: `festivo-${Date.now()}`, fecha: entrada.fecha, nombre, repeticion: entrada.repeticion }],
      }));
      setActualizando(false);
      return true;
    }

    const db = supabase.schema("vacaciones");
    if (entrada.id) {
      const { error: updateError } = await db.from("dias_festivos").update({ fecha: entrada.fecha, nombre, repeticion: entrada.repeticion }).eq("id", entrada.id);
      if (updateError) setError(updateError.message);
      else await cargarDesdeSupabase();
      setActualizando(false);
      return !updateError;
    }

    const { data: organizacion } = datos.empleados[0]?.organizacionId
      ? { data: { id: datos.empleados[0].organizacionId } }
      : await db.from("organizaciones").select("id").eq("codigo", "ICSI").single();
    const organizacionId = organizacion?.id;
    if (!organizacionId) {
      setError("No se encontró la organización ICSI.");
      setActualizando(false);
      return false;
    }
    const { error: insertError } = await db.from("dias_festivos").insert({ organizacion_id: organizacionId, fecha: entrada.fecha, nombre, repeticion: entrada.repeticion });
    if (insertError) setError(insertError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !insertError;
  }, [cargarDesdeSupabase, setDatos, datos.empleados]);

  const eliminarFestivo = useCallback(async (id: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({ ...actual, diasFestivos: actual.diasFestivos.filter((item) => item.id !== id) }));
      setActualizando(false);
      return true;
    }
    const { error: deleteError } = await supabase.schema("vacaciones").from("dias_festivos").delete().eq("id", id);
    if (deleteError) setError(deleteError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !deleteError;
  }, [cargarDesdeSupabase, setDatos]);

  // ---- Solicitudes de edicion (017) ----
  // El empleado (o el administrador en su nombre) pide el cambio; solo el
  // administrador lo aplica (pudiendo ajustar las fechas) o lo rechaza.
  const solicitarEdicion = useCallback(async (solicitudId: string, propuesta: { fechaInicio: string; fechaFin: string; fechaReintegro: string; motivo: string }): Promise<ResultadoEdicion | null> => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      const solicitud = datos.solicitudes.find((item) => item.id === solicitudId);
      // Misma regla que la RPC (033): sin revisar y sin acortar la anticipación, se aplica de inmediato.
      const directa = Boolean(solicitud) && destinoEdicion(solicitud!, propuesta.fechaInicio).directa;
      const empleado = datos.empleados.find((item) => item.id === solicitud?.empleadoId);
      const dias = diasVacaciones(propuesta.fechaInicio, propuesta.fechaFin, empleado?.diaDescanso, datos.diasFestivos, empleado?.sedeId);
      const ahora = new Date().toISOString();
      const nuevo = { fechaInicio: propuesta.fechaInicio, fechaFin: propuesta.fechaFin, fechaReintegro: propuesta.fechaReintegro || undefined };
      setDatos((actual) => ({
        ...actual,
        solicitudes: directa ? actual.solicitudes.map((item) => item.id === solicitudId ? { ...item, ...nuevo, dias } : item) : actual.solicitudes,
        ediciones: [{
          id: `ed-${Date.now()}`,
          solicitudId,
          empleadoId: solicitud?.empleadoId ?? "",
          estado: directa ? "aplicada" as const : "pendiente" as const,
          motivo: propuesta.motivo.trim(),
          propuesta: nuevo,
          solicitadoEn: ahora,
          solicitadoPor: actorDemo,
          ...(directa && solicitud ? {
            respuesta: "Aplicada de inmediato: la solicitud aún no había sido revisada.",
            resueltoPor: "Aplicación automática",
            resueltoEn: ahora,
            anterior: { fechaInicio: solicitud.fechaInicio, fechaFin: solicitud.fechaFin, fechaReintegro: solicitud.fechaReintegro, dias: solicitud.dias },
            nuevo: { ...nuevo, dias },
          } : {}),
        }, ...actual.ediciones],
      }));
      setActualizando(false);
      return directa ? "aplicada" : "pendiente";
    }
    const { data, error: rpcError } = await supabase.schema("vacaciones").rpc("solicitar_edicion_solicitud", {
      p_solicitud_id: solicitudId,
      p_motivo: propuesta.motivo,
      p_fecha_inicio: propuesta.fechaInicio,
      p_fecha_fin: propuesta.fechaFin,
      p_fecha_reintegro: propuesta.fechaReintegro || null,
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    if (rpcError) return null;
    // La RPC devuelve la edición: "aplicada" si el cambio ya quedó en la solicitud.
    return (data as { estado?: string } | null)?.estado === "aplicada" ? "aplicada" : "pendiente";
  }, [cargarDesdeSupabase, setDatos, actorDemo, datos.solicitudes, datos.empleados, datos.diasFestivos]);

  const aplicarEdicion = useCallback(async (edicionId: string, formulario: SolicitudFormulario, motivo: string) => {
    setActualizando(true);
    setError(null);
    const empleadoEdicion = datos.empleados.find((item) => item.id === formulario.empleadoId);
    const fechaReintegro = formulario.fechaReintegro || siguienteDiaHabil(formulario.fechaFin, empleadoEdicion?.diaDescanso, datos.diasFestivos, empleadoEdicion?.sedeId);
    const comentarios = comentarioConUrgencia(formulario.comentarios, formulario.urgente) || null;
    const supabase = obtenerSupabase();
    if (!supabase) {
      const edicion = datos.ediciones.find((item) => item.id === edicionId);
      const solicitud = datos.solicitudes.find((item) => item.id === edicion?.solicitudId);
      const empleado = datos.empleados.find((item) => item.id === solicitud?.empleadoId);
      const dias = diasVacaciones(formulario.fechaInicio, formulario.fechaFin, empleado?.diaDescanso, datos.diasFestivos, empleado?.sedeId);
      setDatos((actual) => ({
        ...actual,
        solicitudes: actual.solicitudes.map((item) => item.id === solicitud?.id ? { ...item, fechaInicio: formulario.fechaInicio, fechaFin: formulario.fechaFin, fechaReintegro, dias, comentarios: comentarios ?? undefined } : item),
        ediciones: actual.ediciones.map((item) => item.id === edicionId ? {
          ...item,
          estado: "aplicada" as const,
          respuesta: motivo.trim(),
          resueltoPor: actorDemo, resueltoEn: new Date().toISOString(),
          anterior: solicitud ? { fechaInicio: solicitud.fechaInicio, fechaFin: solicitud.fechaFin, fechaReintegro: solicitud.fechaReintegro, dias: solicitud.dias } : undefined,
          nuevo: { fechaInicio: formulario.fechaInicio, fechaFin: formulario.fechaFin, fechaReintegro, dias },
        } : item),
      }));
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("aplicar_edicion_solicitud", {
      p_edicion_id: edicionId,
      p_fecha_inicio: formulario.fechaInicio,
      p_fecha_fin: formulario.fechaFin,
      p_fecha_reintegro: fechaReintegro,
      p_comentarios: comentarios,
      p_motivo: motivo,
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos, actorDemo, datos.diasFestivos, datos.ediciones, datos.empleados, datos.solicitudes]);

  const rechazarEdicion = useCallback(async (edicionId: string, motivo: string) => {
    setActualizando(true);
    setError(null);
    const supabase = obtenerSupabase();
    if (!supabase) {
      setDatos((actual) => ({
        ...actual,
        ediciones: actual.ediciones.map((item) => item.id === edicionId ? { ...item, estado: "rechazada" as const, respuesta: motivo.trim(), resueltoPor: actorDemo, resueltoEn: new Date().toISOString() } : item),
      }));
      setActualizando(false);
      return true;
    }
    const { error: rpcError } = await supabase.schema("vacaciones").rpc("rechazar_edicion_solicitud", {
      p_edicion_id: edicionId,
      p_motivo: motivo,
    });
    if (rpcError) setError(rpcError.message);
    else await cargarDesdeSupabase();
    setActualizando(false);
    return !rpcError;
  }, [cargarDesdeSupabase, setDatos, actorDemo]);

  return useMemo(() => ({
    datos,
    cargando,
    actualizando,
    error,
    modoDemostracion: !supabaseConfigurado,
    recargar: cargarDesdeSupabase,
    guardarEmpleado,
    cambiarEstadoEmpleado,
    eliminarEmpleado,
    guardarSolicitud,
    eliminarSolicitud,
    eliminarSolicitudPropia,
cambiarEstadoSolicitud,
    cancelarDiasSolicitud,
    revisarSolicitud,
    obtenerRevisiones,
    editarComentarioRevision,
    consultarHistorial,
    solicitarEdicion,
    aplicarEdicion,
    rechazarEdicion,
    guardarCatalogo,
    eliminarCatalogo,
    guardarFestivo,
    eliminarFestivo,
  }), [consultarHistorial, actualizando, cambiarEstadoEmpleado, cambiarEstadoSolicitud, cancelarDiasSolicitud, cargando, cargarDesdeSupabase, datos, editarComentarioRevision, eliminarCatalogo, eliminarEmpleado, eliminarFestivo, eliminarSolicitud, eliminarSolicitudPropia, error, guardarCatalogo, guardarEmpleado, guardarFestivo, guardarSolicitud, obtenerRevisiones, rechazarEdicion, revisarSolicitud, solicitarEdicion, aplicarEdicion]);
}
