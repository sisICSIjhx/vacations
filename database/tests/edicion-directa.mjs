// PostgreSQL embebido con 017 y 033 reales (y 026 para el historial): cuando una
// edicion de fechas se aplica de inmediato y cuando espera al administrador.
// No conecta a Supabase ni envia avisos. PGLITE_MODULE debe apuntar a
// node_modules/@electric-sql/pglite/dist/index.js de una instalacion temporal.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const sql = nombre => readFileSync(new URL(`../${nombre}`, import.meta.url), 'utf8');
const funcion = (archivo, nombre) => {
  const coincidencia = sql(archivo).match(new RegExp(`create or replace function vacaciones\\.${nombre}\\([\\s\\S]*?\\$\\$;`));
  assert.ok(coincidencia, `no se encontro ${nombre} en ${archivo}`);
  return coincidencia[0];
};

await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema vacaciones;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
  grant usage on schema vacaciones, auth to anon, authenticated, service_role;
`);

for (const archivo of ['001_esquema_inicial.sql', '004_flujo_aprobacion_tres_niveles.sql', '008_notificaciones_whatsapp.sql', '022_conservar_dias_y_cancelar_con_motivo.sql']) {
  for (const tabla of sql(archivo).match(/create table if not exists vacaciones\.[\s\S]*?\n\);/gi) ?? []) await db.exec(tabla);
}

await db.exec(`
  alter table vacaciones.perfiles_usuario drop constraint perfiles_usuario_rol_check;
  alter table vacaciones.empleados add column jefe_inmediato_id uuid;
  alter table vacaciones.solicitudes_ausencia
    add column etapa_aprobacion text default 'rrhh',
    add column descuenta_saldo boolean not null default true,
    add column registro_extemporaneo boolean not null default false,
    add column motivo_cancelacion text, add column cancelado_en timestamptz,
    add column cancelado_por uuid, add column cancelado_por_nombre text;
  -- Un dia descontado por dia natural del periodo: basta para saldo y bitacora.
  create view vacaciones.v_dias_solicitud_calendario as
    select s.id as solicitud_ausencia_id, dia::date as fecha_calendario, 1::numeric as dias_descontados
    from vacaciones.solicitudes_ausencia s,
         generate_series(s.fecha_inicio::timestamp, s.fecha_fin::timestamp, interval '1 day') dia
    where s.eliminado_en is null;
`);
await db.exec(funcion('001_esquema_inicial.sql', 'es_administrador'));
await db.exec(funcion('001_esquema_inicial.sql', 'empleado_actual_id'));
await db.exec(sql('017_solicitudes_edicion.sql'));
await db.exec(sql('026_historial_actividad.sql'));
const migracion = sql('033_edicion_directa_sin_revisar.sql');
await db.exec(migracion);
await db.exec(migracion); // seguro de re-ejecutar

const admin = '10000000-0000-0000-0000-000000000001';
const duenio = '10000000-0000-0000-0000-000000000002';
const otro = '10000000-0000-0000-0000-000000000003';
const org = '20000000-0000-0000-0000-000000000001';
const emp = '30000000-0000-0000-0000-000000000001';
const empSinSaldo = '30000000-0000-0000-0000-000000000002';
const tipo = '40000000-0000-0000-0000-000000000001';

// Fechas relativas al dia de hoy en Mexico, que es el que usa la funcion.
const { rows: [{ hoy }] } = await db.query("select (now() at time zone 'America/Mexico_City')::date::text as hoy");
const dia = n => { const f = new Date(`${hoy}T00:00:00Z`); f.setUTCDate(f.getUTCDate() + n); return f.toISOString().slice(0, 10); };
const anios = [...new Set([0, 60].map(n => Number(dia(n).slice(0, 4))))];

await db.exec(`
  insert into auth.users values ('${admin}'), ('${duenio}'), ('${otro}');
  insert into vacaciones.organizaciones (id, codigo, nombre) values ('${org}', 'PRUEBA', 'Organización de prueba');
  insert into vacaciones.empleados (id, organizacion_id, numero_empleado, nombre_completo)
    values ('${emp}', '${org}', 'P001', 'Persona de prueba'), ('${empSinSaldo}', '${org}', 'P002', 'Persona sin saldo');
  insert into vacaciones.perfiles_usuario (usuario_id, empleado_id, nombre_visible, rol, activo) values
    ('${admin}', null, 'Administradora de prueba', 'administrador', true),
    ('${duenio}', '${emp}', 'Persona de prueba', 'empleado', true),
    ('${otro}', '${empSinSaldo}', 'Persona sin saldo', 'empleado', true);
  insert into vacaciones.tipos_ausencia (id, organizacion_id, codigo, nombre) values ('${tipo}', '${org}', 'VAC', 'Vacaciones');
  ${anios.map(anio => `insert into vacaciones.asignaciones_ausencia (empleado_id, tipo_ausencia_id, anio_asignacion, dias_disponibles)
    values ('${emp}', '${tipo}', ${anio}, 200), ('${empSinSaldo}', '${tipo}', ${anio}, 3);`).join('\n')}
