const test = require('node:test');
const assert = require('node:assert/strict');
const Anthropic = require('@anthropic-ai/sdk');
const { testDb, fakeClient, text, toolUse } = require('./helpers');
const { seed } = require('../src/seed');
const { createChatEngine } = require('../src/chat');
const { createApp } = require('../src/app');

const db = testDb();
test.beforeEach(() => seed(db));

/** Levanta la app en un puerto libre y devuelve helpers HTTP. */
async function startApp(client, options = {}) {
  const engine = createChatEngine({ db, client, maxIterations: options.maxIterations ?? 8 });
  const app = createApp({ db, engine, model: 'claude-opus-5-5', aiReady: options.aiReady ?? true, dailyLimit: options.dailyLimit ?? 100, limits: { chat: 100 } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: response.headers.get('content-type')?.includes('event-stream') ? await response.text() : await response.json() };
  };
  const chat = async (conversationId, mensaje) => {
    const { status, body } = await post('/api/chat', { conversationId, mensaje });
    if (status !== 200) return { status, body, events: [] };
    const events = body
      .trim()
      .split('\n\n')
      .map((raw) => ({ event: /^event: (.+)$/m.exec(raw)[1], data: JSON.parse(/^data: (.+)$/m.exec(raw)[1]) }));
    return { status, events, text: events.filter((e) => e.event === 'text').map((e) => e.data.delta).join('') };
  };
  const conversation = async () => (await post('/api/conversaciones', {})).body.id;
  return { engine, server, base, post, chat, conversation, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('el ciclo ejecuta la herramienta y devuelve el resultado al modelo', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) return toolUse('calcular', { coleccion: 'libros', operacion: 'contar', filtros: [{ campo: 'genero', operador: '==', valor: 'poesía' }] }, 'toolu_1');
    const last = params.messages.at(-1).content[0];
    assert.equal(last.type, 'tool_result');
    assert.equal(last.tool_use_id, 'toolu_1');
    return text(`Hay ${JSON.parse(last.content).resultado} libros de poesía.`);
  });
  const app = await startApp(client);
  t.after(app.close);

  const id = await app.conversation();
  const reply = await app.chat(id, '¿Cuántos libros de poesía hay?');
  assert.equal(reply.status, 200);
  assert.equal(reply.text, 'Hay 2 libros de poesía.');
  assert.deepEqual(reply.events.map((e) => e.event), ['tool', 'tool_result', 'text', 'done']);
  assert.equal(reply.events.at(-1).data.usage.calls, 2);
});

test('cada petición usa el mismo prefijo, el modelo y el fallback por defecto', async (t) => {
  const client = fakeClient((params, n) => (n === 1 ? toolUse('consultar', { coleccion: 'clientes' }) : text('Listo.')));
  const app = await startApp(client);
  t.after(app.close);

  const id = await app.conversation();
  await app.chat(id, 'Lista los clientes');
  await app.chat(id, 'Gracias');

  const [first, ...rest] = client.calls;
  assert.equal(first.model, 'claude-opus-5-5');
  assert.equal(first.fallbacks, 'default');
  assert.deepEqual(first.betas, ['server-side-fallback-2026-07-01']);
  assert.deepEqual(first.cache_control, { type: 'ephemeral' });
  for (const call of rest) {
    // Herramientas y sistema idénticos: la caché de prompts depende de ello.
    assert.deepEqual(call.tools, first.tools);
    assert.deepEqual(call.system, first.system);
  }
  // El historial solo crece por el final.
  const third = client.calls[2].messages;
  assert.deepEqual(third.slice(0, client.calls[1].messages.length), client.calls[1].messages);
  assert.equal(third.length, 5);
});

test('una propuesta llega como operación y la confirmación se informa al modelo', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) return toolUse('proponer_cambio', { coleccion: 'libros', id: 'libro-04', cambios: { precio: 59.9 } });
    if (n === 2) return text('Propuse el cambio; falta que lo confirmes.');
    return text('Perfecto.');
  });
  const app = await startApp(client);
  t.after(app.close);

  const id = await app.conversation();
  const reply = await app.chat(id, 'Sube el precio de Rayuela a 59.90');
  const operation = reply.events.find((e) => e.event === 'operation').data;
  assert.equal(operation.resumen, 'Modificar «Rayuela» en libros');

  const other = await app.conversation();
  assert.equal((await app.post(`/api/operaciones/${operation.id}/confirmar`, { conversationId: other })).status, 404);

  const confirmed = await app.post(`/api/operaciones/${operation.id}/confirmar`, { conversationId: id });
  assert.equal(confirmed.status, 200);
  assert.equal((await db.collection('libros').doc('libro-04').get()).get('precio'), 59.9);

  await app.chat(id, '¿Quedó?');
  const firstBlock = client.calls[2].messages.at(-1).content[0];
  assert.match(firstBlock.text, /^Actualización de la aplicación[\s\S]*confirmó la operación/);
  assert.equal(client.calls[2].messages.at(-1).content[1].text, '¿Quedó?');
});

