import assert from "node:assert/strict";
import test from "node:test";
import { destinoEdicion, hoyEnMexico } from "../app/lib/edicionDirecta.ts";

const hoy = "2026-11-24";
const pendiente = { estado: "pendiente", etapaAprobacion: "rrhh", fechaInicio: "2026-12-22" };

test("pendiente en RRHH: posponer o mantener el inicio se aplica de inmediato", () => {
  assert.deepEqual(destinoEdicion(pendiente, "2026-12-23", hoy), { directa: true });
  assert.deepEqual(destinoEdicion(pendiente, "2026-12-22", hoy), { directa: true });
});

test("adelantar el inicio es directo solo si quedan 15 días o más desde hoy", () => {
  assert.deepEqual(destinoEdicion(pendiente, "2026-12-09", hoy), { directa: true });
  const cercano = destinoEdicion(pendiente, "2026-12-08", hoy);
  assert.equal(cercano.directa, false);
  assert.match(cercano.razon, /menos de 15 días/);
});

test("urgente o extemporánea no exigen anticipación", () => {
  assert.deepEqual(destinoEdicion({ ...pendiente, comentarios: "[URGENTE] Asunto familiar" }, "2026-11-26", hoy), { directa: true });
  assert.deepEqual(destinoEdicion({ ...pendiente, registroExtemporaneo: true }, "2026-11-26", hoy), { directa: true });
});

test("lo ya revisado, aprobado o planeado lo revisa el administrador", () => {
  assert.match(destinoEdicion({ ...pendiente, etapaAprobacion: "jefe_inmediato" }, "2026-12-23", hoy).razon, /aprobada por RRHH/);
  assert.match(destinoEdicion({ ...pendiente, etapaAprobacion: "mesa_directiva" }, "2026-12-23", hoy).razon, /aprobada por RRHH/);
  assert.match(destinoEdicion({ ...pendiente, estado: "aprobada", etapaAprobacion: "aprobada" }, "2026-12-23", hoy).razon, /ya está aprobada/);
  assert.match(destinoEdicion({ ...pendiente, estado: "planeada" }, "2026-12-23", hoy).razon, /planeada/);
});

test("el día de hoy se toma en Ciudad de México", () => {
  assert.equal(hoyEnMexico(new Date("2026-11-25T05:59:59Z")), "2026-11-24");
  assert.equal(hoyEnMexico(new Date("2026-11-25T06:00:00Z")), "2026-11-25");
});