`);

let consecutivo = 0;
async function crear({ empleado = emp, estado = 'pendiente', etapa = 'rrhh', inicio = 30, fin = 33, comentarios = null, extemporanea = false } = {}) {
  await db.exec('reset role');
  consecutivo += 1;
  const id = `50000000-0000-0000-0000-${String(consecutivo).padStart(12, '0')}`;
  await db.query(`insert into vacaciones.solicitudes_ausencia
    (id, organizacion_id, empleado_id, tipo_ausencia_id, estado, etapa_aprobacion, fecha_inicio, fecha_fin, comentarios, registro_extemporaneo)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [id, org, empleado, tipo, estado, etapa, dia(inicio), dia(fin), comentarios, extemporanea]);
  return id;
}
const como = async usuario => {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)", [usuario]);
  await db.exec('set role authenticated');
};
const editar = async (id, inicio, fin, motivo = 'Cambio de planes') => (await db.query(
  'select * from vacaciones.solicitar_edicion_solicitud($1, $2, $3, $4, $5)', [id, motivo, dia(inicio), dia(fin), dia(fin + 1)])).rows[0];
const uno = async (consulta, parametros = []) => {
  await db.exec('reset role');
  return (await db.query(consulta, parametros)).rows[0];
};
const fechas = async id => uno('select fecha_inicio::text as inicio, fecha_fin::text as fin from vacaciones.solicitudes_ausencia where id = $1', [id]);
const avisos = async (id, tipoAviso) => Number((await uno('select count(*) n from vacaciones.notificaciones where solicitud_ausencia_id = $1 and tipo = $2', [id, tipoAviso])).n);

// Pendiente en RRHH y el inicio se pospone: se aplica de inmediato.
const pospuesta = await crear();
await como(duenio);
const directa = await editar(pospuesta, 32, 36);
assert.equal(directa.estado, 'aplicada');
assert.deepEqual(await fechas(pospuesta), { inicio: dia(32), fin: dia(36) });
assert.match(directa.respuesta, /Aplicada de inmediato/);
assert.equal(directa.resuelto_por_nombre, 'Aplicación automática');
assert.equal(directa.valores_anteriores.fecha_inicio, dia(30));
assert.equal(Number(directa.valores_anteriores.dias), 4);
assert.equal(directa.valores_nuevos.fecha_fin, dia(36));
assert.equal(Number(directa.valores_nuevos.dias), 5);
assert.equal(await avisos(pospuesta, 'edicion_aplicada'), 1, 'un aviso de edicion aplicada');
assert.equal(await avisos(pospuesta, 'edicion_solicitada'), 0, 'sin aviso de accion requerida');
const eventos = (await uno("select array_agg(accion order by id) a from vacaciones.historial_actividad where solicitud_id = $1 and entidad = 'solicitudes_edicion'", [pospuesta])).a;
assert.deepEqual(eventos, ['edicion_solicitada', 'edicion_aplicada']);

