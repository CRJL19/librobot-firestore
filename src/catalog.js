/**
 * Catálogo de la base de datos: qué colecciones existen, qué campos tienen y
 * qué se permite modificar desde el chat.
 *
 * Es la única fuente de verdad. De aquí salen las validaciones de escritura,
 * la descripción del esquema que recibe el modelo y la lista de colecciones que
 * aceptan las herramientas. Una colección que no esté aquí no existe para el chat.
 */
const { z } = require('zod');

const text = (max) => z.string().trim().min(1).max(max);
// multipleOf(0.01) falla con decimales binarios como 59.9, así que se compara en céntimos.
const money = z
  .number()
  .finite()
  .min(0)
  .max(100000)
  .refine((value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6, 'Usa como máximo dos decimales.');

const libro = z.object({
  titulo: text(120),
  autor: text(80),
  genero: z.enum(['novela', 'cuento', 'poesía', 'ensayo', 'infantil', 'ciencia', 'historia']),
  anio: z.number().int().min(1400).max(2100),
  precio: money,
  stock: z.number().int().min(0).max(10000),
});

const cliente = z.object({
  nombre: text(80),
  email: z.string().trim().toLowerCase().email().max(120),
  ciudad: text(60),
});

const ESTADOS_PEDIDO = ['pendiente', 'enviado', 'entregado', 'cancelado'];

const COLLECTIONS = {
  libros: {
    descripcion: 'Catálogo de la librería.',
    campos: {
      titulo: 'texto',
      autor: 'texto',
      genero: `uno de: ${libro.shape.genero.options.join(', ')}`,
      anio: 'entero, año de publicación',
      precio: 'número en soles (S/)',
      stock: 'entero, ejemplares disponibles',
      actualizadoEn: 'fecha',
    },
    crear: libro,
    actualizar: libro.partial(),
    eliminar: true,
  },
  clientes: {
    descripcion: 'Clientes registrados.',
    campos: {
      nombre: 'texto',
      email: 'texto',
      ciudad: 'texto',
      actualizadoEn: 'fecha',
    },
    crear: cliente,
    actualizar: cliente.partial(),
    eliminar: true,
  },
  pedidos: {
    descripcion: 'Pedidos. Se crean con registrar_pedido, que descuenta el stock; aquí solo se cambia el estado.',
    campos: {
      clienteId: 'id de clientes',
      clienteNombre: 'texto, copiado del cliente al registrar el pedido',
      items: 'lista de { libroId, titulo, cantidad, precioUnitario }',
      total: 'número en soles (S/)',
      estado: `uno de: ${ESTADOS_PEDIDO.join(', ')}`,
      fecha: 'fecha del pedido',
      actualizadoEn: 'fecha',
    },
    crear: null,
    actualizar: z.object({ estado: z.enum(ESTADOS_PEDIDO) }),
    eliminar: false,
  },
  detalle_pedidos: {
    descripcion:
      'Vista de solo lectura: una fila por cada libro de cada pedido. Útil para ventas por libro, autor o cliente.',
    campos: {
      pedidoId: 'id de pedidos',
      clienteId: 'id de clientes',
      clienteNombre: 'texto',
      libroId: 'id de libros',
      titulo: 'texto',
      cantidad: 'entero',
      precioUnitario: 'número en soles (S/)',
      subtotal: 'número en soles (S/)',
      estado: 'estado del pedido',
      fecha: 'fecha del pedido',
    },
    virtual: true,
    crear: null,
    actualizar: null,
    eliminar: false,
  },
};

const READABLE = Object.keys(COLLECTIONS);
const STORED = READABLE.filter((name) => !COLLECTIONS[name].virtual);
const WRITABLE = STORED.filter((name) => COLLECTIONS[name].crear || COLLECTIONS[name].actualizar);

/** Descripción del esquema para el prompt de sistema. Siempre igual, para que la caché funcione. */
function describeSchema() {
  return READABLE.map((name) => {
    const { descripcion, campos } = COLLECTIONS[name];
    const lines = Object.entries(campos).map(([field, type]) => `  - ${field}: ${type}`);
    return [`${name}: ${descripcion}`, '  - id: identificador del documento', ...lines].join('\n');
  }).join('\n');
}

module.exports = { COLLECTIONS, READABLE, STORED, WRITABLE, ESTADOS_PEDIDO, describeSchema, schemas: { libro, cliente } };
