const Anthropic = require('@anthropic-ai/sdk');
const { createFirestore } = require('./firestore');
const { createChatEngine } = require('./chat');
const { createApp } = require('./app');

const db = createFirestore();

// El SDK lee ANTHROPIC_API_KEY del entorno. La clave nunca vive en el repositorio.
const aiReady = Boolean(process.env.ANTHROPIC_API_KEY);
if (!aiReady) console.warn('[server] Falta ANTHROPIC_API_KEY: el chat responderá que la IA no está configurada.');

const model = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const effort = process.env.CLAUDE_EFFORT || 'low';
const dailyLimit = Number(process.env.DAILY_MESSAGE_LIMIT) || 150;

const engine = createChatEngine({ db, client: new Anthropic(), model, effort });
const app = createApp({ db, engine, aiReady, model, dailyLimit });

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, () => {
  console.log(`[server] http://localhost:${port} · modelo ${model} · esfuerzo ${effort} · ${dailyLimit} mensajes/día`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
