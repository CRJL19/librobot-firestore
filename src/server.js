const { GoogleGenAI } = require('@google/genai');
const { createFirestore } = require('./firestore');
const { createChatEngine } = require('./chat');
const { createApp } = require('./app');

const db = createFirestore();

// Clave gratuita de Google AI Studio. Nunca vive en el repositorio.
const apiKey = process.env.GEMINI_API_KEY;
const aiReady = Boolean(apiKey);
if (!aiReady) console.warn('[server] Falta GEMINI_API_KEY: el chat responderá que la IA no está configurada.');

const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
// Si el modelo principal está saturado (503), se prueban estos, también gratuitos.
const fallbackModels = (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.6-flash,gemini-3.5-flash-lite')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);
const dailyLimit = Number(process.env.DAILY_MESSAGE_LIMIT) || 100;

// Un solo reintento y 30 s por petición: si el modelo está saturado conviene
// pasar pronto al siguiente en vez de esperar los reintentos por defecto.
const client = new GoogleGenAI({
  apiKey: apiKey || 'sin-configurar',
  httpOptions: { timeout: 30_000, retryOptions: { attempts: 2 } },
});
const engine = createChatEngine({ db, client, model, fallbackModels });
const app = createApp({ db, engine, aiReady, model, dailyLimit });

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, () => {
  console.log(`[server] http://localhost:${port} · modelo ${model} · ${dailyLimit} mensajes/día`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
