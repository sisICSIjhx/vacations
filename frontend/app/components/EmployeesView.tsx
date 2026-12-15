"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { format, parseISO } from "date-fns";
import { es } from "date-fns/locale";
import { BadgeCheck, Check, ChevronLeft, ChevronRight, Copy, Download, Eye, FileSpreadsheet, FileText, Funnel, KeyRound, Pencil, Plus, Search, ShieldCheck, Trash2, UserCheck, UserX, X } from "lucide-react";
import { accesosDisponibles, actualizarAcceso, crearAcceso, listarAccesos, restablecerContrasena, verContrasena, type AccesoCreado, type AccesoUsuario } from "../lib/api";
import { obtenerSupabase, supabaseConfigurado } from "../lib/supabase";
import { Select } from "./Select";
import { MenuTabla } from "./MenuTabla";
import { descargarExcel, descargarPdf } from "../lib/exportarTabla";
import { DIAS_SEMANA } from "../lib/diaHabil";
import { aniversarioEnAnio, antiguedadEnAnio, diasOtorgadosAl, diasPorDerechoEnAnio } from "../lib/antiguedad";
import { cambioSaldo, valoresSaldo } from "../lib/ajusteSaldo";
import { CampoMotivo } from "./CampoMotivo";
import type { DatosVacaciones, Empleado, EmpleadoFormulario, RolUsuario } from "../types";

const ETIQUETA_ROL: Record<RolUsuario, string> = {
  administrador: "Administración",
  rrhh: "RRHH",
  mesa_directiva: "Mesa Directiva",
  empleado: "Empleado",
};

interface EmployeesViewProps {
  datos: DatosVacaciones;
  anio: number;
  actualizando: boolean;
  onSave: (formulario: EmpleadoFormulario) => Promise<boolean>;
  onToggleEstado: (id: string, estado: "activo" | "inactivo") => Promise<boolean>;
  // Sin onDelete (p. ej. RRHH) no se muestra el botón de eliminar.
  onDelete?: (id: string) => Promise<boolean>;
  // La gestión de accesos (cuentas, roles, contraseñas) es solo del administrador.
  puedeGestionarAccesos?: boolean;
  soloSaldo?: boolean;
  error?: string | null;
}

type FiltroEstado = "todos" | "activo" | "inactivo";
const FILAS_POR_PAGINA = 10;
const ETIQUETA_FILTRO: Record<FiltroEstado, string> = { todos: "Todos", activo: "Activos", inactivo: "Inactivos" };

const formularioVacio: EmpleadoFormulario = {
  numeroEmpleado: "",
  nombre: "",
  correo: "",
  telefonoWhatsapp: "",
  curp: "",
  nss: "",
  color: "#2563EB",
  sedeId: "",
  proyectoId: "",
  categoriaId: "",
  fechaIngreso: "",
  jefeInmediatoId: "",
  diaDescanso: "",
  diasPorDerecho: 0,
  diasAcumulados: 0,
  diasDisponibles: 0,
  saldoNuevo: true,
};

function desdeEmpleado(empleado: Empleado): EmpleadoFormulario {
  return {
    id: empleado.id,
    numeroEmpleado: empleado.numeroEmpleado,
    nombre: empleado.nombre,
    correo: empleado.correo ?? "",
    telefonoWhatsapp: empleado.telefonoWhatsapp ?? "",
    curp: empleado.curp ?? "",
    nss: empleado.nss ?? "",
    color: empleado.color,
    sedeId: empleado.sedeId ?? "",
    proyectoId: empleado.proyectoId ?? "",
    categoriaId: empleado.categoriaId ?? "",
    fechaIngreso: empleado.fechaIngreso ?? "",
    jefeInmediatoId: empleado.jefeInmediatoId ?? "",
    diaDescanso: empleado.diaDescanso === undefined ? "" : String(empleado.diaDescanso),
    diasPorDerecho: empleado.saldo.diasPorDerecho,
    diasAcumulados: empleado.saldo.diasAcumulados,
    diasDisponibles: empleado.saldo.diasDisponibles,
    saldoNuevo: empleado.saldo.registrado === false,
    saldoAnterior: empleado.saldo.registrado === false ? undefined : valoresSaldo(empleado.saldo),
    motivoAjuste: "",
  };
}

