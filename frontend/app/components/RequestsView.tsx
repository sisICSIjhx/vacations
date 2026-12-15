"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { differenceInCalendarDays, format, parseISO } from "date-fns";
import { es } from "date-fns/locale";
import { CalendarPlus, Check, CircleX, Clock, Download, Eye, FileSpreadsheet, FileText, MessageSquare, Pencil, Plus, Search, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { PanelHistorial } from "./HistoryView";
import { MenuTabla } from "./MenuTabla";
import { descargarExcel, descargarPdf } from "../lib/exportarTabla";
import { historialSolicitudExistente, type ConsultarHistorial } from "../lib/historial";
import { Select } from "./Select";
import { separarUrgencia } from "../lib/urgente";
import { diasVacaciones, siguienteDiaHabil } from "../lib/diaHabil";
import { AvisoSinAnticipacion, PanelExtemporaneo, reglasAnticipacion } from "./RegistroExtemporaneo";
import { ANTICIPACION_MINIMA_DIAS, diasDeAnticipacion } from "../lib/anticipacion";
import { ResumenSolicitud } from "./ResumenSolicitud";
import { AtenderEdicionModal, EliminarSolicitudModal, SolicitarEdicionModal, textoPeriodo } from "./EdicionSolicitud";
import { hoyEnMexico, type ResultadoEdicion } from "../lib/edicionDirecta";
import { CampoMotivo } from "./CampoMotivo";
import type {
  DatosVacaciones,
  DecisionRevision,
  EdicionSolicitud,
  Empleado,
  EtapaAprobacion,
  PerfilUsuario,
  RevisionSolicitud,
  SolicitudAusencia,
  SolicitudFormulario,
} from "../types";

type EtapaAccionable = Exclude<EtapaAprobacion, "aprobada" | "rechazada">;
type Periodo = { fechaInicio: string; fechaFin: string };

interface RequestsViewProps {
  consultarHistorial: ConsultarHistorial;
  datos: DatosVacaciones;
  perfil: PerfilUsuario | null;
  actualizando: boolean;
  onCreate?: (formulario: SolicitudFormulario) => Promise<boolean>;
  onRevisar: (id: string, etapa: EtapaAccionable, decision: DecisionRevision, comentario?: string, periodo?: Periodo) => Promise<boolean>;
  onObtenerRevisiones: (id: string) => Promise<RevisionSolicitud[]>;
  // Solo administrador (030): corrige o quita el comentario de una revisión, con motivo.
  onEditarComentarioRevision?: (revision: RevisionSolicitud, comentario: string, motivo: string) => Promise<boolean>;
  // Cancela los días de una aprobada (022): los reintegra y avisa al empleado con el motivo.
  onCancelarDias?: (id: string, motivo: string) => Promise<boolean>;
  onDelete?: (id: string) => Promise<boolean>;
  // Cualquier empleado elimina su propia solicitud mientras no esté aprobada (032).
  onEliminarPropia?: (id: string) => Promise<boolean>;
  // Error de la última operación, para mostrarlo dentro del modal abierto.
  error?: string | null;
  // Flujo de edicion (017): el empleado la pide; el administrador la aplica o rechaza.
  onSolicitarEdicion: (solicitudId: string, propuesta: { fechaInicio: string; fechaFin: string; fechaReintegro: string; motivo: string }) => Promise<ResultadoEdicion | null>;
  onAplicarEdicion?: (edicionId: string, formulario: SolicitudFormulario, motivo: string) => Promise<boolean>;
  onRechazarEdicion?: (edicionId: string, motivo: string) => Promise<boolean>;
}

const estiloUrgente = { background: "#fdecea", border: "1px solid #f3b8b3", color: "#b3261e", fontWeight: 700 } as const;

function EtiquetaUrgente() {
  return <span className="status-pill" style={{ ...estiloUrgente, marginLeft: 6 }} title="Solicitud extraordinaria: puede aprobarse aunque no cumpla la anticipación mínima">🚨 Urgente</span>;
}

const NOMBRE_ETAPA: Record<EtapaAccionable, string> = {
  rrhh: "RRHH",
  jefe_inmediato: "Jefe inmediato",
  mesa_directiva: "Mesa Directiva",
};

const ETIQUETA_FILTRO_ESTADO: Record<string, string> = {
  planeada: "Planeada",
  pendiente: "Pendiente",
  aprobada: "Aprobada",
  rechazada: "Rechazada",
  cancelada: "Cancelada",
  edicion: "Con edición solicitada",
};

const solicitudInicial: SolicitudFormulario = { empleadoId: "", fechaInicio: "", fechaFin: "", fechaReintegro: "", comentarios: "" };

// Etiqueta visible del estado: mientras esta pendiente, muestra ademas la
// etapa del flujo (RRHH / Jefe inmediato / Mesa Directiva) que debe actuar; si
// fue rechazada, muestra que etapa la rechazo. El color sigue viniendo del
// estado grueso existente (status-pill.pendiente/aprobada/rechazada/...).
function textoEstado(solicitud: SolicitudAusencia): string {
  if (solicitud.estado === "pendiente" && solicitud.etapaAprobacion in NOMBRE_ETAPA) {
    return `Pendiente · ${NOMBRE_ETAPA[solicitud.etapaAprobacion as EtapaAccionable]}`;
  }
  if (solicitud.estado === "rechazada" && solicitud.etapaRechazo) {
    return `Rechazada · ${NOMBRE_ETAPA[solicitud.etapaRechazo]}`;
  }
  return solicitud.estado;
}

// Determina si el usuario actual puede aprobar/rechazar esta solicitud ahora
// mismo, y en cuál etapa. Un administrador puede actuar en cualquier etapa
// abierta; RRHH y Mesa Directiva solo en la etapa homónima; un jefe inmediato
// (rol "empleado" con reportes directos) solo sobre sus propios reportes y
// solo cuando la solicitud está justo en la etapa de jefe.
// Acota que solicitudes puede ver cada rol, en el mismo criterio que ya
// aplica el RLS de la base real (lectura_solicitud_propia/_rrhh_mesa/
// _jefe_inmediato): administrador/RRHH/Mesa Directiva ven todo; un "empleado"
// solo ve las propias y, si ademas es jefe inmediato, las de sus reportes
// directos. En modo demostracion no hay RLS real, asi que este filtro es el
// que reproduce ese alcance; en modo real es una capa extra inofensiva (los
// datos que llegan del hook ya vienen acotados por RLS).
function solicitudesVisibles(perfil: PerfilUsuario | null, solicitudes: SolicitudAusencia[], empleados: Empleado[]): SolicitudAusencia[] {
  if (!perfil) return [];
  if (perfil.rol === "administrador" || perfil.rol === "rrhh" || perfil.rol === "mesa_directiva") return solicitudes;
  return solicitudes.filter((solicitud) => {
    if (solicitud.empleadoId === perfil.empleadoId) return true;
    if (!perfil.esJefeInmediato) return false;
    const empleado = empleados.find((item) => item.id === solicitud.empleadoId);
    return empleado?.jefeInmediatoId === perfil.empleadoId;
  });
}

function etapaRevisable(perfil: PerfilUsuario | null, solicitud: SolicitudAusencia, empleados: Empleado[]): EtapaAccionable | null {
  if (!perfil) return null;
  // "planeada" es un balde distinto (historico/CSV, sin revision activa): solo
  // es accionable una solicitud realmente en curso ('pendiente').
  if (solicitud.estado !== "pendiente") return null;
  const etapa = solicitud.etapaAprobacion;
  if (etapa !== "rrhh" && etapa !== "jefe_inmediato" && etapa !== "mesa_directiva") return null;
  if (perfil.rol === "administrador") return etapa;
  if (perfil.rol === "rrhh") return etapa === "rrhh" ? "rrhh" : null;
  if (perfil.rol === "mesa_directiva") return etapa === "mesa_directiva" ? "mesa_directiva" : null;
  if (perfil.rol === "empleado" && perfil.esJefeInmediato && etapa === "jefe_inmediato") {
    const empleado = empleados.find((item) => item.id === solicitud.empleadoId);
    return empleado?.jefeInmediatoId === perfil.empleadoId ? "jefe_inmediato" : null;
  }
  return null;
}

// Días que se sigue mostrando junto al periodo una edición ya resuelta.
const DIAS_NOTA_EDICION = 7;

// Último movimiento de edición de la solicitud, a la vista junto al periodo:
// quien pidió el cambio ve ahí mismo si ya se aplicó, sigue en revisión o no
// procedió, sin tener que abrir el detalle.
function NotaEdicion({ edicion, hoy }: { edicion?: EdicionSolicitud; hoy: string }) {
  if (!edicion) return null;
  if (edicion.estado === "pendiente") {
    return <span className="period-note revision" title={`Lo revisará el administrador. Motivo: ${edicion.motivo}`}>✏️ Cambio en revisión: {textoPeriodo(edicion.propuesta)}</span>;
  }
  if (!edicion.resueltoEn || differenceInCalendarDays(parseISO(hoy), parseISO(edicion.resueltoEn)) > DIAS_NOTA_EDICION) return null;
  if (edicion.estado === "aplicada") {
    return <span className="period-note aplicada" title={edicion.respuesta}>✓ Fechas actualizadas{edicion.anterior ? ` · antes ${textoPeriodo({ fechaInicio: edicion.anterior.fechaInicio, fechaFin: edicion.anterior.fechaFin })}` : ""}</span>;
  }
  return <span className="period-note rechazada" title={edicion.respuesta}>✕ Cambio de fechas no aplicado{edicion.respuesta ? `: ${edicion.respuesta}` : ""}</span>;
}

function DecisionModal({ solicitud, etapa, decision, edicionPendiente, contarDias, onClose, onConfirm, actualizando }: {
  solicitud: SolicitudAusencia;
  // Cambio de fechas que espera al administrador: quien revisa debe saberlo.
  edicionPendiente?: EdicionSolicitud;
  etapa: EtapaAccionable;
  decision: DecisionRevision;
  contarDias: (periodo: Periodo) => number;
  onClose: () => void;
  onConfirm: (comentario: string, periodo?: Periodo) => Promise<boolean>;
  actualizando: boolean;
}) {
  const [comentario, setComentario] = useState("");
  // Aprobación parcial (034): RRHH o Mesa Directiva aprueban solo parte del periodo.
  const permiteParcial = decision === "aprobado" && etapa !== "jefe_inmediato" && !edicionPendiente;
  const [parcial, setParcial] = useState(false);
  const [periodo, setPeriodo] = useState<Periodo>({ fechaInicio: solicitud.fechaInicio, fechaFin: solicitud.fechaFin });
  const periodoInvalido = parcial && (!periodo.fechaInicio || !periodo.fechaFin || periodo.fechaFin < periodo.fechaInicio
    || periodo.fechaInicio < solicitud.fechaInicio || periodo.fechaFin > solicitud.fechaFin);
  const diasParciales = parcial && !periodoInvalido ? contarDias(periodo) : null;
  const diasAnticipacion = diasDeAnticipacion(parcial && !periodoInvalido ? periodo.fechaInicio : solicitud.fechaInicio, solicitud.fechaSolicitud);
  const { urgente, texto: motivoEmpleado } = separarUrgencia(solicitud.comentarios);
  const revisarAnticipacion = etapa === "rrhh" && decision === "aprobado";
  const anticipacionInsuficiente = diasAnticipacion !== null && diasAnticipacion < ANTICIPACION_MINIMA_DIAS;
  const extemporanea = !!solicitud.registroExtemporaneo;
  const bloqueadaPorAnticipacion = revisarAnticipacion && (diasAnticipacion === null || anticipacionInsuficiente) && !urgente && !extemporanea;
  // El motivo del rechazo se envía al empleado por correo; la base de datos también lo exige.
  const faltaMotivo = decision === "rechazado" && comentario.trim() === "";
  const [intentado, setIntentado] = useState(false);
  const motivoRef = useRef<HTMLElement>(null);
  const confirmar = (evento: React.FormEvent) => {
    evento.preventDefault();
    if (actualizando || bloqueadaPorAnticipacion || periodoInvalido) return;
    // Sin motivo no se deshabilita el botón: se señala el campo que falta.
    if (faltaMotivo) { setIntentado(true); motivoRef.current?.focus(); return; }
    void onConfirm(comentario, parcial ? periodo : undefined);
  };
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) onClose(); }}>
      <form className="form-modal" onSubmit={confirmar} noValidate>
        <header>
          <div className="form-title-with-icon">
            <span className={`icon-tile ${decision === "aprobado" ? "green" : "red"}`}>{decision === "aprobado" ? <Check size={18} /> : <CircleX size={18} />}</span>
            <div><span className="eyebrow">{NOMBRE_ETAPA[etapa]}</span><h2>{decision === "aprobado" ? "Aprobar solicitud" : "Rechazar solicitud"}</h2></div>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Cerrar" title="Cerrar"><X size={19} /></button>
        </header>
        <p className="empty-note">
          {solicitud.nombreEmpleado} · {format(parseISO(solicitud.fechaInicio), "d MMM", { locale: es })} — {format(parseISO(solicitud.fechaFin), "d MMM yyyy", { locale: es })} · {solicitud.dias} día(s)
        </p>
        {urgente && (
          <div className="inline-alert" style={{ ...estiloUrgente, fontWeight: 400 }}>
            <strong>🚨 Solicitud urgente.</strong>{revisarAnticipacion && anticipacionInsuficiente && <> Se pidió con {Math.max(diasAnticipacion, 0)} día(s) de anticipación (menos de los {ANTICIPACION_MINIMA_DIAS} requeridos), pero por estar marcada como urgente sí puede aprobarse.</>}
            {motivoEmpleado && <><br /><strong>Motivo del empleado:</strong> {motivoEmpleado}</>}
          </div>
        )}
        {extemporanea && revisarAnticipacion && (diasAnticipacion === null || anticipacionInsuficiente) && (
          <div className="inline-alert" style={{ background: "color-mix(in srgb, #f59e0b 12%, transparent)", borderColor: "color-mix(in srgb, #f59e0b 45%, transparent)", color: "inherit" }}>
            <strong>Registro extemporáneo.</strong> La capturó un administrador fuera de plazo{solicitud.fechaSolicitud ? ` (solicitada el ${format(parseISO(solicitud.fechaSolicitud), "d MMM yyyy", { locale: es })})` : ""}, por lo que puede aprobarse aunque no cumpla los {ANTICIPACION_MINIMA_DIAS} días de anticipación.
          </div>
        )}
        {edicionPendiente && (
          <div className="inline-alert" style={{ background: "var(--amber-soft)", borderColor: "color-mix(in srgb, var(--amber) 45%, transparent)", color: "inherit" }}>
            <strong>✏️ Hay un cambio de fechas en revisión:</strong> se pidió {textoPeriodo(edicionPendiente.propuesta)} y el administrador aún no lo aplica. {decision === "aprobado" ? "Si apruebas ahora, la solicitud avanza con las fechas actuales." : "El cambio se cerrará al rechazar la solicitud."}
          </div>
        )}
        {bloqueadaPorAnticipacion && (
          <div className="inline-alert error">
            <TriangleAlert size={15} /> <strong>No se puede aprobar:</strong>{" "}
            {diasAnticipacion === null
              ? "La solicitud no tiene una fecha de solicitud válida para verificar la anticipación."
              : <>las vacaciones deben pedirse con al menos {ANTICIPACION_MINIMA_DIAS} días de anticipación y esta solicitud se hizo con {Math.max(diasAnticipacion, 0)} día(s). Recházala indicando que la reprograme, o pide al empleado que la marque como urgente y explique el motivo.</>}
          </div>
        )}
        <div className="form-grid">
          {permiteParcial && (
            <label className="option-card" aria-label="Aprobar solo una parte del periodo">
              <div className="option-text">
                <strong>Aprobar solo una parte del periodo</strong>
                <small>Se aprueban y descuentan solo las fechas que elijas, dentro de las solicitadas. El recorte queda en el comentario de la revisión.</small>
              </div>
              <input type="checkbox" role="switch" className="switch" checked={parcial} onChange={(e) => setParcial(e.target.checked)} />
            </label>
          )}
          {parcial && (
            <>
              <label><span>Aprobar desde</span><input type="date" min={solicitud.fechaInicio} max={periodo.fechaFin || solicitud.fechaFin} value={periodo.fechaInicio} onChange={(e) => setPeriodo((p) => ({ ...p, fechaInicio: e.target.value }))} /></label>
              <label><span>Aprobar hasta</span><input type="date" min={periodo.fechaInicio || solicitud.fechaInicio} max={solicitud.fechaFin} value={periodo.fechaFin} onChange={(e) => setPeriodo((p) => ({ ...p, fechaFin: e.target.value }))} /></label>
              <p className={periodoInvalido ? "inline-alert error" : "empty-note"} role="status">
                {periodoInvalido
                  ? "El periodo aprobado debe quedar dentro del solicitado y la fecha final no puede ser anterior a la de inicio."
                  : `Se aprobarán ${diasParciales} de ${solicitud.dias} día(s).`}
              </p>
            </>
          )}
          {decision === "rechazado"
            ? <CampoMotivo etiqueta="Motivo del rechazo" ayuda="Se enviará al empleado por correo: explica por qué se rechaza." valor={comentario} invalido={intentado && faltaMotivo} campoRef={motivoRef} onChange={setComentario} />
            : <label><span>Comentario (opcional)</span><textarea rows={3} value={comentario} onChange={(e) => setComentario(e.target.value)} placeholder="Notas para la siguiente etapa" /></label>}
        </div>
        <footer>
          <button className="secondary-button" type="button" onClick={onClose} title="Cancelar">Cancelar</button>
          <button className={decision === "aprobado" ? "primary-button" : "primary-button danger-button"} type="submit" disabled={actualizando || bloqueadaPorAnticipacion || periodoInvalido} title={actualizando ? "Guardando…" : decision === "aprobado" ? "Confirmar aprobación" : "Confirmar rechazo"}>{actualizando ? "Guardando…" : decision === "aprobado" ? "Confirmar aprobación" : "Confirmar rechazo"}</button>
        </footer>
      </form>
    </div>
  );
}

