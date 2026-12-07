/**
 * Acceso a Firestore para las herramientas del chat.
 *
 * Lecturas: se cargan las colecciones (pequeñas) y se filtran en memoria. Así
 * cualquier combinación de filtros funciona sin índices compuestos, que en
 * Firestore habría que crear de antemano para cada consulta posible.
 *
 * Escrituras: nunca se aplican al momento. Se validan, se guardan como una
 * operación pendiente en _operaciones y solo se ejecutan cuando la persona
 * pulsa «Confirmar». La ejecución vuelve a validar todo dentro de una
 * transacción, porque entre la propuesta y la confirmación los datos pueden
 * haber cambiado.
 */
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
const { z } = require('zod');
const { COLLECTIONS, READABLE } = require('./catalog');

const MAX_DOCS = 1000;
const OPERATION_TTL_MS = 15 * 60 * 1000;
const OPERATIONS = '_operaciones';

/** Error que se devuelve al modelo para que corrija la llamada. */
class ToolError extends Error {}

/** Error que se devuelve al navegador con un código HTTP. */
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ───────────────────────── Lectura ─────────────────────────

function plain(value) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
  }
  return value;
}

const toDoc = (snapshot) => ({ id: snapshot.id, ...plain(snapshot.data()) });

async function loadStored(db, name) {
  const snapshot = await db.collection(name).limit(MAX_DOCS + 1).get();
  if (snapshot.size > MAX_DOCS) {
    throw new ToolError(`La colección ${name} supera ${MAX_DOCS} documentos y no se puede consultar en memoria.`);
  }
  return snapshot.docs.map(toDoc);
}

async function loadCollection(db, name) {
  if (name !== 'detalle_pedidos') return loadStored(db, name);
  const pedidos = await loadStored(db, 'pedidos');
  return pedidos.flatMap((pedido) =>
    (pedido.items || []).map((item, index) => ({
      id: `${pedido.id}-${index + 1}`,
      pedidoId: pedido.id,
      clienteId: pedido.clienteId,
      clienteNombre: pedido.clienteNombre,
      libroId: item.libroId,
      titulo: item.titulo,
      cantidad: item.cantidad,
      precioUnitario: item.precioUnitario,
      subtotal: round(item.cantidad * item.precioUnitario),
      estado: pedido.estado,
      fecha: pedido.fecha,
    })),
  );
}

const round = (value) => Math.round(value * 100) / 100;

/** Sin tildes ni mayúsculas: «garcia marquez» encuentra «García Márquez». */
const fold = (value) =>
  typeof value === 'string'
    ? value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
    : value;

function checkField(coleccion, campo) {
  if (campo === 'id' || COLLECTIONS[coleccion].campos[campo]) return;
  const known = ['id', ...Object.keys(COLLECTIONS[coleccion].campos)].join(', ');
  throw new ToolError(`El campo «${campo}» no existe en ${coleccion}. Campos válidos: ${known}.`);
}

function compare(a, b) {
  const x = fold(a);
  const y = fold(b);
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  return String(x).localeCompare(String(y), 'es');
}

const OPERATORS = {
  '==': (value, expected) => fold(value) === fold(expected),
  '!=': (value, expected) => fold(value) !== fold(expected),
  '<': (value, expected) => value != null && compare(value, expected) < 0,
  '<=': (value, expected) => value != null && compare(value, expected) <= 0,
  '>': (value, expected) => value != null && compare(value, expected) > 0,
  '>=': (value, expected) => value != null && compare(value, expected) >= 0,
  contiene: (value, expected) => typeof value === 'string' && fold(value).includes(fold(String(expected))),
  en: (value, expected) => Array.isArray(expected) && expected.some((option) => fold(option) === fold(value)),
};

const filterSchema = z.object({
  campo: z.string(),
  operador: z.enum(Object.keys(OPERATORS)),
  valor: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
});

function applyFilters(coleccion, docs, filtros = []) {
  for (const filtro of filtros) checkField(coleccion, filtro.campo);
  return docs.filter((doc) => filtros.every(({ campo, operador, valor }) => OPERATORS[operador](doc[campo], valor)));
}

