const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiError: GeminiApiError } = require('@google/genai');
const { testDb, fakeClient, candidate, text, toolUse } = require('./helpers');
const { seed } = require('../src/seed');
const { createChatEngine } = require('../src/chat');
const { createApp } = require('../src/app');

const db = testDb();
test.beforeEach(() => seed(db));

/** Levanta la app en un puerto libre y devuelve helpers HTTP. */
async function startApp(client, options = {}) {
  const engine = createChatEngine({ db, client, maxIterations: options.maxIterations ?? 8 });
  const app = createApp({ db, engine, model: 'gemini-3.8-flash', aiReady: options.aiReady ?? true, dailyLimit: options.dailyLimit ?? 100, limits: { chat: 100 } });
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

const lastParts = (params) => params.contents.at(-1).parts;

test('el ciclo ejecuta la herramienta y devuelve el resultado al modelo', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) return toolUse('calcular', { coleccion: 'libros', operacion: 'contar', filtros: [{ campo: 'genero', operador: '==', valor: 'poesía' }] }, 'call_1');
    // El turno del modelo vuelve intacto, con su firma de razonamiento.
    assert.equal(params.contents[1].parts[0].thoughtSignature, 'firma-de-prueba');
    const { functionResponse } = lastParts(params)[0];
    assert.equal(functionResponse.id, 'call_1');
    assert.equal(functionResponse.name, 'calcular');
    return text(`Hay ${functionResponse.response.output.resultado} libros de poesía.`);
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

test('cada petición repite el mismo sistema y herramientas, y el historial solo crece', async (t) => {
  const client = fakeClient((params, n) => (n === 1 ? toolUse('consultar', { coleccion: 'clientes' }) : text('Listo.')));
  const app = await startApp(client);
  t.after(app.close);

  const id = await app.conversation();
  await app.chat(id, 'Lista los clientes');
  await app.chat(id, 'Gracias');

  const [first, ...rest] = client.calls;
  assert.equal(first.model, 'gemini-3.8-flash');
  assert.match(first.config.systemInstruction, /detalle_pedidos/);
  assert.equal(first.config.tools[0].functionDeclarations.length, 7);
  for (const call of rest) {
    assert.deepEqual(call.config.tools, first.config.tools);
    assert.equal(call.config.systemInstruction, first.config.systemInstruction);
  }
  const second = client.calls[1].contents;
  const third = client.calls[2].contents;
  assert.deepEqual(third.slice(0, second.length), second);
  assert.deepEqual(third.map((c) => c.role), ['user', 'model', 'user', 'model', 'user']);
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
  const parts = lastParts(client.calls[2]);
  assert.match(parts[0].text, /^Actualización de la aplicación[\s\S]*confirmó la operación/);
  assert.equal(parts[1].text, '¿Quedó?');
});

test('un input inválido vuelve al modelo como error para que se corrija', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) return toolUse('consultar', { coleccion: 'libros', limite: 500 });
    const { response } = lastParts(params)[0].functionResponse;
    assert.match(response.error, /limite/);
    return text('Corregido.');
  });
  const app = await startApp(client);
  t.after(app.close);
  const reply = await app.chat(await app.conversation(), 'Todo');
  assert.equal(reply.events.find((e) => e.event === 'tool_result').data.ok, false);
});

test('varias llamadas en un turno se responden juntas y en orden', async (t) => {
  const client = fakeClient((params, n) => {
    if (n === 1) {
      return candidate([
        { functionCall: { name: 'obtener_documento', args: { coleccion: 'libros', id: 'libro-01' } } },
        { functionCall: { name: 'obtener_documento', args: { coleccion: 'libros', id: 'libro-02' } } },
      ]);
    }
    const parts = lastParts(params);
    assert.deepEqual(parts.map((p) => p.functionResponse.response.output.titulo), ['Cien años de soledad', 'La ciudad y los perros']);
    return text('Ok.');
  });
  const app = await startApp(client);
  t.after(app.close);
  await app.chat(await app.conversation(), 'Compara dos libros');
  assert.equal(client.calls.length, 2);
});