// Cancelar días conserva la solicitud en el historial (estado "cancelada") y
// reintegra sus días; el motivo es obligatorio y se envía al empleado.
function CancelarDiasModal({ solicitud, onClose, onConfirm, actualizando }: {
  solicitud: SolicitudAusencia;
  onClose: () => void;
  onConfirm: (motivo: string) => Promise<boolean>;
  actualizando: boolean;
}) {
  const [motivo, setMotivo] = useState("");
  const faltaMotivo = motivo.trim() === "";
  const [intentado, setIntentado] = useState(false);
  const motivoRef = useRef<HTMLElement>(null);
  const confirmar = (evento: React.FormEvent) => {
    evento.preventDefault();
    if (actualizando) return;
    if (faltaMotivo) { setIntentado(true); motivoRef.current?.focus(); return; }
    void onConfirm(motivo);
  };
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) onClose(); }}>
      <form className="form-modal" onSubmit={confirmar} noValidate>
        <header>
          <div className="form-title-with-icon">
            <span className="icon-tile red"><Undo2 size={18} /></span>
            <div><span className="eyebrow">Solicitud aprobada</span><h2>Cancelar días de vacaciones</h2></div>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Cerrar" title="Cerrar"><X size={19} /></button>
        </header>
        <p className="empty-note">
          {solicitud.nombreEmpleado} · {format(parseISO(solicitud.fechaInicio), "d MMM", { locale: es })} — {format(parseISO(solicitud.fechaFin), "d MMM yyyy", { locale: es })} · {solicitud.dias} día(s)
        </p>
        <div className="inline-alert">
          La solicitud se conservará en el historial como <strong>cancelada</strong> y se reintegrarán {solicitud.dias} día(s) a su saldo disponible. El empleado recibirá un correo con el motivo como constancia.
        </div>
        <div className="form-grid">
          <CampoMotivo etiqueta="Motivo de la cancelación" ayuda="Se enviará al empleado por correo: explica por qué no se utilizó el periodo vacacional." valor={motivo} invalido={intentado && faltaMotivo} campoRef={motivoRef} onChange={setMotivo} />
        </div>
        <footer>
          <button className="secondary-button" type="button" onClick={onClose} title="Volver">Volver</button>
          <button className="primary-button danger-button" type="submit" disabled={actualizando} title={actualizando ? "Guardando…" : "Cancelar días y reintegrar"}>{actualizando ? "Guardando…" : "Cancelar días y reintegrar"}</button>
        </footer>
      </form>
    </div>
  );
}