const queryInput = z.object({
  coleccion: z.enum(READABLE),
  filtros: z.array(filterSchema).max(10).optional(),
  ordenar_por: z.string().optional(),
  descendente: z.boolean().optional(),
  limite: z.number().int().min(1).max(50).optional(),
  campos: z.array(z.string()).max(15).optional(),
});

async function query(db, input) {
  const { coleccion, filtros, ordenar_por: orderBy, descendente, limite = 20, campos } = input;
  let docs = applyFilters(coleccion, await loadCollection(db, coleccion), filtros);
  if (orderBy) {
    checkField(coleccion, orderBy);
    docs = docs.sort((a, b) => {
      if (a[orderBy] == null) return 1;
      if (b[orderBy] == null) return -1;
      return descendente ? compare(b[orderBy], a[orderBy]) : compare(a[orderBy], b[orderBy]);
    });
  }
  const shown = docs.slice(0, limite);
  if (campos?.length) {
    campos.forEach((campo) => checkField(coleccion, campo));
    return {
      coleccion,
      coincidencias: docs.length,
      documentos: shown.map((doc) => Object.fromEntries(['id', ...campos].map((campo) => [campo, doc[campo]]))),
    };
  }
  return { coleccion, coincidencias: docs.length, documentos: shown };
}

const aggregateInput = z.object({
  coleccion: z.enum(READABLE),
  operacion: z.enum(['contar', 'sumar', 'promedio', 'minimo', 'maximo']),
  campo: z.string().optional(),
  filtros: z.array(filterSchema).max(10).optional(),
  agrupar_por: z.string().optional(),
  limite: z.number().int().min(1).max(50).optional(),
});

function reduce(operacion, docs, campo) {
  if (operacion === 'contar') return docs.length;
  const values = docs.map((doc) => doc[campo]).filter((value) => typeof value === 'number');
  if (values.length === 0) return null;
  if (operacion === 'sumar') return round(values.reduce((sum, value) => sum + value, 0));
  if (operacion === 'promedio') return round(values.reduce((sum, value) => sum + value, 0) / values.length);
  if (operacion === 'minimo') return Math.min(...values);
  return Math.max(...values);
}

