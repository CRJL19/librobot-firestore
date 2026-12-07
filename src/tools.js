/**
 * Herramientas que el modelo puede usar. Son la única forma que tiene de tocar
 * la base de datos: no escribe consultas libres, rellena estos formularios y el
 * servidor valida cada campo antes de ejecutar nada.
 *
 * Las de lectura se ejecutan al momento. Las de escritura solo proponen: crean
 * una operación pendiente que la persona confirma o cancela en la interfaz.
 */
const { z } = require('zod');
const { READABLE, WRITABLE } = require('./catalog');
const store = require('./store');

const filters = {
  type: 'array',
  description: 'Condiciones que deben cumplirse todas a la vez (AND).',
  items: {
    type: 'object',
    properties: {
      campo: { type: 'string' },
      operador: {
        type: 'string',
        enum: ['==', '!=', '<', '<=', '>', '>=', 'contiene', 'en'],
        description: '«contiene» busca texto parcial; «en» recibe una lista de valores. Texto sin distinguir tildes ni mayúsculas.',
      },
      valor: {
        description: 'Fechas en formato ISO, por ejemplo 2026-12-01.',
        anyOf: [
          { type: 'string' },
          { type: 'number' },
          { type: 'boolean' },
          { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        ],
      },
    },
    required: ['campo', 'operador', 'valor'],
  },
};

const DEFINITIONS = [
  {
    name: 'consultar',
    description:
      'Busca documentos de una colección con filtros, orden y límite. Devuelve cuántos coinciden en total y los primeros documentos.',
    input_schema: {
      type: 'object',
      properties: {
        coleccion: { type: 'string', enum: READABLE },
        filtros: filters,
        ordenar_por: { type: 'string' },
        descendente: { type: 'boolean' },
        limite: { type: 'integer', minimum: 1, maximum: 50, description: 'Por defecto 20.' },
        campos: { type: 'array', items: { type: 'string' }, description: 'Devolver solo estos campos (y el id).' },
      },
      required: ['coleccion'],
    },
  },
  {
    name: 'calcular',
    description:
      'Cuenta, suma, promedia o busca el mínimo o máximo de un campo, opcionalmente agrupando por otro campo. Úsala para totales y rankings en lugar de sumar a mano.',
    input_schema: {
      type: 'object',
      properties: {
        coleccion: { type: 'string', enum: READABLE },
        operacion: { type: 'string', enum: ['contar', 'sumar', 'promedio', 'minimo', 'maximo'] },
        campo: { type: 'string', description: 'Campo numérico. No hace falta para contar.' },
        filtros: filters,
        agrupar_por: { type: 'string' },
        limite: { type: 'integer', minimum: 1, maximum: 50, description: 'Máximo de grupos. Por defecto 20.' },
      },
      required: ['coleccion', 'operacion'],
    },
  },
  {
    name: 'obtener_documento',
    description: 'Lee un documento por su id.',
    input_schema: {
      type: 'object',
      properties: { coleccion: { type: 'string', enum: READABLE }, id: { type: 'string' } },
      required: ['coleccion', 'id'],
    },
  },
  {
    name: 'proponer_creacion',
    description:
      'Propone crear un documento. No lo crea: la persona debe confirmarlo en la interfaz. Los pedidos se crean con proponer_pedido.',
    input_schema: {
      type: 'object',
      properties: {
        coleccion: { type: 'string', enum: WRITABLE },
        datos: { type: 'object', description: 'Todos los campos obligatorios de la colección, sin id ni actualizadoEn.' },
      },
      required: ['coleccion', 'datos'],
    },
  },
  {
    name: 'proponer_cambio',
    description: 'Propone modificar campos de un documento existente. No lo modifica hasta que la persona confirme.',
    input_schema: {
      type: 'object',
      properties: {
        coleccion: { type: 'string', enum: WRITABLE },
        id: { type: 'string' },
        cambios: { type: 'object', description: 'Solo los campos que cambian, con su nuevo valor.' },
      },
      required: ['coleccion', 'id', 'cambios'],
    },
  },
  {
    name: 'proponer_eliminacion',
    description: 'Propone eliminar un documento. No lo elimina hasta que la persona confirme.',
    input_schema: {
      type: 'object',
      properties: { coleccion: { type: 'string', enum: WRITABLE }, id: { type: 'string' } },
      required: ['coleccion', 'id'],
    },
  },
  {
    name: 'proponer_pedido',
    description:
      'Propone registrar un pedido de un cliente. Al confirmarse, descuenta el stock y calcula el total con los precios actuales.',
    input_schema: {
      type: 'object',
      properties: {
        clienteId: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { libroId: { type: 'string' }, cantidad: { type: 'integer', minimum: 1, maximum: 50 } },
            required: ['libroId', 'cantidad'],
          },
        },
      },
      required: ['clienteId', 'items'],
    },
  },
];

// El modelo puede inventar parámetros o tipos: cada input se valida aquí antes de ejecutarlo.
const RUNNERS = {
  consultar: { input: store.inputs.query, run: (ctx, input) => store.query(ctx.db, input) },
  calcular: { input: store.inputs.aggregate, run: (ctx, input) => store.aggregate(ctx.db, input) },
  obtener_documento: { input: store.inputs.get, run: (ctx, input) => store.getDocument(ctx.db, input) },
  proponer_creacion: { input: z.unknown(), write: 'crear' },
  proponer_cambio: { input: z.unknown(), write: 'actualizar' },
  proponer_eliminacion: { input: z.unknown(), write: 'eliminar' },
  proponer_pedido: { input: z.unknown(), write: 'registrar_pedido' },
};

/** Formato de Gemini. Se envía igual en cada petición, para que la caché implícita funcione. */
const TOOLS = DEFINITIONS.map(({ name, description, input_schema: schema }) => ({ name, description, parametersJsonSchema: schema }));

/**
 * Ejecuta una herramienta. Devuelve { content, isError, operation? }.
 * Los errores de validación vuelven al modelo como texto para que se corrija.
 */
async function runTool(ctx, name, rawInput) {
  const runner = RUNNERS[name];
  if (!runner) return { content: `Herramienta desconocida: ${name}.`, isError: true };

  const parsed = runner.input.safeParse(rawInput);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
    return { content: `Parámetros no válidos. ${detail}`, isError: true };
  }

  try {
    if (runner.write) {
      const operation = await store.propose(ctx.db, { conversationId: ctx.conversationId, tipo: runner.write, input: parsed.data });
      return {
        content: JSON.stringify({
          estado: 'pendiente de confirmación',
          operacion: operation.id,
          resumen: operation.resumen,
          nota: 'Todavía no se aplicó. La persona verá un botón para confirmar o cancelar.',
        }),
        isError: false,
        operation,
      };
    }
    return { content: JSON.stringify(await runner.run(ctx, parsed.data)), isError: false };
  } catch (error) {
    if (error instanceof store.ToolError) return { content: error.message, isError: true };
    if (error instanceof z.ZodError) {
      const detail = error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
      return { content: `Parámetros no válidos. ${detail}`, isError: true };
    }
    throw error;
  }
}

module.exports = { TOOLS, runTool };