// Corrección de un comentario de revisión ya registrado (solo administrador).
// Un rechazo no puede quedarse sin motivo: solo se corrige.
function EditorComentarioRevision({ revision, actualizando, onCancel, onSave }: {
  revision: RevisionSolicitud;
  actualizando: boolean;
  onCancel: () => void;
  onSave: (comentario: string, motivo: string) => Promise<boolean>;
}) {
  const [comentario, setComentario] = useState(revision.comentario ?? "");
  const [motivo, setMotivo] = useState("");
  const esRechazo = revision.decision === "rechazado";
  const sinMotivo = motivo.trim() === "";
  const sinCambios = comentario.trim() === (revision.comentario ?? "").trim();
  const rechazoVacio = esRechazo && comentario.trim() === "";
  const [intentado, setIntentado] = useState(false);
  const comentarioRef = useRef<HTMLTextAreaElement>(null);
  const motivoRef = useRef<HTMLElement>(null);
  const [avisoComentario, setAvisoComentario] = useState(false);
  const faltaComentario = rechazoVacio ? "Un rechazo no puede quedar sin motivo: corrige el texto en lugar de borrarlo." : sinCambios ? "El comentario sigue igual: cambia el texto para poder guardarlo." : null;
  // Los botones no se deshabilitan por datos faltantes: se señala qué falta.
  const pedirMotivo = () => { setIntentado(true); motivoRef.current?.focus(); };
  const guardar = () => {
    if (faltaComentario) { setAvisoComentario(true); comentarioRef.current?.focus(); return; }
    if (sinMotivo) { pedirMotivo(); return; }
    void onSave(comentario, motivo);
  };
  // Quitar solo necesita el motivo del cambio.
  const quitar = () => {
    if (sinMotivo) { pedirMotivo(); return; }
    void onSave("", motivo);
  };
  return (
    <div className="form-grid" style={{ marginTop: 8 }}>
      <label><span>{esRechazo ? "Motivo del rechazo (obligatorio)" : "Comentario (déjalo vacío para quitarlo)"}</span><textarea ref={comentarioRef} rows={3} value={comentario} onChange={(e) => setComentario(e.target.value)} /></label>
      <CampoMotivo unaLinea etiqueta="Motivo del cambio" ayuda="Queda en el historial: por qué se corrige o quita el comentario." valor={motivo} invalido={intentado && sinMotivo} campoRef={motivoRef} onChange={setMotivo} />
      {avisoComentario && faltaComentario && <p className="inline-alert error" role="alert" style={{ margin: 0 }}>{faltaComentario}</p>}
      <div className="row-actions" style={{ justifyContent: "flex-end" }}>
        <button className="secondary-button" type="button" onClick={onCancel} title="Cancelar">Cancelar</button>
        {!esRechazo && revision.comentario && <button className="secondary-button danger-text" type="button" disabled={actualizando} onClick={quitar} title="Quitar el comentario"><Trash2 size={15} />Quitar comentario</button>}
        <button className="primary-button" type="button" disabled={actualizando} onClick={guardar} title={actualizando ? "Guardando…" : "Guardar comentario"}>{actualizando ? "Guardando…" : "Guardar"}</button>
      </div>
    </div>
  );
}