async function aggregate(db, input) {
  const { coleccion, operacion, campo, filtros, agrupar_por: groupBy, limite = 20 } = input;
  if (operacion !== 'contar') {
    if (!campo) throw new ToolError(`La operación ${operacion} necesita un campo numérico.`);
    checkField(coleccion, campo);
  }
  const docs = applyFilters(coleccion, await loadCollection(db, coleccion), filtros);
  if (!groupBy) return { coleccion, operacion, campo, documentos: docs.length, resultado: reduce(operacion, docs, campo) };

  checkField(coleccion, groupBy);
  const groups = new Map();
  for (const doc of docs) {
    const key = doc[groupBy] ?? '(vacío)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  const resultados = [...groups]
    .map(([grupo, members]) => ({ grupo, valor: reduce(operacion, members, campo), documentos: members.length }))
    .sort((a, b) => (b.valor ?? -Infinity) - (a.valor ?? -Infinity));
  return { coleccion, operacion, campo, agrupado_por: groupBy, grupos: resultados.length, resultados: resultados.slice(0, limite) };
}

const getInput = z.object({ coleccion: z.enum(READABLE), id: z.string().min(1).max(200) });

async function getDocument(db, { coleccion, id }) {
  if (coleccion === 'detalle_pedidos') {
    const row = (await loadCollection(db, coleccion)).find((doc) => doc.id === id);
    if (!row) throw new ToolError(`No existe ${coleccion}/${id}.`);
    return row;
  }
  const snapshot = await db.collection(coleccion).doc(id).get();
  if (!snapshot.exists) throw new ToolError(`No existe ${coleccion}/${id}.`);
  return toDoc(snapshot);
}

// ───────────────────────── Propuestas de escritura ─────────────────────────

const zodMessage = (error) =>
  error.issues.map((issue) => `${issue.path.join('.') || 'datos'}: ${issue.message}`).join('; ');

function parseWith(schema, data) {
  const result = schema.strict().safeParse(data);
  if (!result.success) throw new ToolError(`Datos no válidos. ${zodMessage(result.error)}`);
  return result.data;
}

const createInput = z.object({ coleccion: z.string(), datos: z.record(z.string(), z.unknown()) });
const updateInput = z.object({ coleccion: z.string(), id: z.string().min(1), cambios: z.record(z.string(), z.unknown()) });
const deleteInput = z.object({ coleccion: z.string(), id: z.string().min(1) });
const orderInput = z.object({
  clienteId: z.string().min(1),
  items: z
    .array(z.object({ libroId: z.string().min(1), cantidad: z.number().int().min(1).max(50) }))
    .min(1)
    .max(10),
});

function definition(coleccion, action) {
  const def = COLLECTIONS[coleccion];
  if (!def || def.virtual || !def[action]) {
    const verbs = { crear: 'crear documentos', actualizar: 'modificar documentos', eliminar: 'eliminar documentos' };
    throw new ToolError(`No se permite ${verbs[action]} en «${coleccion}».`);
  }
  return def;
}

async function existing(db, coleccion, id) {
  const snapshot = await db.collection(coleccion).doc(id).get();
  if (!snapshot.exists) throw new ToolError(`No existe ${coleccion}/${id}.`);
  return snapshot;
}

const label = (coleccion, doc) => {
  if (coleccion === 'libros') return `«${doc.titulo}»`;
  if (coleccion === 'clientes') return doc.nombre;
  return `pedido ${doc.id ?? ''}`.trim();
};

const soles = (value) => `S/ ${value.toFixed(2)}`;

/** Cada función valida y devuelve lo que se guardará: payload, resumen y detalle visibles. */
const PLANNERS = {
  async crear(db, input) {
    const { coleccion, datos } = createInput.parse(input);
    const data = parseWith(definition(coleccion, 'crear').crear, datos);
    if (coleccion === 'clientes') await assertEmailFree(db, data.email);
    return {
      coleccion,
      payload: { datos: data },
      resumen: `Crear en ${coleccion}: ${label(coleccion, data)}`,
      detalle: Object.entries(data).map(([campo, valor]) => ({ campo, antes: null, despues: valor })),
    };
  },

  async actualizar(db, input) {
    const { coleccion, id, cambios } = updateInput.parse(input);
    const data = parseWith(definition(coleccion, 'actualizar').actualizar, cambios);
    if (Object.keys(data).length === 0) throw new ToolError('No hay cambios que aplicar.');
    const current = toDoc(await existing(db, coleccion, id));
    if (coleccion === 'clientes' && data.email && data.email !== current.email) await assertEmailFree(db, data.email);
    const detalle = Object.entries(data)
      .filter(([campo, valor]) => current[campo] !== valor)
      .map(([campo, valor]) => ({ campo, antes: current[campo] ?? null, despues: valor }));
    if (detalle.length === 0) throw new ToolError('Los valores pedidos ya son los actuales: no hay nada que cambiar.');
    return {
      coleccion,
      docId: id,
      payload: { cambios: data },
      resumen: `Modificar ${label(coleccion, current)} en ${coleccion}`,
      detalle,
    };
  },

  async eliminar(db, input) {
    const { coleccion, id } = deleteInput.parse(input);
    definition(coleccion, 'eliminar');
    const current = toDoc(await existing(db, coleccion, id));
    if (coleccion === 'clientes') await assertNoOrders(db, id);
    return {
      coleccion,
      docId: id,
      payload: {},
      resumen: `Eliminar ${label(coleccion, current)} de ${coleccion}`,
      detalle: Object.entries(current)
        .filter(([campo]) => campo !== 'id' && campo !== 'actualizadoEn')
        .map(([campo, valor]) => ({ campo, antes: valor, despues: null })),
    };
  },

  async registrar_pedido(db, input) {
    const { clienteId, items } = orderInput.parse(input);
    if (new Set(items.map((item) => item.libroId)).size !== items.length) {
      throw new ToolError('Cada libro debe aparecer una sola vez; suma las cantidades.');
    }
    const cliente = toDoc(await existing(db, 'clientes', clienteId));
    const lines = [];
    for (const item of items) {
      const libro = toDoc(await existing(db, 'libros', item.libroId));
      if (libro.stock < item.cantidad) {
        throw new ToolError(`Stock insuficiente de «${libro.titulo}»: hay ${libro.stock} y se piden ${item.cantidad}.`);
      }
      lines.push({ ...item, titulo: libro.titulo, precioUnitario: libro.precio, stockActual: libro.stock });
    }
    const total = round(lines.reduce((sum, line) => sum + line.cantidad * line.precioUnitario, 0));
    return {
      coleccion: 'pedidos',
      payload: { clienteId, items },
      resumen: `Registrar un pedido de ${cliente.nombre} por ${soles(total)}`,
      detalle: [
        ...lines.map((line) => ({
          campo: `${line.cantidad} × «${line.titulo}» a ${soles(line.precioUnitario)}`,
          antes: `stock ${line.stockActual}`,
          despues: `stock ${line.stockActual - line.cantidad}`,
        })),
        { campo: 'total', antes: null, despues: soles(total) },
      ],
    };
  },
};

async function assertEmailFree(db, email) {
  const taken = await db.collection('clientes').where('email', '==', email).limit(1).get();
  if (!taken.empty) throw new ToolError(`Ya existe un cliente con el email ${email}.`);
}

async function assertNoOrders(db, clienteId) {
  const orders = await db.collection('pedidos').where('clienteId', '==', clienteId).limit(1).get();
  if (!orders.empty) throw new ToolError('Ese cliente tiene pedidos: no se puede eliminar sin perder el historial.');
}

/** Valida una escritura y la deja pendiente. No modifica ningún dato del negocio. */
async function propose(db, { conversationId, tipo, input, now = Date.now() }) {
  const planner = PLANNERS[tipo];
  if (!planner) throw new ToolError(`Operación desconocida: ${tipo}.`);
  const plan = await planner(db, input);
  const ref = db.collection(OPERATIONS).doc();
  const operation = {
    conversationId,
    tipo,
    coleccion: plan.coleccion,
    docId: plan.docId ?? null,
    payload: plan.payload,
    resumen: plan.resumen,
    detalle: plan.detalle,
    estado: 'pendiente',
    creadaEn: Timestamp.fromMillis(now),
    expiraEn: Timestamp.fromMillis(now + OPERATION_TTL_MS),
  };
  await ref.set(operation);
  return { id: ref.id, tipo, coleccion: plan.coleccion, resumen: plan.resumen, detalle: plan.detalle };
}

// ───────────────────────── Ejecución confirmada ─────────────────────────

/** Ejecuta en la transacción `tx`. Todas las lecturas van antes de las escrituras. */
const EXECUTORS = {
  async crear(tx, db, op) {
    const { coleccion, payload } = op;
    const data = parseWith(definition(coleccion, 'crear').crear, payload.datos);
    if (coleccion === 'clientes') {
      const taken = await tx.get(db.collection('clientes').where('email', '==', data.email).limit(1));
      if (!taken.empty) throw new ApiError(409, `Ya existe un cliente con el email ${data.email}.`);
    }
    const ref = db.collection(coleccion).doc();
    tx.set(ref, { ...data, actualizadoEn: FieldValue.serverTimestamp() });
    return ref.id;
  },

  async actualizar(tx, db, op) {
    const { coleccion, docId, payload } = op;
    const data = parseWith(definition(coleccion, 'actualizar').actualizar, payload.cambios);
    const ref = db.collection(coleccion).doc(docId);
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) throw new ApiError(409, 'El documento ya no existe.');
    if (coleccion === 'clientes' && data.email && data.email !== snapshot.get('email')) {
      const taken = await tx.get(db.collection('clientes').where('email', '==', data.email).limit(1));
      if (!taken.empty) throw new ApiError(409, `Ya existe un cliente con el email ${data.email}.`);
    }
    tx.update(ref, { ...data, actualizadoEn: FieldValue.serverTimestamp() });
    return docId;
  },

  async eliminar(tx, db, op) {
    const { coleccion, docId } = op;
    const ref = db.collection(coleccion).doc(docId);
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) throw new ApiError(409, 'El documento ya no existe.');
    if (coleccion === 'clientes') {
      const orders = await tx.get(db.collection('pedidos').where('clienteId', '==', docId).limit(1));
      if (!orders.empty) throw new ApiError(409, 'Ese cliente ya tiene pedidos.');
    }
    tx.delete(ref);
    return docId;
  },

  async registrar_pedido(tx, db, op) {
    const { clienteId, items } = op.payload;
    const clienteSnap = await tx.get(db.collection('clientes').doc(clienteId));
    if (!clienteSnap.exists) throw new ApiError(409, 'El cliente ya no existe.');
    const refs = items.map((item) => db.collection('libros').doc(item.libroId));
    const libros = await tx.getAll(...refs);

    const lines = items.map((item, index) => {
      const libro = libros[index];
      if (!libro.exists) throw new ApiError(409, 'Uno de los libros ya no existe.');
      if (libro.get('stock') < item.cantidad) {
        throw new ApiError(409, `Ya no hay stock suficiente de «${libro.get('titulo')}» (quedan ${libro.get('stock')}).`);
      }
      return { libroId: item.libroId, titulo: libro.get('titulo'), cantidad: item.cantidad, precioUnitario: libro.get('precio') };
    });

    lines.forEach((line, index) => {
      tx.update(refs[index], {
        stock: FieldValue.increment(-line.cantidad),
        actualizadoEn: FieldValue.serverTimestamp(),
      });
    });
    const ref = db.collection('pedidos').doc();
    tx.set(ref, {
      clienteId,
      clienteNombre: clienteSnap.get('nombre'),
      items: lines,
      total: round(lines.reduce((sum, line) => sum + line.cantidad * line.precioUnitario, 0)),
      estado: 'pendiente',
      fecha: FieldValue.serverTimestamp(),
      actualizadoEn: FieldValue.serverTimestamp(),
    });
    return ref.id;
  },
};

