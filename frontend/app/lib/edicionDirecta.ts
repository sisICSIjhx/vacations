import { differenceInCalendarDays, parseISO } from "date-fns";
import { ANTICIPACION_MINIMA_DIAS } from "./anticipacion.ts";
import { PREFIJO_URGENTE } from "./urgente.ts";
import type { SolicitudAusencia } from "../types";

// Espejo de la regla de vacaciones.solicitar_edicion_solicitud (033): una
// edición de fechas se aplica de inmediato cuando la solicitud sigue pendiente
// en RRHH (nadie la ha aprobado) y el cambio no acorta la anticipación que RRHH
// va a validar. En cualquier otro caso la revisa el administrador. La base de
// datos decide; esto solo anticipa al usuario qué va a pasar y sirve al modo
// demostración.

// Lo que devolvió el servidor al pedir una edición: ya está en la solicitud o
// espera al administrador.
export type ResultadoEdicion = "aplicada" | "pendiente";

export type DestinoEdicion = { directa: true } | { directa: false; razon: string };

type DatosSolicitud = Pick<SolicitudAusencia, "estado" | "etapaAprobacion" | "fechaInicio" | "comentarios" | "registroExtemporaneo">;

const calendarioMexico = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" });

// Día de hoy (yyyy-MM-dd) en Ciudad de México, como lo calcula la base de datos.
export function hoyEnMexico(ahora: Date = new Date()): string {
  const partes = Object.fromEntries(calendarioMexico.formatToParts(ahora).map(({ type, value }) => [type, value]));
  return `${partes.year}-${partes.month}-${partes.day}`;
}

export function destinoEdicion(solicitud: DatosSolicitud, nuevaFechaInicio: string, hoy: string = hoyEnMexico()): DestinoEdicion {
  if (solicitud.estado === "aprobada") return { directa: false, razon: "la solicitud ya está aprobada y sus días ya se descontaron" };
  if (solicitud.estado !== "pendiente") return { directa: false, razon: "la solicitud está planeada y no tiene una revisión en curso" };
  if (solicitud.etapaAprobacion !== "rrhh") return { directa: false, razon: "la solicitud ya fue aprobada por RRHH con las fechas actuales" };

  const sinAnticipacionExigida = (solicitud.comentarios ?? "").startsWith(PREFIJO_URGENTE.trim()) || Boolean(solicitud.registroExtemporaneo);
  const noSeAdelanta = Boolean(nuevaFechaInicio) && nuevaFechaInicio >= solicitud.fechaInicio;
  const conAnticipacion = Boolean(nuevaFechaInicio) && differenceInCalendarDays(parseISO(nuevaFechaInicio), parseISO(hoy)) >= ANTICIPACION_MINIMA_DIAS;
  if (sinAnticipacionExigida || noSeAdelanta || conAnticipacion) return { directa: true };
  return { directa: false, razon: `el nuevo inicio se adelanta y queda a menos de ${ANTICIPACION_MINIMA_DIAS} días de hoy` };
}
