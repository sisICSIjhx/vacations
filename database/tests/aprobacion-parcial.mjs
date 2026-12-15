// Aprobación parcial (034) en PostgreSQL embebido con la RPC real.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const sql = nombre => readFileSync(new URL(`../${nombre}`, import.meta.url), 'utf8');

await db.exec(`
  create role authenticated;
  create role service_role;
  create schema auth;
  create schema vacaciones;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema vacaciones, auth to authenticated;
`);
for (const archivo of ['001_esquema_inicial.sql', '004_flujo_aprobacion_tres_niveles.sql', '017_solicitudes_edicion.sql']) {
  for (const tabla of sql(archivo).match(/create table if not exists vacaciones\.[\s\S]*?\n\);/g) ?? []) {
    await db.exec(tabla);
  }
}
await db.exec(sql('001_esquema_inicial.sql').match(/create or replace function vacaciones\.es_administrador\(\)[\s\S]*?\$\$;/)[0]);
await db.exec(`
  alter table vacaciones.perfiles_usuario drop constraint perfiles_usuario_rol_check;
  alter table vacaciones.empleados add column jefe_inmediato_id uuid;
  alter table vacaciones.solicitudes_ausencia
    add column etapa_aprobacion text default 'rrhh',
    add column etapa_rechazo text,
    add column descuenta_saldo boolean not null default true,
    add column registro_extemporaneo boolean not null default false;
  -- Un día descontado por cada día natural del periodo.
  create view vacaciones.v_dias_solicitud_calendario as
    select s.id as solicitud_ausencia_id, d::date as fecha_calendario, 1 as dias_descontados
    from vacaciones.solicitudes_ausencia s, generate_series(s.fecha_inicio, s.fecha_fin, interval '1 day') d;
`);
await db.exec(sql('013_jefe_mesa_directiva.sql'));
await db.exec(sql('031_anticipacion_fecha_solicitud.sql'));
const migracion = sql('034_aprobacion_parcial.sql');
await db.exec(migracion);
await db.exec(migracion);

const rrhh = '10000000-0000-0000-0000-000000000001';
const mesa = '10000000-0000-0000-0000-000000000002';
const org = '20000000-0000-0000-0000-000000000001';
const emp = '30000000-0000-0000-0000-000000000001';
const tipo = '40000000-0000-0000-0000-000000000001';
await db.exec(`
  insert into auth.users values ('${rrhh}'), ('${mesa}');
  insert into vacaciones.perfiles_usuario (usuario_id, nombre_visible, rol)
    values ('${rrhh}', 'RRHH de prueba', 'rrhh'), ('${mesa}', 'Mesa de prueba', 'mesa_directiva');
  insert into vacaciones.organizaciones (id, codigo, nombre) values ('${org}', 'PRUEBA', 'Organización de prueba');
  insert into vacaciones.empleados (id, organizacion_id, numero_empleado, nombre_completo)
    values ('${emp}', '${org}', 'P001', 'Persona de prueba');
  insert into vacaciones.tipos_ausencia (id, organizacion_id, codigo, nombre)
    values ('${tipo}', '${org}', 'VAC', 'Vacaciones');
  insert into vacaciones.asignaciones_ausencia (empleado_id, tipo_ausencia_id, anio_asignacion, dias_disponibles)
    values ('${emp}', '${tipo}', 2027, 8);
`);

const como = async usuario => {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [usuario]);
  await db.exec('set role authenticated');
};
async function solicitar() {
  await db.exec('reset role');
  const { rows } = await db.query(`
    insert into vacaciones.solicitudes_ausencia (organizacion_id, empleado_id, tipo_ausencia_id, estado, fecha_inicio, fecha_fin, fecha_reintegro, solicitado_en)
    values ($1, $2, $3, 'pendiente', '2027-02-01', '2027-02-10', '2027-02-11', '2027-01-01') returning id`, [org, emp, tipo]);
  return rows[0].id;
}
const revisar = (id, etapa, decision, inicio = null, fin = null) => db.query(`
  select r.etapa_aprobacion as etapa, r.fecha_inicio::text as inicio, r.fecha_fin::text as fin, r.fecha_reintegro::text as reintegro
  from vacaciones.revisar_solicitud($1, $2, $3, 'Nota', $4, $5) r`, [id, etapa, decision, inicio, fin]).then(r => r.rows[0]);
const saldo = async () => { await db.exec('reset role'); return Number((await db.query('select dias_disponibles from vacaciones.asignaciones_ausencia')).rows[0].dias_disponibles); };

// 10 días con saldo de 8: completa no alcanza; RRHH aprueba solo 6.
const antonio = await solicitar();
await como(rrhh);
await assert.rejects(revisar(antonio, 'rrhh', 'aprobado'), /Saldo insuficiente/);
await assert.rejects(revisar(antonio, 'rrhh', 'aprobado', '2027-01-31', '2027-02-06'), /dentro del solicitado/);
await assert.rejects(revisar(antonio, 'rrhh', 'rechazado', null, '2027-02-06'), /Solo RRHH o Mesa/);
const parcial = await revisar(antonio, 'rrhh', 'aprobado', null, '2027-02-06');
assert.deepEqual(parcial, { etapa: 'mesa_directiva', inicio: '2027-02-01', fin: '2027-02-06', reintegro: null });
await db.exec('reset role');
const { comentario } = (await db.query('select comentario from vacaciones.revisiones_solicitud where solicitud_ausencia_id = $1', [antonio])).rows[0];
assert.equal(comentario, 'Aprobado parcialmente: del 01/02/2027 al 06/02/2027 (se pidio del 01/02/2027 al 10/02/2027). Nota');

// Mesa Directiva recorta otra vez (desde el inicio) y se descuentan solo esos días.
await como(mesa);
const final = await revisar(antonio, 'mesa_directiva', 'aprobado', '2027-02-03', null);
assert.equal(final.etapa, 'aprobada');
assert.equal(final.inicio, '2027-02-03');
assert.equal(await saldo(), 4);

// Mismo periodo enviado = aprobación normal, sin prefijo; reintegro intacto.
const completa = await solicitar();
await db.exec("update vacaciones.solicitudes_ausencia set descuenta_saldo = false");
await como(rrhh);
assert.equal((await revisar(completa, 'rrhh', 'aprobado', '2027-02-01', '2027-02-10')).reintegro, '2027-02-11');

// Con un cambio de fechas pendiente no se recorta.
const conEdicion = await solicitar();
await db.exec(`insert into vacaciones.solicitudes_edicion (solicitud_ausencia_id, empleado_id, motivo, fecha_inicio_propuesta, fecha_fin_propuesta)
  values ('${conEdicion}', '${emp}', 'Cambio', '2027-02-01', '2027-02-05')`);
await como(rrhh);
await assert.rejects(revisar(conEdicion, 'rrhh', 'aprobado', null, '2027-02-06'), /cambio de fechas pendiente/);

await db.close();
console.log('aprobacion-parcial: OK');
