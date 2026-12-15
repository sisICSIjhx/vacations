import assert from "node:assert/strict";
import test from "node:test";
import { leerPaginado } from "../app/lib/leerPaginado.ts";

// Simula PostgREST: devuelve el rango pedido, pero nunca más de `limite` filas.
const servidor = (total, limite) => {
  const filas = Array.from({ length: total }, (_, i) => ({ i, estado: i < total - 300 ? "pendiente" : "aprobada" }));
  const pedidos = [];
  const pedir = async (desde, hasta) => {
    pedidos.push([desde, hasta]);
    return { data: filas.slice(desde, Math.min(hasta + 1, desde + limite)), error: null };
  };
  return { pedir, pedidos };
};

test("lee todas las filas aunque superen el límite de 1000 por respuesta", async () => {
  const { pedir } = servidor(2500, 1000);
  const { data, error } = await leerPaginado(pedir);
  assert.equal(error, null);
  assert.equal(data.length, 2500);
  assert.equal(data.filter((fila) => fila.estado === "aprobada").length, 300, "no se pierden las del final");
  assert.deepEqual(data.map((fila) => fila.i), [...Array(2500).keys()]);
});

test("no salta filas si el servidor tiene un límite menor que la página", async () => {
  const { pedir, pedidos } = servidor(1200, 500);
  const { data } = await leerPaginado(pedir);
  assert.deepEqual(data.map((fila) => fila.i), [...Array(1200).keys()]);
  assert.deepEqual(pedidos.map(([desde]) => desde), [0, 500, 1000, 1200]);
});

test("sin filas devuelve lista vacía y un error corta la lectura", async () => {
  assert.deepEqual(await leerPaginado(async () => ({ data: [], error: null })), { data: [], error: null });
  const fallo = { message: "sin permiso" };
  assert.deepEqual(await leerPaginado(async () => ({ data: null, error: fallo })), { data: null, error: fallo });
});