async function loadOperation(tx, db, id, conversationId, now) {
  const ref = db.collection(OPERATIONS).doc(id);
  const snapshot = await tx.get(ref);
  // Una operación de otra conversación se trata como inexistente.
  if (!snapshot.exists || snapshot.get('conversationId') !== conversationId) {
    throw new ApiError(404, 'Operación no encontrada.');
  }
  const op = snapshot.data();
  if (op.estado !== 'pendiente') throw new ApiError(409, `La operación ya está ${op.estado}.`);
  if (op.expiraEn.toMillis() < now) throw new ApiError(409, 'La operación caducó: pide el cambio de nuevo.');
  return { ref, op };
}

async function confirm(db, { id, conversationId, now = Date.now() }) {
  try {
    return await db.runTransaction(async (tx) => {
      const { ref, op } = await loadOperation(tx, db, id, conversationId, now);
      let docId;
      try {
        docId = await EXECUTORS[op.tipo](tx, db, op);
      } catch (error) {
        if (error instanceof ToolError) throw new ApiError(409, error.message);
        throw error;
      }
      tx.update(ref, { estado: 'aplicada', docId, resueltaEn: FieldValue.serverTimestamp() });
      return { id, estado: 'aplicada', tipo: op.tipo, coleccion: op.coleccion, docId, resumen: op.resumen };
    });
  } catch (error) {
    // Si falló al aplicar (por ejemplo, ya no hay stock), queda registrada como fallida.
    if (error instanceof ApiError && error.status === 409 && !/ya está|caducó/.test(error.message)) {
      await db.collection(OPERATIONS).doc(id).update({ estado: 'fallida', motivo: error.message, resueltaEn: FieldValue.serverTimestamp() });
    }
    throw error;
  }
}

async function cancel(db, { id, conversationId, now = Date.now() }) {
  return db.runTransaction(async (tx) => {
    const { ref, op } = await loadOperation(tx, db, id, conversationId, now);
    tx.update(ref, { estado: 'cancelada', resueltaEn: FieldValue.serverTimestamp() });
    return { id, estado: 'cancelada', tipo: op.tipo, coleccion: op.coleccion, resumen: op.resumen };
  });
}

/** Para el panel lateral: la colección tal cual, solo lectura. */
async function snapshotCollection(db, coleccion) {
  if (!READABLE.includes(coleccion) || COLLECTIONS[coleccion].virtual) throw new ApiError(404, 'Colección no encontrada.');
  return loadStored(db, coleccion);
}

module.exports = {
  ToolError,
  ApiError,
  inputs: { query: queryInput, aggregate: aggregateInput, get: getInput },
  query,
  aggregate,
  getDocument,
  propose,
  confirm,
  cancel,
  snapshotCollection,
  OPERATIONS,
};
