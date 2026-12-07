const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

function testDb() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Las pruebas se ejecutan contra el emulador: usa npm test.');
  const app = getApps()[0] || initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-librobot' });
  return getFirestore(app);
}

/**
 * Sustituye al SDK de Gemini. `script(params, n)` devuelve la respuesta que
 * «daría» el modelo en la llamada n. Guarda una copia de cada petición.
 */
function fakeClient(script) {
  const calls = [];
  return {
    calls,
    models: {
      async generateContent(params) {
        const { abortSignal, ...config } = params.config;
        calls.push(structuredClone({ ...params, config }));
        const response = await script(params, calls.length);
        return { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 }, ...response };
      },
    },
  };
}

const candidate = (parts, finishReason = 'STOP') => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] });
const text = (value) => candidate([{ text: value }]);
const toolUse = (name, args, id) =>
  candidate([{ functionCall: { ...(id && { id }), name, args }, thoughtSignature: 'firma-de-prueba' }]);

module.exports = { testDb, fakeClient, candidate, text, toolUse };