function DetailDrawer({ solicitud, empleado, ediciones, onClose, onObtenerRevisiones, onEditarComentarioRevision, actualizando, consultarHistorial }: {
  consultarHistorial: ConsultarHistorial;
  solicitud: SolicitudAusencia;
  empleado: Empleado | undefined;
  ediciones: EdicionSolicitud[];
  onClose: () => void;
  onObtenerRevisiones: (id: string) => Promise<RevisionSolicitud[]>;
  onEditarComentarioRevision?: (revision: RevisionSolicitud, comentario: string, motivo: string) => Promise<boolean>;
  actualizando: boolean;
}) {
  const [revisiones, setRevisiones] = useState<RevisionSolicitud[] | null>(null);
  const [revisionEditada, setRevisionEditada] = useState<string | null>(null);
  // Cambia tras cada corrección para recargar revisiones e historial.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let cancelado = false;
    void onObtenerRevisiones(solicitud.id).then((datos) => { if (!cancelado) setRevisiones(datos); });
    return () => { cancelado = true; };
  }, [onObtenerRevisiones, solicitud.id, version]);
  const guardarComentario = async (revision: RevisionSolicitud, comentario: string, motivo: string) => {
    if (!onEditarComentarioRevision) return false;
    const correcto = await onEditarComentarioRevision(revision, comentario, motivo);
    if (correcto) {
      setRevisionEditada(null);
      setVersion((actual) => actual + 1);
    }
    return correcto;
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) onClose(); }}>
      <div className="form-modal">
        <header>
          <div className="form-title-with-icon">
            <span className="avatar small" style={{ background: solicitud.colorEmpleado }}>{solicitud.nombreEmpleado.split(" ").slice(0, 2).map((p) => p[0]).join("")}</span>
            <div><span className="eyebrow">Detalle de la solicitud</span><h2>{solicitud.nombreEmpleado}</h2></div>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Cerrar" title="Cerrar"><X size={19} /></button>
        </header>

        <div className="form-grid two-columns">
          <label><span>Fecha de solicitud</span><strong>{solicitud.fechaSolicitud ? format(parseISO(solicitud.fechaSolicitud), "d MMM yyyy, HH:mm", { locale: es }) : "—"}</strong></label>
          <label><span>Periodo</span><strong>{format(parseISO(solicitud.fechaInicio), "d MMM", { locale: es })} — {format(parseISO(solicitud.fechaFin), "d MMM yyyy", { locale: es })}</strong></label>
          <label><span>Días solicitados</span><strong>{solicitud.dias}</strong></label>
          <label><span>Días tomados (acumulado {empleado?.saldo.anio ?? ""})</span><strong>{empleado?.saldo.diasTomados ?? 0}</strong></label>
          <label><span>Días disponibles</span><strong>{empleado?.saldo.diasDisponibles ?? 0}</strong></label>
          <label><span>Estado actual</span><span className={`status-pill ${solicitud.estado}`} style={{ width: "fit-content" }}>{textoEstado(solicitud)}</span></label>
        </div>
        {solicitud.comentarios && <div className="form-grid"><label><span>{separarUrgencia(solicitud.comentarios).urgente ? <>Motivo de la urgencia <EtiquetaUrgente /></> : "Comentario del empleado"}</span><p className="empty-note" style={{ textAlign: "left" }}>{separarUrgencia(solicitud.comentarios).texto || "—"}</p></label></div>}
        {solicitud.cancelacion && <div className="form-grid"><label><span>Días cancelados y reintegrados{solicitud.cancelacion.canceladoEn ? ` el ${format(parseISO(solicitud.cancelacion.canceladoEn), "d MMM yyyy", { locale: es })}` : ""}{solicitud.cancelacion.canceladoPor ? ` · ${solicitud.cancelacion.canceladoPor}` : ""}</span><p className="empty-note" style={{ textAlign: "left" }}>{solicitud.cancelacion.motivo}</p></label></div>}

        {onEditarComentarioRevision && revisiones && revisiones.length > 0 && <>
          <div className="form-section-title"><MessageSquare size={16} /><span>Comentarios de revisión</span></div>
          {revisiones.map((revision) => (
            <div className="form-grid" key={revision.id}>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <label style={{ flex: 1 }}>
                  <span>{NOMBRE_ETAPA[revision.etapa]} · {revision.decision === "aprobado" ? "Aprobó" : "Rechazó"}{revision.nombreRevisor ? ` · ${revision.nombreRevisor}` : ""} · {format(parseISO(revision.creadoEn), "d MMM yyyy", { locale: es })}</span>
                  <p className="empty-note" style={{ textAlign: "left" }}>{revision.comentario || "Sin comentario"}</p>
                </label>
                {revisionEditada !== revision.id && <button className="icon-button subtle" type="button" disabled={actualizando} onClick={() => setRevisionEditada(revision.id)} aria-label={`Editar comentario de ${NOMBRE_ETAPA[revision.etapa]}`} title="Editar o quitar el comentario"><Pencil size={15} /></button>}
              </div>
              {revisionEditada === revision.id && <EditorComentarioRevision revision={revision} actualizando={actualizando} onCancel={() => setRevisionEditada(null)} onSave={(comentario, motivo) => guardarComentario(revision, comentario, motivo)} />}
            </div>
          ))}
        </>}

        <div className="form-section-title"><Clock size={16} /><span>Historial de la solicitud</span></div>
        <PanelHistorial key={`${solicitud.id}:${version}`}consultar={consultarHistorial} filtros={{ solicitudId: solicitud.id }} respaldo={historialSolicitudExistente(solicitud, revisiones ?? [], ediciones)} />
        <footer><button className="secondary-button" type="button" onClick={onClose} title="Cerrar">Cerrar</button></footer>
      </div>
    </div>
  );
}