test('el ciclo se detiene tras el máximo de pasos y el turno siguiente mantiene la alternancia', async (t) => {
  let loop = true;
  const client = fakeClient(() => (loop ? toolUse('consultar', { coleccion: 'libros' }) : text('Vale.')));
  const app = await startApp(client, { maxIterations: 3 });
  t.after(app.close);
  const id = await app.conversation();
  const reply = await app.chat(id, 'Algo eterno');
  assert.equal(client.calls.length, 3);
  assert.match(reply.text, /demasiados pasos/);

  loop = false;
  await app.chat(id, 'Mejor solo cuántos hay');
  const roles = client.calls.at(-1).contents.map((c) => c.role);
  for (let i = 1; i < roles.length; i += 1) assert.notEqual(roles[i], roles[i - 1]);
  assert.equal(lastParts(client.calls.at(-1)).at(-1).text, 'Mejor solo cuántos hay');
});

test('el límite gratuito de Gemini se informa, el turno se descarta y la conversación sigue', async (t) => {
  let fail = true;
  const client = fakeClient(() => {
    if (fail) {
      fail = false;
      throw new GeminiApiError({ message: 'RESOURCE_EXHAUSTED', status: 429 });
    }
    return text('Ahora sí.');
  });
  const app = await startApp(client);
  t.after(app.close);
  const id = await app.conversation();

  const failed = await app.chat(id, 'Hola');
  assert.equal(failed.events.at(-1).event, 'error');
  assert.match(failed.events.at(-1).data.error, /límite gratuito/);
  assert.equal(app.engine.get(id).contents.length, 0);

  const ok = await app.chat(id, 'Hola otra vez');
  assert.equal(ok.text, 'Ahora sí.');
  assert.equal(client.calls.at(-1).contents.length, 1);
});

test('si el modelo está saturado (503) se pasa al siguiente modelo gratuito y se mantiene', async () => {
  const client = fakeClient((params) => {
    if (params.model === 'gemini-3.8-flash') throw new GeminiApiError({ message: 'UNAVAILABLE', status: 503 });
    return text(`Respondo con ${params.model}.`);
  });
  const engine = createChatEngine({ db, client, fallbackModels: ['gemini-3.6-flash', 'gemini-3.5-flash-lite'] });
  const id = engine.create();
  const events = [];
  const emit = (event, data) => events.push({ event, data });

  await engine.send(id, 'Hola', emit);
  await engine.send(id, 'Otra vez', emit);
  assert.deepEqual(client.calls.map((c) => c.model), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.6-flash']);
  assert.equal(events.at(-1).data.model, 'gemini-3.6-flash');

  // Una conversación nueva ya no pierde tiempo con el modelo saturado...
  const fresh = engine.create();
  await engine.send(fresh, 'Hola', emit);
  assert.equal(client.calls.at(-1).model, 'gemini-3.6-flash');
  assert.equal(client.calls.length, 4);

  // ...hasta que pasa la pausa de 5 minutos y se vuelve a probar el principal.
  let now = 0;
  const later = createChatEngine({ db, client, fallbackModels: ['gemini-3.6-flash'], clock: () => now });
  await later.send(later.create(), 'Hola', emit);
  now = 6 * 60 * 1000;
  await later.send(later.create(), 'Hola', emit);
  assert.deepEqual(client.calls.slice(4).map((c) => c.model), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.6-flash']);

  // Si todos están saturados, el error llega al navegador y el turno se descarta.
  const busy = fakeClient(() => {
    throw new GeminiApiError({ message: 'UNAVAILABLE', status: 503 });
  });
  const tired = createChatEngine({ db, client: busy, fallbackModels: ['gemini-3.6-flash'] });
  const other = tired.create();
  await assert.rejects(tired.send(other, 'Hola', () => {}), { status: 502 });
  assert.equal(busy.calls.length, 2);
  assert.equal(tired.get(other).contents.length, 0);
});

test('una respuesta bloqueada se informa y no deja rastro en el historial', async (t) => {
  const client = fakeClient(() => ({ candidates: [{ finishReason: 'SAFETY' }] }));
  const app = await startApp(client);
  t.after(app.close);
  const id = await app.conversation();
  const reply = await app.chat(id, '...');
  assert.match(reply.text, /No puedo ayudar/);
  assert.equal(app.engine.get(id).contents.length, 0);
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
