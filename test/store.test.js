const test = require('node:test');
const assert = require('node:assert/strict');
const { testDb } = require('./helpers');
const { seed } = require('../src/seed');
const store = require('../src/store');
const { runTool } = require('../src/tools');

const db = testDb();
const ctx = { db, conversationId: 'conv-a' };
const run = async (name, input) => {
  const result = await runTool(ctx, name, input);
  return { ...result, data: result.isError ? null : JSON.parse(result.content) };
};
const stockOf = async (id) => (await db.collection('libros').doc(id).get()).get('stock');

test.beforeEach(() => seed(db));

test('consultar filtra, ordena y cuenta en memoria', async () => {
  const { data } = await run('consultar', {
    coleccion: 'libros',
    filtros: [{ campo: 'stock', operador: '<', valor: 5 }],
    ordenar_por: 'stock',
    campos: ['titulo', 'stock'],
  });
  assert.equal(data.coincidencias, 5);
  assert.deepEqual(data.documentos.map((doc) => doc.stock), [0, 1, 2, 3, 4]);
  assert.deepEqual(Object.keys(data.documentos[0]), ['id', 'titulo', 'stock']);
});

test('el texto se compara sin tildes ni mayúsculas', async () => {
  const { data } = await run('consultar', {
    coleccion: 'libros',
    filtros: [{ campo: 'autor', operador: 'contiene', valor: 'GARCIA marquez' }],
  });
  assert.equal(data.coincidencias, 2);

  const ciudades = await run('consultar', {
    coleccion: 'clientes',
    filtros: [{ campo: 'ciudad', operador: 'en', valor: ['tacna', 'PUNO'] }],
  });
  assert.equal(ciudades.data.coincidencias, 3);
});

test('un campo inexistente devuelve un error que enseña los válidos', async () => {
  const result = await run('consultar', { coleccion: 'libros', filtros: [{ campo: 'editorial', operador: '==', valor: 'x' }] });
  assert.equal(result.isError, true);
  assert.match(result.content, /editorial.*no existe.*titulo/);
});

test('una colección fuera del catálogo no se puede leer', async () => {
  const result = await run('consultar', { coleccion: '_operaciones' });
  assert.equal(result.isError, true);
});

test('calcular suma con filtros y agrupa sobre la vista de detalle', async () => {
  const pedidos = (await db.collection('pedidos').get()).docs.map((doc) => doc.data());
  const expected = Math.round(pedidos.filter((p) => p.estado !== 'cancelado').reduce((sum, p) => sum + p.total, 0) * 100) / 100;

  const total = await run('calcular', {
    coleccion: 'pedidos',
    operacion: 'sumar',
    campo: 'total',
    filtros: [{ campo: 'estado', operador: '!=', valor: 'cancelado' }],
  });
  assert.equal(total.data.resultado, expected);
  assert.equal(total.data.documentos, 9);

  const ranking = await run('calcular', {
    coleccion: 'detalle_pedidos',
    operacion: 'sumar',
    campo: 'cantidad',
    agrupar_por: 'titulo',
    limite: 3,
  });
  assert.equal(ranking.data.resultados[0].grupo, 'Cien años de soledad');
  assert.equal(ranking.data.resultados[0].valor, 4);
  assert.equal(ranking.data.resultados.length, 3);
});

test('las fechas se filtran como texto ISO', async () => {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { data } = await run('consultar', { coleccion: 'pedidos', filtros: [{ campo: 'fecha', operador: '>=', valor: since }] });
  assert.equal(data.coincidencias, 4);
});

test('proponer un cambio no toca el dato hasta confirmar', async () => {
  const proposal = await run('proponer_cambio', { coleccion: 'libros', id: 'libro-04', cambios: { precio: 59.9 } });
  assert.equal(proposal.isError, false);
  assert.deepEqual(proposal.operation.detalle, [{ campo: 'precio', antes: 62.5, despues: 59.9 }]);
  assert.equal((await db.collection('libros').doc('libro-04').get()).get('precio'), 62.5);

  const applied = await store.confirm(db, { id: proposal.operation.id, conversationId: 'conv-a' });
  assert.equal(applied.estado, 'aplicada');
  assert.equal((await db.collection('libros').doc('libro-04').get()).get('precio'), 59.9);

  await assert.rejects(store.confirm(db, { id: proposal.operation.id, conversationId: 'conv-a' }), { status: 409, message: /ya está aplicada/ });
});

test('cancelar deja el dato igual', async () => {
  const proposal = await run('proponer_eliminacion', { coleccion: 'libros', id: 'libro-14' });
  const result = await store.cancel(db, { id: proposal.operation.id, conversationId: 'conv-a' });
  assert.equal(result.estado, 'cancelada');
  assert.equal((await db.collection('libros').doc('libro-14').get()).exists, true);
});

test('solo la conversación que propuso puede confirmar', async () => {
  const proposal = await run('proponer_eliminacion', { coleccion: 'libros', id: 'libro-14' });
  await assert.rejects(store.confirm(db, { id: proposal.operation.id, conversationId: 'conv-b' }), { status: 404 });
  assert.equal((await db.collection('libros').doc('libro-14').get()).exists, true);
});

