const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

function testDb() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Las pruebas se ejecutan contra el emulador: usa npm test.');
  const app = getApps()[0] || initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-librobot' });
  return getFirestore(app);
}

/**
 * Sustituye al SDK de Anthropic. `script(params, n)` devuelve el mensaje que
 * «respondería» el modelo en la llamada n. Guarda una copia de cada petición.
 */
function fakeClient(script) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        stream(params) {
          calls.push(structuredClone(params));
          const handlers = {};
          return {
            on(event, handler) {
              handlers[event] = handler;
              return this;
            },
            async finalMessage() {
              const message = await script(params, calls.length);
              const full = {
                stop_reason: 'end_turn',
                usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 },
                ...message,
              };
              for (const block of full.content) if (block.type === 'text') handlers.text?.(block.text, block.text);
              return full;
            },
          };
        },
      },
    },
  };
}

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const toolUse = (name, input, id = `toolu_${name}_${Math.random().toString(36).slice(2, 8)}`) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name, input }],
});

module.exports = { testDb, fakeClient, text, toolUse };