// Modal de alta/edición de acceso a la plataforma: reemplaza el proceso
// manual de crear al usuario desde el panel de Supabase y luego asignarle el
// rol con una consulta SQL. Cubre tres casos: crear un acceso nuevo (la
// cuenta se crea ya confirmada con una contraseña temporal que el
// administrador copia y comparte directamente, sin enviar correo), vincular
// una cuenta que ya existe con el mismo correo pero sin empleado asociado
// (p. ej. si se creó manualmente antes de tener esta pantalla), y editar el
// rol/estado de un acceso ya vinculado.
function AccessModal({ empleado, accesos, onClose, onRefrescar }: {
  empleado: Empleado;
  accesos: AccesoUsuario[];
  onClose: () => void;
  onRefrescar: () => void;
}) {
  const accesoActual = accesos.find((item) => item.empleadoId === empleado.id);
  const coincidenciaCorreo = !accesoActual && empleado.correo
    ? accesos.find((item) => !item.empleadoId && item.correo?.toLowerCase() === empleado.correo?.toLowerCase())
    : undefined;

  const [correo, setCorreo] = useState(empleado.correo ?? "");
  const [correoAcceso, setCorreoAcceso] = useState(accesoActual?.correo ?? "");
  const [rol, setRol] = useState<RolUsuario>(accesoActual?.rol ?? "empleado");
  const [activo, setActivo] = useState(accesoActual?.activo ?? true);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultado, setResultado] = useState<AccesoCreado | null>(null);
  const [copiado, setCopiado] = useState<"correo" | "contrasena" | null>(null);
  const [permitirCambio, setPermitirCambio] = useState(accesoActual?.puedeCambiarContrasena ?? false);
  // En un acceso existente el interruptor refleja la marca actual del servidor
  // (si la API la informa) para poder activarla o quitarla.
  const marcaCambioActual = accesoActual?.debeCambiarContrasena;
  const [forzarCambio, setForzarCambio] = useState(marcaCambioActual ?? false);
  const [mfa, setMfa] = useState<{ factorId: string; qr?: string; secreto?: string } | null>(null);
  const [codigoMfa, setCodigoMfa] = useState("");

  const vincular = async (usuarioId: string) => {
    setGuardando(true);
    setError(null);
    try {
      await actualizarAcceso(usuarioId, { empleadoId: empleado.id });
      onRefrescar();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible vincular la cuenta.");
    } finally {
      setGuardando(false);
    }
  };

  const crear = async (evento: React.FormEvent) => {
    evento.preventDefault();
    setGuardando(true);
    setError(null);
    try {
      const creado = await crearAcceso({ empleadoId: empleado.id, correo, rol, permitirCambioContrasena: permitirCambio, forzarCambioContrasena: forzarCambio });
      setResultado(creado);
      onRefrescar();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible crear el acceso.");
    } finally {
      setGuardando(false);
    }
  };

  const guardarCambios = async () => {
    if (!accesoActual) return;
    setGuardando(true);
    setError(null);
    try {
      const correoNuevo = correoAcceso.trim();
      const cambiaCorreo = Boolean(correoNuevo) && correoNuevo.toLowerCase() !== (accesoActual.correo ?? "").toLowerCase();
      if (cambiaCorreo && !window.confirm(`¿Cambiar el correo de acceso de ${empleado.nombre} a ${correoNuevo}? A partir de ahora deberá iniciar sesión con ese correo; su contraseña no cambia.`)) return;
      // Con una API que no informa la marca solo se puede activar, como antes.
      const cambiaMarca = marcaCambioActual === undefined ? forzarCambio : forzarCambio !== marcaCambioActual;
      await actualizarAcceso(accesoActual.usuarioId, { rol, activo, permitirCambioContrasena: permitirCambio, ...(cambiaMarca ? { forzarCambioContrasena: forzarCambio } : {}), ...(cambiaCorreo ? { correo: correoNuevo } : {}) });
      onRefrescar();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible guardar los cambios.");
    } finally {
      setGuardando(false);
    }
  };

  const restablecer = async () => {
    if (!accesoActual) return;
    if (!window.confirm(`¿Restablecer la contraseña de ${empleado.nombre}? Su contraseña actual dejará de funcionar de inmediato.`)) return;
    setGuardando(true);
    setError(null);
    try {
      const { contrasena } = await restablecerContrasena(accesoActual.usuarioId, permitirCambio, forzarCambio);
      setResultado({ usuarioId: accesoActual.usuarioId, correo: accesoActual.correo ?? "", contrasena, rol: accesoActual.rol });
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible restablecer la contraseña.");
    } finally {
      setGuardando(false);
    }
  };

  const mostrarContrasena = async () => {
    if (!accesoActual) return;
    const { contrasena } = await verContrasena(accesoActual.usuarioId);
    if (!contrasena) {
      setError("No hay una contraseña guardada para este usuario (la cuenta ya existía antes o su contraseña se cambió fuera del sistema). Usa «Restablecer contraseña» para generar una nueva.");
      return;
    }
    setResultado({ usuarioId: accesoActual.usuarioId, correo: accesoActual.correo ?? "", contrasena, rol: accesoActual.rol });
  };

  // Ver contraseñas exige una sesión verificada con el autenticador (MFA/TOTP):
  // si el administrador aún no tiene uno, se le pide vincularlo primero.
  const consultar = async () => {
    const supabase = obtenerSupabase();
    if (!accesoActual || !supabase) return;
    setGuardando(true);
    setError(null);
    try {
      const { data: nivel } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (nivel?.currentLevel === "aal2") {
        await mostrarContrasena();
        return;
      }
      const { data: factores, error: errorFactores } = await supabase.auth.mfa.listFactors();
      if (errorFactores) throw errorFactores;
      const verificado = factores?.totp[0];
      if (verificado) {
        setMfa({ factorId: verificado.id });
        return;
      }
      for (const pendiente of (factores?.all ?? []).filter((factor) => factor.status === "unverified")) {
        await supabase.auth.mfa.unenroll({ factorId: pendiente.id });
      }
      const { data: nuevo, error: errorAlta } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `ICSI People ${Date.now()}` });
      if (errorAlta || !nuevo) throw errorAlta ?? new Error("No fue posible iniciar la vinculación.");
      setMfa({ factorId: nuevo.id, qr: nuevo.totp.qr_code, secreto: nuevo.totp.secret });
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible consultar la contraseña.");
    } finally {
      setGuardando(false);
    }
  };

  const confirmarMfa = async (evento: React.FormEvent) => {
    evento.preventDefault();
    const supabase = obtenerSupabase();
    if (!mfa || !supabase) return;
    setGuardando(true);
    setError(null);
    try {
      const { error: errorCodigo } = await supabase.auth.mfa.challengeAndVerify({ factorId: mfa.factorId, code: codigoMfa.trim() });
      if (errorCodigo) throw new Error("Código incorrecto o vencido. Inténtalo de nuevo.");
      setMfa(null);
      setCodigoMfa("");
      await mostrarContrasena();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No fue posible verificar el código.");
    } finally {
      setGuardando(false);
    }
  };

  const copiar = async (texto: string, campo: "correo" | "contrasena") => {
    await navigator.clipboard.writeText(texto);
    setCopiado(campo);
    window.setTimeout(() => setCopiado(null), 2000);
  };

  const selectorRol = (valorActual: RolUsuario, onChange: (valor: RolUsuario) => void) => (
    <Select value={valorActual} onChange={(valor) => onChange(valor as RolUsuario)}>
      <option value="empleado">Empleado</option>
      <option value="rrhh">RRHH</option>
      <option value="mesa_directiva">Mesa Directiva</option>
      <option value="administrador">Administrador</option>
    </Select>
  );

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) onClose(); }}>
      <div className="form-modal">
        <header><div><span className="eyebrow">Acceso a la plataforma</span><h2>{empleado.nombre}</h2></div><button className="icon-button" type="button" onClick={onClose} aria-label="Cerrar" title="Cerrar"><X size={19} /></button></header>

        {resultado ? (
          <>
            {resultado.contrasena ? (
              <>
                <p className="empty-note">Comparte estos datos con {empleado.nombre} por el medio que prefieras (puedes volver a consultarla con «Ver contraseña» mientras el usuario no la cambie).</p>
                <div className="invite-link-box">
                  <code>{resultado.correo}</code>
                  <button type="button" className="secondary-button" onClick={() => copiar(resultado.correo, "correo")} title="Copiar correo">{copiado === "correo" ? <Check size={15} /> : <Copy size={15} />}{copiado === "correo" ? "Copiado" : "Copiar"}</button>
                </div>
                <div className="invite-link-box">
                  <code>{resultado.contrasena}</code>
                  <button type="button" className="secondary-button" onClick={() => copiar(resultado.contrasena!, "contrasena")} title="Copiar contraseña">{copiado === "contrasena" ? <Check size={15} /> : <Copy size={15} />}{copiado === "contrasena" ? "Copiado" : "Copiar"}</button>
                </div>
              </>
            ) : (
              <p className="empty-note">El correo <strong>{resultado.correo}</strong> ya tenía una cuenta creada; se vinculó a {empleado.nombre} sin cambiar su contraseña. Puede seguir entrando con la que ya tenía.</p>
            )}
            <footer><button className="primary-button" type="button" onClick={onClose} title="Cerrar">Listo</button></footer>
          </>
        ) : mfa ? (
          <form className="access-stack" onSubmit={confirmarMfa}>
            {mfa.qr ? (
              <>
                <p className="empty-note">Para ver contraseñas necesitas un código de tu app de autenticación. Escanea este QR con Google Authenticator, Microsoft Authenticator, Authy o similar, y escribe el código de 6 dígitos que muestre.</p>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={mfa.qr} alt="Código QR para vincular el autenticador" width={180} height={180} style={{ background: "#fff", padding: 8, borderRadius: 8, alignSelf: "center" }} />
                <div className="invite-link-box"><code>{mfa.secreto}</code></div>
              </>
            ) : (
              <p className="empty-note">Escribe el código de 6 dígitos de tu app de autenticación para ver la contraseña.</p>
            )}
            <label><span>Código de verificación</span><input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={codigoMfa} onChange={(e) => setCodigoMfa(e.target.value)} placeholder="123456" /></label>
            {error && <div className="inline-alert error">{error}</div>}
            <footer><button className="secondary-button" type="button" onClick={() => { setMfa(null); setCodigoMfa(""); setError(null); }} title="Cancelar">Cancelar</button><button className="primary-button" type="submit" disabled={guardando} title="Verificar">{guardando ? "Verificando…" : "Verificar"}</button></footer>
          </form>
        ) : accesoActual ? (
          <div className="access-stack">
            <div className="form-grid two-columns">
              <label><span>Rol</span>{selectorRol(rol, setRol)}</label>
              <label><span>Estado</span><Select value={activo ? "activo" : "inactivo"} onChange={(valor) => setActivo(valor === "activo")}><option value="activo">Activo</option><option value="inactivo">Inactivo</option></Select></label>
            </div>
            <label><span>Correo de inicio de sesión</span><input type="email" value={correoAcceso} onChange={(e) => setCorreoAcceso(e.target.value)} placeholder="empleado@icsi.com" /></label>
            <label className="option-card">
              <div className="option-text">
                <strong>Permitir que el usuario cambie su contraseña</strong>
                <small>{permitirCambio ? "Verá un botón con una llave en la barra superior para cambiarla cuando quiera. Tú podrás seguir consultándola con tu código del autenticador." : "El usuario solo podrá entrar con la contraseña que le compartas. Si la olvida, tendrás que restablecérsela."}</small>
              </div>
              <input type="checkbox" role="switch" className="switch" checked={permitirCambio} onChange={(e) => setPermitirCambio(e.target.checked)} />
            </label>
            <label className="option-card">
              <div className="option-text">
                <strong>Pedir al usuario que cambie la contraseña al iniciar sesión</strong>
                <small>{marcaCambioActual === undefined
                  ? "Al entrar, el sistema le exigirá elegir una nueva contraseña antes de continuar. También se aplica al restablecerla."
                  : marcaCambioActual
                    ? forzarCambio
                      ? "Activo: al entrar se le pide elegir una nueva contraseña. Desactívalo y guarda para quitar el aviso sin cambiar su contraseña."
                      : "Al guardar se quitará el aviso: podrá seguir entrando con su contraseña actual."
                    : "Al entrar (o tras restablecerla), el sistema le exigirá elegir una nueva contraseña antes de continuar."}</small>
              </div>
              <input type="checkbox" role="switch" className="switch" checked={forzarCambio} onChange={(e) => setForzarCambio(e.target.checked)} />
            </label>
            <div className="action-row">
              <button type="button" className="secondary-button" disabled={guardando} onClick={consultar} title="Ver contraseña (requiere código del autenticador)"><Eye size={15} />Ver contraseña</button>
              <button type="button" className="secondary-button" disabled={guardando} onClick={restablecer} title="Restablecer contraseña"><KeyRound size={15} />Restablecer contraseña</button>
            </div>
            {error && <div className="inline-alert error">{error}</div>}
            <footer><button className="secondary-button" type="button" onClick={onClose} title="Cancelar">Cancelar</button><button className="primary-button" type="button" disabled={guardando} onClick={guardarCambios} title="Guardar cambios">{guardando ? "Guardando…" : "Guardar cambios"}</button></footer>
          </div>
        ) : coincidenciaCorreo ? (
          <>
            <p className="empty-note">Ya existe una cuenta con el correo <strong>{coincidenciaCorreo.correo}</strong> (rol {ETIQUETA_ROL[coincidenciaCorreo.rol]}) que no está vinculada a ningún empleado. Puedes vincularla a {empleado.nombre} en vez de crear una cuenta nueva.</p>
            {error && <div className="inline-alert error">{error}</div>}
            <footer><button className="secondary-button" type="button" onClick={onClose} title="Cancelar">Cancelar</button><button className="primary-button" type="button" disabled={guardando} onClick={() => vincular(coincidenciaCorreo.usuarioId)} title="Vincular cuenta">{guardando ? "Vinculando…" : "Vincular cuenta"}</button></footer>
          </>
        ) : (
          <form className="access-stack" onSubmit={crear}>
            <div className="form-grid two-columns">
              <label className="span-two"><span>Correo electrónico *</span><input required type="email" value={correo} onChange={(e) => setCorreo(e.target.value)} placeholder="empleado@icsi.com" /></label>
              <label className="span-two"><span>Rol</span>{selectorRol(rol, setRol)}</label>
            </div>
            <label className="option-card">
              <div className="option-text">
                <strong>Permitir que el usuario cambie su contraseña</strong>
                <small>{permitirCambio ? "Verá un botón con una llave en la barra superior para cambiarla cuando quiera. Tú podrás seguir consultándola con tu código del autenticador." : "El usuario solo podrá entrar con la contraseña que le compartas. Si la olvida, tendrás que restablecérsela."}</small>
              </div>
              <input type="checkbox" role="switch" className="switch" checked={permitirCambio} onChange={(e) => setPermitirCambio(e.target.checked)} />
            </label>
            <label className="option-card">
              <div className="option-text">
                <strong>Pedir al usuario que cambie la contraseña al iniciar sesión</strong>
                <small>Al entrar con la contraseña temporal, el sistema le exigirá elegir una nueva antes de continuar. Tú podrás seguir consultándola con tu código del autenticador.</small>
              </div>
              <input type="checkbox" role="switch" className="switch" checked={forzarCambio} onChange={(e) => setForzarCambio(e.target.checked)} />
            </label>
            <p className="empty-note">Se creará la cuenta con una contraseña temporal generada automáticamente, que podrás copiar y compartir con {empleado.nombre}. Si este correo ya tenía una cuenta creada (p. ej. desde el panel de Supabase), en vez de fallar se vinculará a este empleado sin tocar su contraseña.</p>
            {error && <div className="inline-alert error">{error}</div>}
            <footer><button className="secondary-button" type="button" onClick={onClose} title="Cancelar">Cancelar</button><button className="primary-button" type="submit" disabled={guardando} title="Crear acceso">{guardando ? "Creando…" : "Crear acceso"}</button></footer>
          </form>
        )}
      </div>
    </div>
  );
}