test('una propuesta caduca a los 15 minutos', async () => {
  const proposal = await run('proponer_eliminacion', { coleccion: 'libros', id: 'libro-14' });
  const later = Date.now() + 16 * 60 * 1000;
  await assert.rejects(store.confirm(db, { id: proposal.operation.id, conversationId: 'conv-a', now: later }), { message: /caducó/ });
});

test('un pedido descuenta stock y calcula el total en una transacción', async () => {
  const proposal = await run('proponer_pedido', {
    clienteId: 'cliente-01',
    items: [{ libroId: 'libro-05', cantidad: 2 }, { libroId: 'libro-07', cantidad: 1 }],
  });
  assert.equal(proposal.isError, false);
  assert.match(proposal.operation.resumen, /Lucía Mamani por S\/ 134\.80/);

  const applied = await store.confirm(db, { id: proposal.operation.id, conversationId: 'conv-a' });
  const pedido = (await db.collection('pedidos').doc(applied.docId).get()).data();
  assert.equal(pedido.total, 134.8);
  assert.equal(pedido.estado, 'pendiente');
  assert.equal(pedido.clienteNombre, 'Lucía Mamani');
  assert.equal(await stockOf('libro-05'), 8);
  assert.equal(await stockOf('libro-07'), 5);
});

test('no se propone un pedido sin stock suficiente', async () => {
  const result = await run('proponer_pedido', { clienteId: 'cliente-01', items: [{ libroId: 'libro-13', cantidad: 2 }] });
  assert.equal(result.isError, true);
  assert.match(result.content, /Stock insuficiente.*hay 1/);
});

test('si el stock se agota entre propuesta y confirmación, la segunda falla', async () => {
  const first = await run('proponer_pedido', { clienteId: 'cliente-01', items: [{ libroId: 'libro-03', cantidad: 2 }] });
  const second = await run('proponer_pedido', { clienteId: 'cliente-02', items: [{ libroId: 'libro-03', cantidad: 2 }] });
  await store.confirm(db, { id: first.operation.id, conversationId: 'conv-a' });
  await assert.rejects(store.confirm(db, { id: second.operation.id, conversationId: 'conv-a' }), { status: 409, message: /quedan 1/ });

  assert.equal(await stockOf('libro-03'), 1);
  const op = await db.collection(store.OPERATIONS).doc(second.operation.id).get();
  assert.equal(op.get('estado'), 'fallida');
});

test('las validaciones del catálogo rechazan datos incorrectos', async () => {
  const cases = [
    ['proponer_cambio', { coleccion: 'libros', id: 'libro-01', cambios: { precio: -5 } }, /precio/],
    ['proponer_cambio', { coleccion: 'libros', id: 'libro-01', cambios: { precio: 10.123 } }, /dos decimales/],
    ['proponer_cambio', { coleccion: 'libros', id: 'libro-01', cambios: { editorial: 'X' } }, /editorial/],
    ['proponer_cambio', { coleccion: 'libros', id: 'libro-01', cambios: { stock: 12 } }, /ya son los actuales/],
    ['proponer_cambio', { coleccion: 'pedidos', id: 'pedido-01', cambios: { total: 1 } }, /total/],
    ['proponer_cambio', { coleccion: 'libros', id: 'no-existe', cambios: { stock: 1 } }, /No existe/],
    ['proponer_creacion', { coleccion: 'libros', datos: { titulo: 'X', autor: 'Y', genero: 'terror', anio: 2000, precio: 1, stock: 1 } }, /genero/],
    ['proponer_creacion', { coleccion: 'pedidos', datos: {} }, /No se permite crear/],
    ['proponer_creacion', { coleccion: 'detalle_pedidos', datos: {} }, /No se permite crear/],
    ['proponer_creacion', { coleccion: 'clientes', datos: { nombre: 'Ana', email: 'LUCIA.MAMANI@example.com', ciudad: 'Lima' } }, /Ya existe un cliente/],
    ['proponer_eliminacion', { coleccion: 'pedidos', id: 'pedido-01' }, /No se permite eliminar/],
    ['proponer_pedido', { clienteId: 'cliente-01', items: [{ libroId: 'libro-01', cantidad: 1 }, { libroId: 'libro-01', cantidad: 1 }] }, /una sola vez/],
  ];
  for (const [name, input, message] of cases) {
    const result = await run(name, input);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(input)} debía fallar`);
    assert.match(result.content, message);
  }
  const pending = await db.collection(store.OPERATIONS).get();
  assert.equal(pending.size, 0, 'una propuesta inválida no deja operación');
});

test('no se elimina un cliente con pedidos, pero sí uno sin ellos', async () => {
  const blocked = await run('proponer_eliminacion', { coleccion: 'clientes', id: 'cliente-01' });
  assert.match(blocked.content, /tiene pedidos/);

  const created = await run('proponer_creacion', {
    coleccion: 'clientes',
    datos: { nombre: 'Ana Ticona', email: 'Ana.Ticona@example.com', ciudad: 'Tacna' },
  });
  const { docId } = await store.confirm(db, { id: created.operation.id, conversationId: 'conv-a' });
  assert.equal((await db.collection('clientes').doc(docId).get()).get('email'), 'ana.ticona@example.com');

  const removal = await run('proponer_eliminacion', { coleccion: 'clientes', id: docId });
  await store.confirm(db, { id: removal.operation.id, conversationId: 'conv-a' });
  assert.equal((await db.collection('clientes').doc(docId).get()).exists, false);
});