test('un input inválido vuelve al modelo como error para que se corrija', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) return toolUse('consultar', { coleccion: 'libros', limite: 500 });
    const result = params.messages.at(-1).content[0];
    assert.equal(result.is_error, true);
    assert.match(result.content, /limite/);
    return text('Corregido.');
  });
  const app = await startApp(client);
  t.after(app.close);
  const reply = await app.chat(await app.conversation(), 'Todo');
  assert.equal(reply.events.find((e) => e.event === 'tool_result').data.ok, false);
});

test('el ciclo se detiene tras el máximo de pasos', async (t) => {
  const client = fakeClient(() => toolUse('consultar', { coleccion: 'libros' }));
  const app = await startApp(client, { maxIterations: 3 });
  t.after(app.close);
  const reply = await app.chat(await app.conversation(), 'Algo eterno');
  assert.equal(client.calls.length, 3);
  assert.match(reply.text, /demasiados pasos/);
});

test('un error de la API descarta el turno y la conversación sigue', async (t) => {
  let fail = true;
  const client = fakeClient(() => {
    if (fail) {
      fail = false;
      throw new Anthropic.RateLimitError(429, { type: 'error', error: { type: 'rate_limit_error', message: 'x' } }, 'x', new Headers());
    }
    return text('Ahora sí.');
  });
  const app = await startApp(client);
  t.after(app.close);
  const id = await app.conversation();

  const failed = await app.chat(id, 'Hola');
  assert.equal(failed.events.at(-1).event, 'error');
  assert.match(failed.events.at(-1).data.error, /saturado/);
  assert.equal(app.engine.get(id).messages.length, 0);

  const ok = await app.chat(id, 'Hola otra vez');
  assert.equal(ok.text, 'Ahora sí.');
  assert.equal(client.calls.at(-1).messages.length, 1);
});

test('un rechazo de seguridad se informa sin ejecutar herramientas', async (t) => {
  const client = fakeClient(() => ({ stop_reason: 'refusal', content: [] }));
  const app = await startApp(client);
  t.after(app.close);
  const reply = await app.chat(await app.conversation(), '...');
  assert.match(reply.text, /No puedo ayudar/);
});

test('la API valida la petición antes de llamar al modelo', async (t) => {
  const client = fakeClient(() => text('ok'));
  const app = await startApp(client, { dailyLimit: 1 });
  t.after(app.close);
  const id = await app.conversation();

  assert.equal((await app.chat('no-existe', 'hola')).status, 404);
  assert.equal((await app.chat(id, '   ')).status, 400);
  assert.equal((await app.chat(id, 'x'.repeat(1001))).status, 400);
  assert.equal((await app.chat(id, 'hola')).status, 200);
  const capped = await app.chat(id, 'otra vez');
  assert.equal(capped.status, 429);
  assert.match(capped.body.error, /límite de mensajes de hoy/);
  assert.equal(client.calls.length, 1);

  const state = await (await fetch(`${app.base}/api/estado`)).json();
  assert.deepEqual(state.mensajesHoy, { usados: 1, limite: 1 });
});

test('sin clave de IA el chat responde 503 y la salud lo indica', async (t) => {
  const app = await startApp(fakeClient(() => text('nunca')), { aiReady: false });
  t.after(app.close);
  const reply = await app.chat(await app.conversation(), 'hola');
  assert.equal(reply.status, 503);
  const ready = await fetch(`${app.base}/api/health/ready`);
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).ai, 'missing');
});

test('el panel de datos lee colecciones del catálogo y nada más', async (t) => {
  const app = await startApp(fakeClient(() => text('')));
  t.after(app.close);
  const libros = await (await fetch(`${app.base}/api/datos/libros`)).json();
  assert.equal(libros.length, 14);
  assert.equal((await fetch(`${app.base}/api/datos/_operaciones`)).status, 404);
  assert.equal((await fetch(`${app.base}/api/datos/detalle_pedidos`)).status, 404);
});