export function EmployeesView({ datos, anio, actualizando, onSave, onToggleEstado, onDelete, puedeGestionarAccesos = false, soloSaldo = false, error }: EmployeesViewProps) {
  const mostrarAccesos = supabaseConfigurado && accesosDisponibles && puedeGestionarAccesos;
  const [busqueda, setBusqueda] = useState("");
  const [formulario, setFormulario] = useState<EmpleadoFormulario | null>(null);
  const [accesos, setAccesos] = useState<AccesoUsuario[]>([]);
  const [gestionAcceso, setGestionAcceso] = useState<Empleado | null>(null);
  const [filtroEstado, setFiltroEstado] = useState<FiltroEstado>("todos");
  const [pagina, setPagina] = useState(0);
  const [seleccion, setSeleccion] = useState<Set<string>>(() => new Set());
  const [exportando, setExportando] = useState<"excel" | "pdf" | null>(null);
  const [errorExportacion, setErrorExportacion] = useState<string | null>(null);
  const empleados = useMemo(() => datos.empleados.filter((empleado) => (filtroEstado === "todos" || empleado.estado === filtroEstado)
    && `${empleado.nombre} ${empleado.numeroEmpleado} ${empleado.sede} ${empleado.proyecto}`.toLowerCase().includes(busqueda.toLowerCase())), [busqueda, datos.empleados, filtroEstado]);
  const totalPaginas = Math.max(1, Math.ceil(empleados.length / FILAS_POR_PAGINA));
  const paginaActual = Math.min(pagina, totalPaginas - 1);
  const inicioPagina = paginaActual * FILAS_POR_PAGINA;
  const empleadosPagina = empleados.slice(inicioPagina, inicioPagina + FILAS_POR_PAGINA);
  // La selección sobrevive a la búsqueda, pero solo cuenta (y se exporta) lo que sigue visible con los filtros.
  const seleccionados = empleados.filter((empleado) => seleccion.has(empleado.id));
  const todosSeleccionados = empleados.length > 0 && seleccionados.length === empleados.length;
  const alternarSeleccion = (id: string) => setSeleccion((actual) => {
    const siguiente = new Set(actual);
    if (siguiente.has(id)) siguiente.delete(id); else siguiente.add(id);
    return siguiente;
  });
  const alternarTodos = () => setSeleccion(todosSeleccionados ? new Set() : new Set(empleados.map((empleado) => empleado.id)));
  // Los días por derecho se otorgan en el aniversario de ingreso (LFT; el
  // sistema los suma solo ese día). En un saldo nuevo, la fecha de ingreso
  // aplica los días ya otorgados y disponibles = derecho + acumulados; uno
  // existente no se recalcula porque sus disponibles ya descuentan lo tomado.
  const hoy = format(new Date(), "yyyy-MM-dd");
  const actualizar = (campo: keyof EmpleadoFormulario, valor: string | number) => setFormulario((actual) => {
    if (!actual) return actual;
    const siguiente = { ...actual, [campo]: valor };
    if (!siguiente.saldoNuevo) return siguiente;
    if (campo === "fechaIngreso") {
      const derecho = diasOtorgadosAl(String(valor) || undefined, anio, hoy);
      if (derecho !== undefined) siguiente.diasPorDerecho = derecho;
    }
    if (campo === "fechaIngreso" || campo === "diasPorDerecho" || campo === "diasAcumulados") {
      siguiente.diasDisponibles = siguiente.diasPorDerecho + siguiente.diasAcumulados;
    }
    return siguiente;
  });
  const fechaIngresoFormulario = formulario?.fechaIngreso || undefined;
  const antiguedadFormulario = antiguedadEnAnio(fechaIngresoFormulario, anio);
  const derechoLft = diasPorDerechoEnAnio(fechaIngresoFormulario, anio);
  const aniversario = aniversarioEnAnio(fechaIngresoFormulario, anio);
  const notaDerecho = derechoLft === undefined || !aniversario
    ? "Captura la fecha de ingreso para calcular los días por derecho (LFT art. 76)."
    : derechoLft === 0
      ? `Sin días por derecho en ${anio}: cumple su primer año en ${anio + 1}.`
      : aniversario > hoy
        // Si RRHH ya capturó los días, 028 no los vuelve a sumar; solo se usan desde el aniversario.
        ? (formulario?.diasPorDerecho ?? 0) > 0
          ? `Los ${formulario?.diasPorDerecho} día(s) por derecho de ${anio} corresponden a los ${antiguedadFormulario} año(s) que cumple el ${format(parseISO(aniversario), "d 'de' MMMM yyyy", { locale: es })}: se pueden usar a partir de esa fecha.`
          : `El ${format(parseISO(aniversario), "d 'de' MMMM yyyy", { locale: es })} cumple ${antiguedadFormulario} año(s) y se le sumarán ${derechoLft} día(s) por derecho automáticamente; podrá usarlos desde esa fecha.`
        : `${derechoLft} día(s) por derecho otorgados el ${format(parseISO(aniversario), "d 'de' MMMM yyyy", { locale: es })} por ${antiguedadFormulario} año(s) de antigüedad.`;
  const accesoDe = (empleado: Empleado) => accesos.find((item) => item.empleadoId === empleado.id);
  const etiquetaAcceso = (empleado: Empleado) => {
    const acceso = accesoDe(empleado);
    return acceso ? `${ETIQUETA_ROL[acceso.rol]}${acceso.activo ? "" : " · inactivo"}${acceso.debeCambiarContrasena ? " · cambio de contraseña pendiente" : ""}` : "Sin acceso";
  };

  // Exporta lo mismo que muestra la tabla (sin CURP ni NSS, solo si están capturados):
  // los seleccionados si hay selección; si no, todos los registros filtrados.
  const exportar = async (formato: "excel" | "pdf") => {
    const filas = seleccionados.length ? seleccionados : empleados;
    const encabezados = ["Número", "Nombre", "Categoría", "Proyecto", "Sede", "Fecha de ingreso", "Días por derecho", "Acumulados", "Disponibles", "Tomados", "Identificación", "Estado", ...(mostrarAccesos ? ["Acceso"] : [])];
    const tabla = {
      titulo: `Personal ${anio}`,
      subtitulo: [
        `${filas.length} ${filas.length === 1 ? "registro" : "registros"}${seleccionados.length ? " seleccionados" : ""}`,
        filtroEstado !== "todos" ? `Estado: ${ETIQUETA_FILTRO[filtroEstado].toLowerCase()}` : "",
        busqueda.trim() ? `Búsqueda: «${busqueda.trim()}»` : "",
        `Generado el ${format(new Date(), "d 'de' MMMM yyyy, HH:mm", { locale: es })}`,
      ].filter(Boolean).join(" · "),
      encabezados,
      filas: filas.map((empleado) => [
        empleado.numeroEmpleado,
        empleado.nombre,
        empleado.categoria,
        empleado.proyecto,
        empleado.sede,
        empleado.fechaIngreso ? format(parseISO(empleado.fechaIngreso), "dd/MM/yyyy") : "",
        empleado.saldo.diasPorDerecho,
        empleado.saldo.diasAcumulados,
        empleado.saldo.diasDisponibles,
        empleado.saldo.diasTomados,
        empleado.curp || empleado.nss ? "Capturada" : "Pendiente",
        empleado.estado === "activo" ? "Activo" : "Inactivo",
        ...(mostrarAccesos ? [etiquetaAcceso(empleado)] : []),
      ]),
    };
    const nombreArchivo = `personal-saldo-${anio}_${format(new Date(), "yyyy-MM-dd")}`;
    setExportando(formato);
    setErrorExportacion(null);
    try {
      if (formato === "excel") descargarExcel(tabla, nombreArchivo);
      else await descargarPdf(tabla, nombreArchivo);
    } catch {
      setErrorExportacion(`No fue posible generar el ${formato === "excel" ? "archivo de Excel" : "PDF"}. Inténtalo de nuevo.`);
    } finally {
      setExportando(null);
    }
  };
  const registrosAExportar = seleccionados.length || empleados.length;

  const cargarAccesos = useCallback(() => {
    if (!mostrarAccesos) return;
    void listarAccesos().then(setAccesos).catch(() => {});
  }, [mostrarAccesos]);
  useEffect(() => { cargarAccesos(); }, [cargarAccesos]);

  const [motivoPendiente, setMotivoPendiente] = useState(false);
  const motivoAjusteRef = useRef<HTMLElement>(null);
  const guardar = async (evento: React.FormEvent) => {
    evento.preventDefault();
    if (!formulario) return;
    // Sin motivo no se deshabilita el botón: se señala el campo que falta.
    if (cambioSaldo(formulario) && !formulario.motivoAjuste?.trim()) { setMotivoPendiente(true); motivoAjusteRef.current?.focus(); return; }
    const correcto = await onSave({ ...formulario, curp: formulario.curp.toUpperCase() });
    if (correcto) setFormulario(null);
  };

  const alternarEstado = (empleado: Empleado) => {
    const siguiente = empleado.estado === "activo" ? "inactivo" : "activo";
    const mensaje = siguiente === "inactivo"
      ? `¿Dar de baja a ${empleado.nombre}? No podrá recibir nuevas solicitudes de vacaciones hasta reactivarlo.`
      : `¿Reactivar a ${empleado.nombre}?`;
    if (window.confirm(mensaje)) void onToggleEstado(empleado.id, siguiente);
  };

  const eliminar = (empleado: Empleado) => {
    if (window.confirm(`¿Eliminar a ${empleado.nombre} de forma permanente? Su historial de solicitudes se conservará pero dejará de aparecer en el sistema.`)) {
      void onDelete?.(empleado.id);
    }
  };

  return (
    <div className="page-stack">
      <section className="page-title-row">
        <div><span className="eyebrow">Administración</span><h1>Personal</h1><p>Expediente, asignación y saldo vacacional del equipo.</p></div>
        {!soloSaldo && <button className="primary-button" type="button" onClick={() => { setMotivoPendiente(false); setFormulario({ ...formularioVacio }); }} title="Alta de empleado"><Plus size={17} />Alta de empleado</button>}
      </section>

      <section className="content-card table-card people-card">
        <header className="table-toolbar people-toolbar">
          <div className="people-toolbar-left">
            <div className="search-field"><Search size={17} /><input value={busqueda} onChange={(evento) => { setBusqueda(evento.target.value); setPagina(0); }} placeholder="Buscar por nombre, número, sede o proyecto" aria-label="Buscar personal" /></div>
            {seleccionados.length > 0 && (
              <span className="people-selection" role="status">
                {seleccionados.length} {seleccionados.length === 1 ? "seleccionado" : "seleccionados"}
                <button type="button" className="text-button" onClick={() => setSeleccion(new Set())}>Quitar selección</button>
              </span>
            )}
          </div>
          <div className="people-toolbar-right">
            <div className="table-pagination" aria-label="Paginación">
              <span>{empleados.length ? `${inicioPagina + 1} – ${inicioPagina + empleadosPagina.length}` : "0"} <span className="table-pagination-total">de {empleados.length}</span></span>
              <button type="button" className="table-tool" onClick={() => setPagina(paginaActual - 1)} disabled={paginaActual === 0} aria-label="Página anterior" title="Página anterior"><ChevronLeft size={20} /></button>
              <button type="button" className="table-tool" onClick={() => setPagina(paginaActual + 1)} disabled={paginaActual >= totalPaginas - 1} aria-label="Página siguiente" title="Página siguiente"><ChevronRight size={20} /></button>
            </div>
            <div className="table-tools">
              <MenuTabla
                icono={<Funnel size={19} />}
                etiqueta={filtroEstado === "todos" ? "Filtrar por estado" : `Filtrar por estado (${ETIQUETA_FILTRO[filtroEstado].toLowerCase()})`}
                titulo="Filtrar por estado"
                activo={filtroEstado !== "todos"}
                opciones={(Object.keys(ETIQUETA_FILTRO) as FiltroEstado[]).map((estado) => ({
                  id: estado,
                  etiqueta: ETIQUETA_FILTRO[estado],
                  seleccionada: filtroEstado === estado,
                  onSelect: () => { setFiltroEstado(estado); setPagina(0); },
                }))}
              />
              <MenuTabla
                icono={exportando ? <span className="table-tool-spinner" aria-hidden="true" /> : <Download size={19} />}
                etiqueta={exportando ? "Generando archivo…" : "Descargar"}
                titulo={`Descargar ${registrosAExportar} ${registrosAExportar === 1 ? "registro" : "registros"}${seleccionados.length ? " seleccionados" : ""}`}
                deshabilitado={Boolean(exportando) || empleados.length === 0}
                opciones={[
                  { id: "excel", etiqueta: "Excel (.xlsx)", descripcion: "Hoja de cálculo con filtros", icono: <FileSpreadsheet size={18} />, onSelect: () => void exportar("excel") },
                  { id: "pdf", etiqueta: "PDF (.pdf)", descripcion: "Documento listo para imprimir", icono: <FileText size={18} />, onSelect: () => void exportar("pdf") },
                ]}
              />
            </div>
          </div>
        </header>
        {errorExportacion && <p className="inline-alert error people-export-error" role="alert">{errorExportacion}</p>}
        <div className="responsive-table-wrap">
          <table className="data-table employee-table people-table">
            <thead><tr>
              <th className="th-check"><input type="checkbox" className="table-check" checked={todosSeleccionados} ref={(casilla) => { if (casilla) casilla.indeterminate = seleccionados.length > 0 && !todosSeleccionados; }} onChange={alternarTodos} disabled={empleados.length === 0} aria-label="Seleccionar todos los registros filtrados" title="Seleccionar todos los registros filtrados" /></th>
              <th className="th-flex">Empleado</th><th>Proyecto</th><th>Sede</th><th>Ingreso</th><th>Disponibles</th><th>Tomados</th><th>Identificación</th><th>Estado</th>{mostrarAccesos && <th>Acceso</th>}<th className="th-actions">Acciones</th>
            </tr></thead>
            <tbody>
              {empleadosPagina.length === 0 && (
                <tr><td className="people-empty" colSpan={mostrarAccesos ? 11 : 10}>No hay registros que coincidan con la búsqueda o el filtro.</td></tr>
              )}
              {empleadosPagina.map((empleado) => (
                <tr key={empleado.id} className={seleccion.has(empleado.id) ? "selected" : undefined}>
                  <td className="td-check"><input type="checkbox" className="table-check" checked={seleccion.has(empleado.id)} onChange={() => alternarSeleccion(empleado.id)} aria-label={`Seleccionar a ${empleado.nombre}`} /></td>
                  <td><div className="person-cell"><span className="avatar small" style={{ background: empleado.color }}>{empleado.nombre.split(" ").slice(0, 2).map((parte) => parte[0]).join("")}</span><div><strong>{empleado.nombre}</strong><span>{empleado.numeroEmpleado} · {empleado.categoria}</span></div></div></td>
                  <td>{empleado.proyecto}</td>
                  <td>{empleado.sede}</td>
                  <td>{empleado.fechaIngreso ? format(parseISO(empleado.fechaIngreso), "d MMM yyyy", { locale: es }) : "—"}</td>
                  <td><span className="balance-pair"><b>{empleado.saldo.diasDisponibles}</b><span>de</span><b>{empleado.saldo.diasAcumulados}</b></span><span className="table-secondary">disponibles / acumulados</span></td>
                  <td><span className="count-chip">{empleado.saldo.diasTomados} días</span></td>
                  <td>{empleado.curp || empleado.nss ? <span className="secure-label"><ShieldCheck size={14} />Capturada</span> : <span className="muted-label">Pendiente</span>}</td>
                  <td><span className={`status-pill ${empleado.estado}`}>{empleado.estado}</span></td>
                  {mostrarAccesos && <td>{accesoDe(empleado) ? <span className={`status-pill ${accesoDe(empleado)!.activo ? "aprobada" : "rechazada"}`}>{etiquetaAcceso(empleado)}</span> : <span className="muted-label">Sin acceso</span>}</td>}
                  <td>
                    <div className="row-actions">
                      {mostrarAccesos && <button className="icon-button subtle" type="button" onClick={() => setGestionAcceso(empleado)} aria-label={`Gestionar acceso de ${empleado.nombre}`} title="Gestionar acceso"><KeyRound size={16} /></button>}
                      <button className="icon-button subtle" type="button" disabled={actualizando || (soloSaldo && empleado.saldo.registrado === false)} onClick={() => { setMotivoPendiente(false); setFormulario(desdeEmpleado(empleado)); }} aria-label={`${soloSaldo ? "Ajustar saldo de" : "Editar"} ${empleado.nombre}`} title={`${soloSaldo ? "Ajustar saldo de" : "Editar"} ${empleado.nombre}`}><Pencil size={16} /></button>
                      {!soloSaldo && <button className="icon-button subtle" type="button" disabled={actualizando} onClick={() => alternarEstado(empleado)} aria-label={empleado.estado === "activo" ? `Dar de baja a ${empleado.nombre}` : `Reactivar a ${empleado.nombre}`} title={empleado.estado === "activo" ? `Dar de baja a ${empleado.nombre}` : `Reactivar a ${empleado.nombre}`}>{empleado.estado === "activo" ? <UserX size={16} /> : <UserCheck size={16} />}</button>}
                      {onDelete && <button className="icon-button subtle danger" type="button" disabled={actualizando} onClick={() => eliminar(empleado)} aria-label={`Eliminar ${empleado.nombre}`} title={`Eliminar ${empleado.nombre}`}><Trash2 size={16} /></button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {formulario && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(evento) => { if (evento.target === evento.currentTarget) setFormulario(null); }}>
          <form className="form-modal employee-form" onSubmit={guardar}>
            <header><div><span className="eyebrow">{soloSaldo ? formulario.nombre : formulario.id ? "Modificar registro" : "Nuevo registro"}</span><h2>{soloSaldo ? "Ajustar saldo vacacional" : formulario.id ? "Editar empleado" : "Alta de empleado"}</h2></div><button className="icon-button" type="button" onClick={() => setFormulario(null)} aria-label="Cerrar" title="Cerrar"><X size={19} /></button></header>
            {!soloSaldo && <div className="form-grid two-columns">
              <label className="span-two"><span>Nombre completo *</span><input required value={formulario.nombre} onChange={(e) => actualizar("nombre", e.target.value)} /></label>
              <label><span>Número de empleado *</span><input required value={formulario.numeroEmpleado} onChange={(e) => actualizar("numeroEmpleado", e.target.value)} /></label>
              <label><span>Correo electrónico</span><input type="email" value={formulario.correo} onChange={(e) => actualizar("correo", e.target.value)} /></label>
              <label><span>WhatsApp (10 dígitos)</span><input inputMode="numeric" maxLength={10} value={formulario.telefonoWhatsapp} onChange={(e) => actualizar("telefonoWhatsapp", e.target.value.replace(/\D/g, ""))} placeholder="9212226747" /></label>
              <label><span>CURP</span><input maxLength={18} value={formulario.curp} onChange={(e) => actualizar("curp", e.target.value.toUpperCase())} placeholder="18 caracteres" /></label>
              <label><span>NSS</span><input inputMode="numeric" maxLength={11} value={formulario.nss} onChange={(e) => actualizar("nss", e.target.value.replace(/\D/g, ""))} placeholder="11 dígitos" /></label>
              <label><span>Sede</span><Select value={formulario.sedeId} onChange={(valor) => actualizar("sedeId", valor)}><option value="">Seleccionar</option>{datos.sedes.map((item) => <option value={item.id} key={item.id}>{item.nombre}</option>)}</Select></label>
              <label><span>Proyecto</span><Select value={formulario.proyectoId} onChange={(valor) => actualizar("proyectoId", valor)}><option value="">Seleccionar</option>{datos.proyectos.map((item) => <option value={item.id} key={item.id}>{item.nombre}</option>)}</Select></label>
              <label><span>Categoría</span><Select value={formulario.categoriaId} onChange={(valor) => actualizar("categoriaId", valor)}><option value="">Seleccionar</option>{datos.categorias.map((item) => <option value={item.id} key={item.id}>{item.nombre}</option>)}</Select></label>
              <label><span>Fecha de ingreso</span><input type="date" value={formulario.fechaIngreso} onChange={(e) => actualizar("fechaIngreso", e.target.value)} /></label>
              <label><span>Jefe inmediato</span><Select value={formulario.jefeInmediatoId} onChange={(valor) => actualizar("jefeInmediatoId", valor)}><option value="">Sin jefe asignado</option>{datos.empleados.filter((item) => item.id !== formulario.id).map((item) => <option value={item.id} key={item.id}>{item.nombre}</option>)}</Select></label>
              <label><span>Día de descanso</span><Select value={formulario.diaDescanso} onChange={(valor) => actualizar("diaDescanso", valor)}><option value="">Sin definir (cuenta todos los días)</option>{DIAS_SEMANA.map((dia, indice) => <option value={String(indice)} key={dia}>{dia}</option>)}</Select></label>
              <label><span>Color en calendario</span><span className="color-input"><input type="color" value={formulario.color} onChange={(e) => actualizar("color", e.target.value)} /><code>{formulario.color}</code></span></label>
            </div>}
            <section className="employee-balance" aria-labelledby="employee-balance-title" aria-describedby="employee-balance-help">
              <header className="employee-balance-header">
                <h3 id="employee-balance-title"><BadgeCheck size={18} aria-hidden="true" />Saldo vacacional</h3>
                <span className="employee-balance-year">{anio}</span>
              </header>
              <div className="form-grid three-columns">
              <label><span>Días por derecho</span><input type="number" min="0" step="0.5" value={formulario.diasPorDerecho} onChange={(e) => actualizar("diasPorDerecho", Number(e.target.value))} /></label>
              <label><span>Acumulados a la fecha</span><input type="number" min="0" step="0.5" value={formulario.diasAcumulados} onChange={(e) => actualizar("diasAcumulados", Number(e.target.value))} /></label>
              <label><span>Disponibles actuales</span><input type="number" min="0" step="0.5" value={formulario.diasDisponibles} onChange={(e) => actualizar("diasDisponibles", Number(e.target.value))} /></label>
              </div>
              <p className="employee-balance-help" id="employee-balance-help">
                {notaDerecho}
                {" "}
                {formulario.saldoNuevo ? "Disponibles = derecho + acumulados (días no usados del año anterior)." : "Disponibles ya descuenta los días tomados en el año."}
              </p>
              {cambioSaldo(formulario) && <div className="balance-adjustment">
                <p className="employee-balance-help" role="status">
                  Disponibles: {formulario.saldoAnterior!.diasDisponibles} → {formulario.diasDisponibles} días
                  {" · "}Cambio: {formulario.diasDisponibles - formulario.saldoAnterior!.diasDisponibles > 0 ? "+" : ""}{formulario.diasDisponibles - formulario.saldoAnterior!.diasDisponibles} días.
                </p>
                <CampoMotivo etiqueta="Motivo del ajuste" maxLength={2000} ayuda="Obligatorio al aumentar o disminuir días; queda en el historial con tu usuario y la fecha. Ejemplo: descuento de 4 días por ausencias, solicitado por el empleado." valor={formulario.motivoAjuste ?? ""} invalido={motivoPendiente && !formulario.motivoAjuste?.trim()} campoRef={motivoAjusteRef} onChange={(valor) => actualizar("motivoAjuste", valor)} />
              </div>}
            </section>
            {error && <p className="inline-alert error" role="alert">{error}</p>}
            <footer><button className="secondary-button" type="button" onClick={() => setFormulario(null)} title="Cancelar">Cancelar</button><button className="primary-button" type="submit" disabled={actualizando} title={actualizando ? "Guardando…" : soloSaldo ? "Guardar ajuste" : "Guardar empleado"}>{actualizando ? "Guardando…" : soloSaldo ? "Guardar ajuste" : "Guardar empleado"}</button></footer>
          </form>
        </div>
      )}

      {gestionAcceso && (
        <AccessModal
          empleado={gestionAcceso}
          accesos={accesos}
          onClose={() => setGestionAcceso(null)}
          onRefrescar={cargarAccesos}
        />
      )}
    </div>
  );
}