// Ya sin edicion pendiente, puede volver a editar; adelantar a 15 dias o mas de hoy tambien es directo.
await como(duenio);
assert.equal((await editar(pospuesta, 15, 18)).estado, 'aplicada');
assert.deepEqual(await fechas(pospuesta), { inicio: dia(15), fin: dia(18) });

// Adelantar el inicio a menos de 15 dias de hoy acorta la anticipacion: lo revisa el administrador.
const adelantada = await crear();
await como(duenio);
const enRevision = await editar(adelantada, 5, 8);
assert.equal(enRevision.estado, 'pendiente');
assert.deepEqual(await fechas(adelantada), { inicio: dia(30), fin: dia(33) }, 'la solicitud conserva sus fechas');
assert.equal(await avisos(adelantada, 'edicion_solicitada'), 1);
await como(duenio);
await assert.rejects(editar(adelantada, 31, 34), /ya tiene una edicion pendiente/);

// El flujo de 017 sigue igual: el administrador aplica la que quedo pendiente.
await como(admin);
const aplicada = (await db.query('select * from vacaciones.aplicar_edicion_solicitud($1, $2, $3, $4, $5, $6)',
  [enRevision.id, dia(5), dia(8), dia(9), null, 'Autorizado por direccion'])).rows[0];
assert.equal(aplicada.estado, 'aplicada');
assert.equal(aplicada.resuelto_por_nombre, 'Administradora de prueba');
assert.deepEqual(await fechas(adelantada), { inicio: dia(5), fin: dia(8) });

// Urgente o extemporanea: no se les exige anticipacion, asi que adelantar tambien es directo.
const urgente = await crear({ comentarios: '[URGENTE] Asunto familiar' });
const extemporanea = await crear({ extemporanea: true });
await como(duenio);
assert.equal((await editar(urgente, 3, 6)).estado, 'aplicada');
assert.equal((await editar(extemporanea, 3, 6)).estado, 'aplicada');

// Ya la aprobo alguien, ya esta aprobada o no tiene revision en curso: espera al administrador.
for (const caso of [{ etapa: 'jefe_inmediato' }, { etapa: 'mesa_directiva' }, { estado: 'aprobada', etapa: 'aprobada' }, { estado: 'planeada' }]) {
  const id = await crear(caso);
  await como(duenio);
  assert.equal((await editar(id, 32, 36)).estado, 'pendiente', JSON.stringify(caso));
  assert.deepEqual(await fechas(id), { inicio: dia(30), fin: dia(33) }, JSON.stringify(caso));
}

// Sin saldo para el nuevo periodo no se guarda nada: ni fechas ni edicion.
const sinSaldo = await crear({ empleado: empSinSaldo, inicio: 30, fin: 31 });
await como(otro);
await assert.rejects(editar(sinSaldo, 30, 36), /Saldo insuficiente/);
assert.deepEqual(await fechas(sinSaldo), { inicio: dia(30), fin: dia(31) });
assert.equal(Number((await uno('select count(*) n from vacaciones.solicitudes_edicion where solicitud_ausencia_id = $1', [sinSaldo])).n), 0);

// Permisos y validaciones de 017 sin cambios.
await como(otro);
await assert.rejects(editar(pospuesta, 40, 44), /Solo puedes pedir la edicion de tus propias solicitudes/);
await como(duenio);
await assert.rejects(editar(pospuesta, 40, 44, '   '), /Indica el motivo/);
await assert.rejects(editar(pospuesta, 44, 40), /la fecha final no puede ser anterior/);
const rechazada = await crear({ estado: 'rechazada', etapa: 'rechazada' });
await como(duenio);
await assert.rejects(editar(rechazada, 32, 36), /no puede editarse/);

// El administrador, en nombre del empleado, obtiene el mismo resultado directo.
const porAdmin = await crear();
await como(admin);
const deAdmin = await editar(porAdmin, 31, 34);
assert.equal(deAdmin.estado, 'aplicada');
assert.equal(deAdmin.solicitado_por_nombre, 'Administradora de prueba');

await db.close();
console.log('edicion-directa: OK');