export function RequestsView({ consultarHistorial, datos, perfil, actualizando, error, onCreate, onRevisar, onObtenerRevisiones, onEditarComentarioRevision, onCancelarDias, onDelete, onEliminarPropia, onSolicitarEdicion, onAplicarEdicion, onRechazarEdicion }: RequestsViewProps) {
  const [busqueda, setBusqueda] = useState("");
  const [estado, setEstado] = useState("");
  const [formulario, setFormulario] = useState<SolicitudFormulario | null>(null);
  const [decisionActiva, setDecisionActiva] = useState<{ solicitud: SolicitudAusencia; etapa: EtapaAccionable; decision: DecisionRevision } | null>(null);
  const [detalleActivo, setDetalleActivo] = useState<SolicitudAusencia | null>(null);
  const [edicionActiva, setEdicionActiva] = useState<{ solicitud: SolicitudAusencia; edicion?: EdicionSolicitud } | null>(null);
  const [cancelacionActiva, setCancelacionActiva] = useState<SolicitudAusencia | null>(null);
  const [eliminacionActiva, setEliminacionActiva] = useState<SolicitudAusencia | null>(null);
  const [hoy] = useState(() => hoyEnMexico());
  const [exportando, setExportando] = useState<"excel" | "pdf" | null>(null);
  const [errorExportacion, setErrorExportacion] = useState<string | null>(null);

  const edicionPendienteDe = (solicitudId: string) => datos.ediciones.find((item) => item.solicitudId === solicitudId && item.estado === "pendiente");
  const visibles = useMemo(() => solicitudesVisibles(perfil, datos.solicitudes, datos.empleados), [datos.empleados, datos.solicitudes, perfil]);
  const solicitudes = useMemo(() => visibles
    .filter((solicitud) => !estado || (estado === "edicion"
      ? datos.ediciones.some((item) => item.solicitudId === solicitud.id && item.estado === "pendiente")
      : solicitud.estado === estado))
    .filter((solicitud) => solicitud.nombreEmpleado.toLowerCase().includes(busqueda.toLowerCase()))
    .sort((a, b) => b.fechaInicio.localeCompare(a.fechaInicio)), [busqueda, datos.ediciones, estado, visibles]);
  // Solo cuentan las ediciones que se pueden atender desde esta lista: el
  // administrador también recibe las de solicitudes eliminadas o de otro año,
  // que no aparecen en la tabla y dejaban el aviso sin forma de quitarse.
  const edicionesPorAtender = perfil?.rol === "administrador"
    ? visibles.filter((solicitud) => edicionPendienteDe(solicitud.id)).length
    : 0;

  const empleadoDe = (solicitud: SolicitudAusencia) => datos.empleados.find((item) => item.id === solicitud.empleadoId);
  const esAutoservicio = perfil?.rol === "empleado";
  // Ver nota equivalente en VacationApp.RequestModal: una cuenta de
  // autoservicio sin empleado_id vinculado no puede crear solicitudes.
  const sinEmpleadoVinculado = esAutoservicio && !perfil?.empleadoId;
  const opcionesEmpleadoFormulario = esAutoservicio
    ? datos.empleados.filter((emp) => emp.id === perfil?.empleadoId)
    : datos.empleados.filter((emp) => emp.estado === "activo" || emp.id === formulario?.empleadoId);
  const empleadoElegido = datos.empleados.find((emp) => emp.id === formulario?.empleadoId);

  const actualizar = (campo: keyof SolicitudFormulario, valor: string) => setFormulario((actual) => {
    if (!actual) return actual;
    const siguiente = { ...actual, [campo]: valor };
    // El reintegro sugerido depende del descanso y la sede del empleado.
    if (campo === "fechaFin" || (campo === "empleadoId" && siguiente.fechaFin)) {
      const empleado = datos.empleados.find((emp) => emp.id === siguiente.empleadoId);
      siguiente.fechaReintegro = siguienteDiaHabil(siguiente.fechaFin, empleado?.diaDescanso, datos.diasFestivos, empleado?.sedeId);
    }
    return siguiente;
  });
  const reglas = reglasAnticipacion(formulario, perfil, false);
  const { sinAnticipacion } = reglas;
  const guardar = async (evento: React.FormEvent) => {
    evento.preventDefault();
    if (!formulario || !onCreate || sinAnticipacion) return;
    const correcto = await onCreate(reglas.preparar(formulario));
    if (correcto) setFormulario(null);
  };
  const esPropia = (solicitud: SolicitudAusencia) => Boolean(perfil?.empleadoId) && solicitud.empleadoId === perfil?.empleadoId;
  const sinAprobar = (solicitud: SolicitudAusencia) => solicitud.estado === "planeada" || solicitud.estado === "pendiente";
  const puedePedirEdicion = (solicitud: SolicitudAusencia) => !edicionPendienteDe(solicitud.id)
    && ["planeada", "pendiente", "aprobada"].includes(solicitud.estado)
    && (perfil?.rol === "administrador" || esPropia(solicitud));
  // El administrador elimina cualquiera; los demás, solo la propia sin aprobar (032).
  const puedeEliminar = (solicitud: SolicitudAusencia) => Boolean(onDelete) || (Boolean(onEliminarPropia) && esPropia(solicitud) && sinAprobar(solicitud));
  const eliminar = (solicitud: SolicitudAusencia) => {
    // Sin aprobar: antes de eliminar se ofrece editar las fechas.
    if (sinAprobar(solicitud)) { setEliminacionActiva(solicitud); return; }
    if (!onDelete) return;
    // Eliminar una aprobada conserva sus días como tomados (022); para
    // reintegrarlos se usa "Cancelar días", que deja historial y avisa.
    const mensaje = solicitud.estado === "aprobada"
      ? `¿Eliminar la solicitud de ${solicitud.nombreEmpleado}? Sus ${solicitud.dias} día(s) seguirán contando como tomados y NO se reintegrarán al saldo. Si no utilizó el periodo, usa «Cancelar días».`
      : `¿Eliminar la solicitud de ${solicitud.nombreEmpleado}?`;
    if (window.confirm(mensaje)) void onDelete(solicitud.id);
  };
  const confirmarEliminacion = async () => {
    if (!eliminacionActiva) return false;
    // El administrador conserva su eliminación directa; el resto usa la RPC de 032.
    const accion = onDelete ?? onEliminarPropia;
    return accion ? accion(eliminacionActiva.id) : false;
  };
  const confirmarCancelacion = async (motivo: string) => {
    if (!cancelacionActiva || !onCancelarDias) return false;
    const correcto = await onCancelarDias(cancelacionActiva.id, motivo);
    if (correcto) setCancelacionActiva(null);
    return correcto;
  };
  const confirmarDecision = async (comentario: string, periodo?: Periodo) => {
    if (!decisionActiva) return false;
    const correcto = await onRevisar(decisionActiva.solicitud.id, decisionActiva.etapa, decisionActiva.decision, comentario || undefined, periodo);
    if (correcto) setDecisionActiva(null);
    return correcto;
  };

  // Exporta lo mismo que muestra la tabla: las solicitudes que el rol puede
  // ver, con el filtro de estado y la búsqueda aplicados.
  const exportar = async (formato: "excel" | "pdf") => {
    const fecha = (valor?: string) => (valor ? format(parseISO(valor), "dd/MM/yyyy") : "");
    const tabla = {
      titulo: "Solicitudes de vacaciones",
      subtitulo: [
        `${solicitudes.length} ${solicitudes.length === 1 ? "solicitud" : "solicitudes"}`,
        estado ? `Estado: ${ETIQUETA_FILTRO_ESTADO[estado].toLowerCase()}` : "",
        busqueda.trim() ? `Búsqueda: «${busqueda.trim()}»` : "",
        `Generado el ${format(new Date(), "d 'de' MMMM yyyy, HH:mm", { locale: es })}`,
      ].filter(Boolean).join(" · "),
      encabezados: ["Número", "Empleado", "Fecha de solicitud", "Inicio", "Fin", "Reintegro", "Días solicitados", "Días tomados", "Estado", "Urgente", "Comentarios", "Observaciones"],
      filas: solicitudes.map((solicitud) => {
        const empleado = empleadoDe(solicitud);
        const { urgente, texto } = separarUrgencia(solicitud.comentarios);
        const estadoVisible = textoEstado(solicitud);
        const edicion = edicionPendienteDe(solicitud.id);
        return [
          empleado?.numeroEmpleado,
          solicitud.nombreEmpleado,
          fecha(solicitud.fechaSolicitud),
          fecha(solicitud.fechaInicio),
          fecha(solicitud.fechaFin),
          fecha(solicitud.fechaReintegro),
          solicitud.dias,
          empleado?.saldo.diasTomados ?? 0,
          estadoVisible.charAt(0).toUpperCase() + estadoVisible.slice(1),
          urgente ? "Sí" : "No",
          texto,
          [
            solicitud.cancelacion ? `Días cancelados y reintegrados: ${solicitud.cancelacion.motivo}` : "",
            edicion ? `Edición solicitada: ${fecha(edicion.propuesta.fechaInicio)} a ${fecha(edicion.propuesta.fechaFin)}` : "",
          ].filter(Boolean).join(" · "),
        ];
      }),
    };
    setExportando(formato);
    setErrorExportacion(null);
    try {
      const nombreArchivo = `solicitudes-vacaciones_${format(new Date(), "yyyy-MM-dd")}`;
      if (formato === "excel") descargarExcel(tabla, nombreArchivo);
      else await descargarPdf(tabla, nombreArchivo);
    } catch {
      setErrorExportacion(`No fue posible generar el ${formato === "excel" ? "archivo de Excel" : "PDF"}. Inténtalo de nuevo.`);
    } finally {
      setExportando(null);
    }
  };

  return (
    <div className="page-stack">
      <section className="page-title-row">
        <div><span className="eyebrow">Control de ausencias</span><h1>Solicitudes</h1><p>RRHH → Jefe inmediato → Mesa Directiva: flujo de aprobación de vacaciones.</p></div>
        {onCreate && <button className="primary-button" type="button" disabled={sinEmpleadoVinculado} onClick={() => setFormulario({ ...solicitudInicial, empleadoId: esAutoservicio ? perfil?.empleadoId ?? "" : "" })} title={sinEmpleadoVinculado ? "Tu cuenta no está vinculada a un empleado; contacta a RRHH o Administración" : "Nueva solicitud"}><Plus size={17} />Nueva solicitud</button>}
      </section>
      <section className="content-card table-card requests-card">
        <header className="table-toolbar request-toolbar">
          {/* Buscar por empleado no aporta nada cuando el usuario solo ve sus
              propias solicitudes (o, si es jefe inmediato, las de un puñado
              de reportes directos). */}
          {!esAutoservicio && <div className="search-field"><Search size={17} /><input value={busqueda} onChange={(e) => setBusqueda(e.target.value)} placeholder="Buscar empleado" /></div>}
          <label className="compact-select"><span>Estado</span><Select value={estado} onChange={setEstado}><option value="">Todos</option>{Object.entries(ETIQUETA_FILTRO_ESTADO).map(([valor, etiqueta]) => <option value={valor} key={valor}>{etiqueta}</option>)}</Select></label>
          {edicionesPorAtender > 0 && <button className="secondary-button" type="button" onClick={() => setEstado("edicion")} title="Ver las solicitudes con edición pendiente"><Pencil size={15} />{edicionesPorAtender} {edicionesPorAtender === 1 ? "edición por atender" : "ediciones por atender"}</button>}
          <div className="table-tools">
            <MenuTabla
              icono={exportando ? <span className="table-tool-spinner" aria-hidden="true" /> : <Download size={19} />}
              etiqueta={exportando ? "Generando archivo…" : "Descargar solicitudes"}
              titulo={`Descargar ${solicitudes.length} ${solicitudes.length === 1 ? "solicitud" : "solicitudes"}`}
              deshabilitado={Boolean(exportando) || solicitudes.length === 0}
              opciones={[
                { id: "excel", etiqueta: "Excel (.xlsx)", descripcion: "Hoja de cálculo con filtros", icono: <FileSpreadsheet size={18} />, onSelect: () => void exportar("excel") },
                { id: "pdf", etiqueta: "PDF (.pdf)", descripcion: "Documento listo para imprimir", icono: <FileText size={18} />, onSelect: () => void exportar("pdf") },
              ]}
            />
          </div>
        </header>
        {errorExportacion && <p className="inline-alert error people-export-error" role="alert">{errorExportacion}</p>}
        <div className="responsive-table-wrap">
          <table className="data-table request-table">
            <thead><tr><th>Empleado</th><th>Fecha de solicitud</th><th>Periodo</th><th>Días solicitados</th><th>Días tomados</th><th>Estado</th><th className="th-flex">Comentarios</th><th>Acciones</th></tr></thead>
            <tbody>
              {solicitudes.map((solicitud) => {
                const empleado = empleadoDe(solicitud);
                const { urgente, texto: comentarioVisible } = separarUrgencia(solicitud.comentarios);
                const etapaAccionable = etapaRevisable(perfil, solicitud, datos.empleados);
                // Nadie edita directo: el dueño (o el administrador en su nombre)
                // pide la edición y el administrador la atiende (017).
                const edicionPendiente = edicionPendienteDe(solicitud.id);
                const puedeAtender = Boolean(edicionPendiente && onAplicarEdicion && perfil?.rol === "administrador");
                return (
                  <tr key={solicitud.id} className="row-clickable" onDoubleClick={() => setDetalleActivo(solicitud)} title="Doble clic para ver detalle">
                    <td><div className="person-cell"><span className="avatar small" style={{ background: solicitud.colorEmpleado }}>{solicitud.nombreEmpleado.split(" ").slice(0, 2).map((p) => p[0]).join("")}</span><strong>{solicitud.nombreEmpleado}</strong></div></td>
                    <td>{solicitud.fechaSolicitud ? format(parseISO(solicitud.fechaSolicitud), "d MMM yyyy", { locale: es }) : "—"}</td>
                    <td><span className="period-chip">{format(parseISO(solicitud.fechaInicio), "d MMM", { locale: es })}<span className="arrow">→</span>{format(parseISO(solicitud.fechaFin), "d MMM yyyy", { locale: es })}</span>{["planeada", "pendiente", "aprobada"].includes(solicitud.estado) && <NotaEdicion edicion={edicionPendiente ?? datos.ediciones.find((item) => item.solicitudId === solicitud.id)} hoy={hoy} />}</td>
                    <td><span className="count-badge" title={`${solicitud.dias} día(s) solicitados`}>{solicitud.dias}</span></td>
                    <td><span className="count-chip">{empleado?.saldo.diasTomados ?? 0} días</span></td>
                    <td><span className={`status-pill ${solicitud.estado}`} title={solicitud.cancelacion ? `Días reintegrados. Motivo: ${solicitud.cancelacion.motivo}` : undefined}>{textoEstado(solicitud)}</span>{urgente && <EtiquetaUrgente />}{edicionPendiente && <span className="status-pill pendiente" style={{ marginLeft: 6 }} title={`Edición solicitada: ${edicionPendiente.motivo}`}>✏️ Edición solicitada</span>}</td>
                    <td><span className="table-secondary truncate" style={{ maxWidth: 260, display: "inline-block" }} title={comentarioVisible || undefined}>{comentarioVisible || "—"}</span></td>
                    <td>
                      <div className="row-actions">
                        {etapaAccionable && <>
                          <button className="icon-button approve" type="button" disabled={actualizando} onClick={() => setDecisionActiva({ solicitud, etapa: etapaAccionable, decision: "aprobado" })} aria-label="Aprobar" title="Aprobar"><Check size={16} /></button>
                          <button className="icon-button reject" type="button" disabled={actualizando} onClick={() => setDecisionActiva({ solicitud, etapa: etapaAccionable, decision: "rechazado" })} aria-label="Rechazar" title="Rechazar"><CircleX size={16} /></button>
                        </>}
                        {onCancelarDias && solicitud.estado === "aprobada" && <button className="text-button danger-text" type="button" disabled={actualizando} onClick={() => setCancelacionActiva(solicitud)} aria-label={`Cancelar días de vacaciones de ${solicitud.nombreEmpleado}`} title="Cancelar días: conserva la solicitud y reintegra los días al saldo">Cancelar días</button>}
                        <button className="icon-button subtle" type="button" onClick={() => setDetalleActivo(solicitud)} aria-label={`Ver detalle de la solicitud de ${solicitud.nombreEmpleado}`} title="Ver detalle"><Eye size={15} /></button>
                        {puedeAtender && <button className="icon-button approve" type="button" disabled={actualizando} onClick={() => setEdicionActiva({ solicitud, edicion: edicionPendiente })} aria-label={`Atender edición de ${solicitud.nombreEmpleado}`} title="Atender solicitud de edición"><Pencil size={15} /></button>}
                        {puedePedirEdicion(solicitud) && <button className="icon-button subtle" type="button" disabled={actualizando} onClick={() => setEdicionActiva({ solicitud })} aria-label={`Solicitar edición de la solicitud de ${solicitud.nombreEmpleado}`} title={perfil?.rol === "administrador" && solicitud.empleadoId !== perfil.empleadoId ? "Registrar solicitud de edición en nombre del empleado" : "Solicitar edición"}><Pencil size={15} /></button>}
                        {puedeEliminar(solicitud) && <button className="icon-button subtle danger" type="button" disabled={actualizando} onClick={() => eliminar(solicitud)} aria-label={`Eliminar solicitud de ${solicitud.nombreEmpleado}`} title={onDelete ? "Eliminar solicitud" : "Eliminar mi solicitud (aún no aprobada)"}><Trash2 size={15} /></button>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {formulario && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) setFormulario(null); }}>
          <form className="form-modal request-form" onSubmit={guardar}>
            <header><div className="form-title-with-icon"><span className="icon-tile amber"><CalendarPlus size={18} /></span><div><span className="eyebrow">Calendario</span><h2>Nueva solicitud</h2></div></div><button className="icon-button" type="button" onClick={() => setFormulario(null)} aria-label="Cerrar" title="Cerrar"><X size={19} /></button></header>
            <div className="form-grid two-columns">
              {esAutoservicio ? (
                <div className="span-two stat-grid">
                  <div className="mini-stat"><span>Disponibles</span><strong>{empleadoElegido?.saldo.diasDisponibles ?? 0}</strong></div>
                  <div className="mini-stat"><span>Tomados</span><strong>{empleadoElegido?.saldo.diasTomados ?? 0}</strong></div>
                </div>
              ) : (
                <>
                  <label className="span-two"><span>Empleado *</span><Select value={formulario.empleadoId} onChange={(valor) => actualizar("empleadoId", valor)}><option value="">Seleccionar empleado</option>{opcionesEmpleadoFormulario.map((emp) => <option value={emp.id} key={emp.id}>{emp.nombre}</option>)}</Select></label>
                  {empleadoElegido && (
                    <div className="span-two stat-grid">
                      <div className="mini-stat"><span>Disponibles</span><strong>{empleadoElegido.saldo.diasDisponibles}</strong></div>
                      <div className="mini-stat"><span>Tomados</span><strong>{empleadoElegido.saldo.diasTomados}</strong></div>
                    </div>
                  )}
                </>
              )}
              <label><span>Fecha de inicio *</span><input required type="date" value={formulario.fechaInicio} onChange={(e) => actualizar("fechaInicio", e.target.value)} /></label>
              <label><span>Fecha final *</span><input required type="date" min={formulario.fechaInicio} value={formulario.fechaFin} onChange={(e) => actualizar("fechaFin", e.target.value)} /></label>
              <label><span>Fecha de reintegro *</span><input required type="date" min={formulario.fechaFin} value={formulario.fechaReintegro} onChange={(e) => actualizar("fechaReintegro", e.target.value)} title="Por defecto, el siguiente día laboral del empleado (sin su descanso ni festivos); puede ser el mismo día de la fecha final" /></label>
              <div className="field-slot" style={{ display: "flex", flexDirection: "column" }}><span style={{ display: "block", marginBottom: 6, color: "var(--muted)", fontSize: 12, fontWeight: 650 }}>Tipo de solicitud</span><button type="button" className="secondary-button" aria-pressed={!!formulario.urgente} title="Marca la solicitud como no planeada; el comentario será obligatorio" onClick={() => setFormulario((actual) => actual && { ...actual, urgente: !actual.urgente })} style={{ width: "100%", minHeight: 48, justifyContent: "center", ...(formulario.urgente ? { background: "#fdecea", borderColor: "#d93025", color: "#b3261e" } : {}) }}>{formulario.urgente ? "🚨 Urgente" : "Marcar como urgente"}</button></div>
              <ResumenSolicitud formulario={formulario} empleado={empleadoElegido} festivos={datos.diasFestivos} solicitudes={datos.solicitudes} descuentaSaldo={reglas.descuentaSaldo} autoservicio={esAutoservicio} />
              <label className="span-two"><span>Comentarios{formulario.urgente ? " *" : ""}</span><textarea required={!!formulario.urgente} rows={3} value={formulario.comentarios} onChange={(e) => actualizar("comentarios", e.target.value)} placeholder={formulario.urgente ? "Explica el motivo urgente (obligatorio)" : "Información relevante para quienes revisan la solicitud"} /></label>
            </div>
            <PanelExtemporaneo formulario={formulario} reglas={reglas} onChange={(cambios) => setFormulario((actual) => actual && { ...actual, ...cambios })} />
            {sinAnticipacion && <AvisoSinAnticipacion />}
            <p className="empty-note">{reglas.notaFlujo}</p>
            <footer><button className="secondary-button" type="button" onClick={() => setFormulario(null)} title="Cancelar">Cancelar</button><button className="primary-button" type="submit" disabled={actualizando || sinAnticipacion} title={actualizando ? "Guardando…" : "Guardar solicitud"}>{actualizando ? "Guardando…" : "Guardar solicitud"}</button></footer>
          </form>
        </div>
      )}

      {decisionActiva && (
        <DecisionModal
          solicitud={decisionActiva.solicitud}
          etapa={decisionActiva.etapa}
          decision={decisionActiva.decision}
          edicionPendiente={edicionPendienteDe(decisionActiva.solicitud.id)}
          contarDias={({ fechaInicio, fechaFin }) => {
            const empleado = empleadoDe(decisionActiva.solicitud);
            return diasVacaciones(fechaInicio, fechaFin, empleado?.diaDescanso, datos.diasFestivos, empleado?.sedeId);
          }}
          actualizando={actualizando}
          onClose={() => setDecisionActiva(null)}
          onConfirm={confirmarDecision}
        />
      )}

      {cancelacionActiva && (
        <CancelarDiasModal
          solicitud={cancelacionActiva}
          actualizando={actualizando}
          onClose={() => setCancelacionActiva(null)}
          onConfirm={confirmarCancelacion}
        />
      )}

      {detalleActivo && (
        <DetailDrawer
          consultarHistorial={consultarHistorial}
          solicitud={datos.solicitudes.find(item => item.id === detalleActivo.id) ?? detalleActivo}
          empleado={empleadoDe(detalleActivo)}
          ediciones={datos.ediciones.filter((item) => item.solicitudId === detalleActivo.id)}
          onClose={() => setDetalleActivo(null)}
          onObtenerRevisiones={onObtenerRevisiones}
          onEditarComentarioRevision={onEditarComentarioRevision}
          actualizando={actualizando}
        />
      )}

      {edicionActiva && (edicionActiva.edicion && onAplicarEdicion && onRechazarEdicion ? (
        <AtenderEdicionModal
          edicion={edicionActiva.edicion}
          solicitud={edicionActiva.solicitud}
          empleado={empleadoDe(edicionActiva.solicitud)}
          diasFestivos={datos.diasFestivos}
          actualizando={actualizando}
          error={error}
          onClose={() => setEdicionActiva(null)}
          onAplicar={(formularioEdicion, motivo) => onAplicarEdicion(edicionActiva.edicion!.id, formularioEdicion, motivo)}
          onRechazar={(motivo) => onRechazarEdicion(edicionActiva.edicion!.id, motivo)}
        />
      ) : (
        <SolicitarEdicionModal
          solicitud={edicionActiva.solicitud}
          empleado={empleadoDe(edicionActiva.solicitud)}
          diasFestivos={datos.diasFestivos}
          actualizando={actualizando}
          error={error}
          propia={esPropia(edicionActiva.solicitud)}
          onClose={() => setEdicionActiva(null)}
          onConfirm={(propuesta) => onSolicitarEdicion(edicionActiva.solicitud.id, propuesta)}
        />
      ))}

      {eliminacionActiva && (
        <EliminarSolicitudModal
          solicitud={eliminacionActiva}
          propia={esPropia(eliminacionActiva)}
          puedeEditar={puedePedirEdicion(eliminacionActiva)}
          edicionPendiente={Boolean(edicionPendienteDe(eliminacionActiva.id))}
          actualizando={actualizando}
          error={error}
          onClose={() => setEliminacionActiva(null)}
          onEditar={() => { setEdicionActiva({ solicitud: eliminacionActiva }); setEliminacionActiva(null); }}
          onConfirm={confirmarEliminacion}
        />
      )}
    </div>
  );
}
