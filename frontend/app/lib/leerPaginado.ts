type Pagina<T, E> = { data: T[] | null; error: E | null };

// PostgREST (Supabase) corta cada respuesta en su límite de filas (1000 por
// omisión) sin avisar. Se piden páginas avanzando por las filas recibidas —no
// por el tamaño pedido— hasta una página vacía, así no se pierde nada aunque el
// servidor tenga un límite menor. La consulta debe llevar un orden estable.
export async function leerPaginado<T, E>(
  pedir: (desde: number, hasta: number) => PromiseLike<Pagina<T, E>>,
  tamano = 1000,
): Promise<Pagina<T, E>> {
  const filas: T[] = [];
  for (;;) {
    const { data, error } = await pedir(filas.length, filas.length + tamano - 1);
    if (error) return { data: null, error };
    if (!data?.length) return { data: filas, error: null };
    filas.push(...data);
  }
}
