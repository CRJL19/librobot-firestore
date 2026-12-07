const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const store = require('./store');

const { ApiError } = store;

/**
 * Tope de mensajes al día para toda la app. El plan gratuito de Gemini tiene una
 * cuota diaria por proyecto y la demo es pública: sin tope, una sola persona
 * podría agotarla para todos. Vive en memoria, así que un reinicio lo pone a cero.
 */
function createDailyBudget(limit, clock = () => Date.now()) {
  let day = null;
  let used = 0;
  const current = () => new Date(clock()).toISOString().slice(0, 10);
  const refresh = () => {
    if (day !== current()) {
      day = current();
      used = 0;
    }
  };
  return {
    take() {
      refresh();
      if (used >= limit) return false;
      used += 1;
      return true;
    },
    status() {
      refresh();
      return { usados: used, limite: limit };
    },
  };
}

function createApp({ db, engine, aiReady = true, model, dailyLimit = 100, limits = {}, clock }) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '8kb' }));

  const budget = createDailyBudget(dailyLimit, clock);
  const standard = { standardHeaders: 'draft-7', legacyHeaders: false };
  const readLimit = rateLimit({ ...standard, windowMs: 60_000, limit: limits.read ?? 120 });
  const chatLimit = rateLimit({
    ...standard,
    windowMs: 60_000,
    limit: limits.chat ?? 8,
    message: { error: 'Demasiados mensajes seguidos. Espera un minuto.' },
  });

  const handle = (fn) => (req, res, next) => fn(req, res).catch(next);

  // Sin tocar la base: Render lo consulta seguido y gastaría la cuota gratuita.
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.get('/api/health/ready', async (req, res) => {
    try {
      await db.collection('libros').limit(1).get();
      res.status(aiReady ? 200 : 503).json({ status: aiReady ? 'ok' : 'error', database: 'up', ai: aiReady ? 'configured' : 'missing' });
    } catch (error) {
      console.error(`[ready] ${error.message}`);
      res.status(503).json({ status: 'error', database: 'down', ai: aiReady ? 'configured' : 'missing' });
    }
  });

  app.use('/api', readLimit);

  app.get('/api/estado', (req, res) => {
    res.json({ modelo: model, iaConfigurada: aiReady, mensajesHoy: budget.status() });
  });

  app.post('/api/conversaciones', (req, res) => res.status(201).json({ id: engine.create() }));

  app.post('/api/chat', chatLimit, handle(async (req, res) => {
    const { conversationId, mensaje } = req.body ?? {};
    if (typeof mensaje !== 'string' || !mensaje.trim()) throw new ApiError(400, 'Escribe un mensaje.');
    if (mensaje.length > 1000) throw new ApiError(400, 'El mensaje no puede superar 1000 caracteres.');
    if (!aiReady) throw new ApiError(503, 'El servicio de IA no está configurado en este servidor.');
    engine.get(conversationId); // 404 antes de abrir el stream
    if (!budget.take()) throw new ApiError(429, 'La demo alcanzó su límite de mensajes de hoy. Vuelve mañana.');

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    const send = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Si la persona cierra la pestaña, se corta la llamada al modelo.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      await engine.send(conversationId, mensaje.trim(), send, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!(error instanceof ApiError)) console.error(error);
        send('error', { error: error instanceof ApiError ? error.message : 'Error interno.' });
      }
    }
    res.end();
  }));

  const conversationOf = (req) => {
    const { conversationId } = req.body ?? {};
    engine.get(conversationId);
    return conversationId;
  };

  app.post('/api/operaciones/:id/confirmar', handle(async (req, res) => {
    const conversationId = conversationOf(req);
    try {
      const result = await store.confirm(db, { id: req.params.id, conversationId });
      engine.note(conversationId, `La persona confirmó la operación ${result.id} («${result.resumen}»). Se aplicó; id del documento: ${result.docId}.`);
      res.json(result);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        engine.note(conversationId, `La operación ${req.params.id} no se pudo aplicar: ${error.message}`);
      }
      throw error;
    }
  }));

  app.post('/api/operaciones/:id/cancelar', handle(async (req, res) => {
    const conversationId = conversationOf(req);
    const result = await store.cancel(db, { id: req.params.id, conversationId });
    engine.note(conversationId, `La persona canceló la operación ${result.id} («${result.resumen}»). No se aplicó.`);
    res.json(result);
  }));

  app.get('/api/datos/:coleccion', handle(async (req, res) => {
    res.json(await store.snapshotCollection(db, req.params.coleccion));
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (error instanceof ApiError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Mensaje demasiado grande.' });
    console.error(error);
    return res.status(500).json({ error: 'Error interno.' });
  });

  return app;
}

module.exports = { createApp, createDailyBudget };
