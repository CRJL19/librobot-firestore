/**
 * Datos de ejemplo. Borra libros, clientes, pedidos y operaciones y los vuelve
 * a crear, con fechas relativas a hoy para que «este mes» siempre tenga datos.
 *
 *   node src/seed.js          contra el emulador o la base de FIREBASE_SERVICE_ACCOUNT
 */
const { Timestamp, FieldValue } = require('firebase-admin/firestore');
const { OPERATIONS } = require('./store');

const LIBROS = [
  ['libro-01', 'Cien años de soledad', 'Gabriel García Márquez', 'novela', 1967, 69.9, 12],
  ['libro-02', 'La ciudad y los perros', 'Mario Vargas Llosa', 'novela', 1963, 54.9, 8],
  ['libro-03', 'Los ríos profundos', 'José María Arguedas', 'novela', 1958, 45.0, 3],
  ['libro-04', 'Rayuela', 'Julio Cortázar', 'novela', 1963, 62.5, 5],
  ['libro-05', 'Ficciones', 'Jorge Luis Borges', 'cuento', 1944, 49.9, 10],
  ['libro-06', 'Pedro Páramo', 'Juan Rulfo', 'novela', 1955, 39.9, 2],
  ['libro-07', 'Los heraldos negros', 'César Vallejo', 'poesía', 1919, 35.0, 6],
  ['libro-08', 'Veinte poemas de amor y una canción desesperada', 'Pablo Neruda', 'poesía', 1924, 32.5, 15],
  ['libro-09', 'El laberinto de la soledad', 'Octavio Paz', 'ensayo', 1950, 58.0, 4],
  ['libro-10', 'Crónica de una muerte anunciada', 'Gabriel García Márquez', 'novela', 1981, 42.9, 9],
  ['libro-11', 'Paco Yunque', 'César Vallejo', 'infantil', 1951, 19.9, 20],
  ['libro-12', 'Breve historia del tiempo', 'Stephen Hawking', 'ciencia', 1988, 64.9, 7],
  ['libro-13', 'Tradiciones peruanas', 'Ricardo Palma', 'historia', 1872, 47.5, 1],
  ['libro-14', 'El túnel', 'Ernesto Sabato', 'novela', 1948, 36.9, 0],
];

const CLIENTES = [
  ['cliente-01', 'Lucía Mamani', 'lucia.mamani@example.com', 'Tacna'],
  ['cliente-02', 'Diego Quispe', 'diego.quispe@example.com', 'Arequipa'],
  ['cliente-03', 'Valeria Flores', 'valeria.flores@example.com', 'Lima'],
  ['cliente-04', 'Mateo Condori', 'mateo.condori@example.com', 'Tacna'],
  ['cliente-05', 'Camila Rojas', 'camila.rojas@example.com', 'Cusco'],
  ['cliente-06', 'Sebastián Huamán', 'sebastian.huaman@example.com', 'Puno'],
];

// [id, cliente, días atrás, estado, [[libro, cantidad], ...]]
const PEDIDOS = [
  ['pedido-01', 'cliente-01', 40, 'entregado', [['libro-01', 1], ['libro-07', 2]]],
  ['pedido-02', 'cliente-02', 33, 'entregado', [['libro-02', 1]]],
  ['pedido-03', 'cliente-03', 25, 'entregado', [['libro-05', 2], ['libro-04', 1]]],
  ['pedido-04', 'cliente-04', 18, 'entregado', [['libro-11', 3]]],
  ['pedido-05', 'cliente-01', 12, 'enviado', [['libro-10', 1], ['libro-01', 1]]],
  ['pedido-06', 'cliente-05', 9, 'enviado', [['libro-03', 1], ['libro-09', 1]]],
  ['pedido-07', 'cliente-02', 6, 'pendiente', [['libro-08', 2]]],
  ['pedido-08', 'cliente-06', 4, 'pendiente', [['libro-12', 1], ['libro-05', 1]]],
  ['pedido-09', 'cliente-03', 2, 'pendiente', [['libro-01', 2]]],
  ['pedido-10', 'cliente-04', 1, 'cancelado', [['libro-06', 1]]],
];

const DAY = 24 * 60 * 60 * 1000;

async function clear(db, name) {
  const refs = await db.collection(name).listDocuments();
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
}

async function seed(db, { now = Date.now() } = {}) {
  for (const name of ['libros', 'clientes', 'pedidos', OPERATIONS]) await clear(db, name);

  const batch = db.batch();
  const libros = new Map();
  for (const [id, titulo, autor, genero, anio, precio, stock] of LIBROS) {
    libros.set(id, { titulo, precio });
    batch.set(db.collection('libros').doc(id), { titulo, autor, genero, anio, precio, stock, actualizadoEn: FieldValue.serverTimestamp() });
  }
  const clientes = new Map();
  for (const [id, nombre, email, ciudad] of CLIENTES) {
    clientes.set(id, nombre);
    batch.set(db.collection('clientes').doc(id), { nombre, email, ciudad, actualizadoEn: FieldValue.serverTimestamp() });
  }
  for (const [id, clienteId, daysAgo, estado, lines] of PEDIDOS) {
    const items = lines.map(([libroId, cantidad]) => ({
      libroId,
      titulo: libros.get(libroId).titulo,
      cantidad,
      precioUnitario: libros.get(libroId).precio,
    }));
    const total = Math.round(items.reduce((sum, item) => sum + item.cantidad * item.precioUnitario, 0) * 100) / 100;
    const fecha = Timestamp.fromMillis(now - daysAgo * DAY);
    batch.set(db.collection('pedidos').doc(id), {
      clienteId,
      clienteNombre: clientes.get(clienteId),
      items,
      total,
      estado,
      fecha,
      actualizadoEn: fecha,
    });
  }
  await batch.commit();
  return { libros: LIBROS.length, clientes: CLIENTES.length, pedidos: PEDIDOS.length };
}

module.exports = { seed };

if (require.main === module) {
  const { createFirestore } = require('./firestore');
  seed(createFirestore())
    .then((counts) => console.log(`[seed] ${counts.libros} libros, ${counts.clientes} clientes, ${counts.pedidos} pedidos`))
    .catch((error) => {
      console.error(`[seed] ${error.message}`);
      process.exitCode = 1;
    });
}
