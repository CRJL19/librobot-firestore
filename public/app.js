'use strict';

const $ = (selector) => document.querySelector(selector);
const messages = $('#messages');
const input = $('#input');
const sendButton = $('#send');
const statusLine = $('#status');

let conversationId = null;
let busy = false;
let activeCollection = 'libros';

// ───────── Utilidades ─────────

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function inline(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, '$1<em>$2</em>');
}

/** Markdown mínimo y seguro: se escapa todo antes de dar formato. */
function markdown(source) {
  const lines = source.replace(/\r/g, '').split('\n');
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
      const head = cells(line);
      i += 2;
      const body = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(cells(lines[i++]));
      html.push(
        `<div class="md-table"><table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead><tbody>${body
          .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''));
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (/^#{1,4}\s/.test(line)) {
      html.push(`<p><strong>${inline(line.replace(/^#+\s/, ''))}</strong></p>`);
      i += 1;
      continue;
    }
    if (line.trim()) {
      const paragraph = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(\||[-*]\s|\d+\.\s|#)/.test(lines[i])) paragraph.push(lines[i++]);
      if (paragraph.length) {
        html.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
        continue;
      }
    }
    i += 1;
  }
  return html.join('');
}

const formatValue = (value) => {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};

function scrollDown() {
  messages.scrollTop = messages.scrollHeight;
}

function setBusy(value, text = '') {
  busy = value;
  sendButton.disabled = value;
  input.disabled = value;
  statusLine.textContent = text;
}

async function api(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Error ${response.status}`);
  return data;
}

// ───────── Descripción legible de cada herramienta ─────────

const OPS = { '==': 'es', '!=': 'no es', '<': '<', '<=': '≤', '>': '>', '>=': '≥', contiene: 'contiene', en: 'está en' };

function describeFilters(filters = []) {
  return filters.map((f) => `${f.campo} ${OPS[f.operador] || f.operador} ${Array.isArray(f.valor) ? f.valor.join(', ') : f.valor}`).join(' y ');
}

function describeTool(name, data = {}) {
  const where = data.filtros?.length ? ` donde ${describeFilters(data.filtros)}` : '';
  switch (name) {
    case 'consultar':
      return `Consultó ${data.coleccion}${where}${data.ordenar_por ? `, ordenado por ${data.ordenar_por}${data.descendente ? ' ↓' : ''}` : ''}`;
    case 'calcular':
      return `Calculó ${data.operacion}${data.campo ? ` de ${data.campo}` : ''} en ${data.coleccion}${where}${data.agrupar_por ? `, por ${data.agrupar_por}` : ''}`;
    case 'obtener_documento':
      return `Leyó ${data.coleccion}/${data.id}`;
    case 'proponer_creacion':
      return `Propuso crear en ${data.coleccion}`;
    case 'proponer_cambio':
      return `Propuso modificar ${data.coleccion}/${data.id}`;
    case 'proponer_eliminacion':
      return `Propuso eliminar ${data.coleccion}/${data.id}`;
    case 'proponer_pedido':
      return 'Propuso registrar un pedido';
    default:
      return name;
  }
}

// ───────── Mensajes ─────────

function addUserMessage(text) {
  $('#welcome')?.remove();
  const node = document.createElement('div');
  node.className = 'msg user';
  node.textContent = text;
  messages.append(node);
  scrollDown();
}

function addBotMessage() {
  const node = document.createElement('div');
  node.className = 'msg bot';
  node.innerHTML = '<div class="steps"></div><div class="text"><span class="typing"><i></i><i></i><i></i></span></div>';
  messages.append(node);
  scrollDown();
  return node;
}

function addStep(bot, call) {
  const step = document.createElement('details');
  step.className = 'step running';
  step.dataset.id = call.id;
  step.innerHTML = `<summary><span class="dot"></span><span class="label"></span></summary><pre class="query"></pre><pre class="result"></pre>`;
  step.querySelector('.label').textContent = describeTool(call.name, call.input);
  step.querySelector('.query').textContent = JSON.stringify({ herramienta: call.name, ...call.input }, null, 2);
  bot.querySelector('.steps').append(step);
  scrollDown();
}

function finishStep(bot, result) {
  const step = bot.querySelector(`.step[data-id="${CSS.escape(result.id)}"]`);
  if (!step) return;
  step.classList.remove('running');
  step.classList.add(result.ok ? 'ok' : 'failed');
  let preview = result.content;
  try {
    preview = JSON.stringify(JSON.parse(result.content), null, 2);
  } catch {
    /* texto plano */
  }
  step.querySelector('.result').textContent = preview.length > 2500 ? `${preview.slice(0, 2500)}\n…` : preview;
}

function addOperation(bot, operation) {
  const card = document.createElement('div');
  card.className = 'operation';
  card.innerHTML = `
    <div class="op-head"><span class="op-tag">Pendiente de confirmación</span><strong class="op-title"></strong></div>
    <table class="op-diff"><thead><tr><th>Campo</th><th>Antes</th><th>Después</th></tr></thead><tbody></tbody></table>
    <div class="op-actions">
      <button type="button" class="confirm">Confirmar</button>
      <button type="button" class="cancel ghost">Cancelar</button>
    </div>`;
  card.querySelector('.op-title').textContent = operation.resumen;
  const body = card.querySelector('tbody');
  for (const row of operation.detalle) {
    const tr = document.createElement('tr');
    for (const value of [row.campo, formatValue(row.antes), formatValue(row.despues)]) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.append(td);
    }
    body.append(tr);
  }

  const tag = card.querySelector('.op-tag');
  const buttons = card.querySelectorAll('button');
  async function resolve(action) {
    buttons.forEach((button) => (button.disabled = true));
    try {
      const result = await api(`/api/operaciones/${encodeURIComponent(operation.id)}/${action}`, { conversationId });
      card.classList.add(result.estado);
      tag.textContent = result.estado === 'aplicada' ? 'Aplicada en Firestore' : 'Cancelada';
      card.querySelector('.op-actions').remove();
      if (result.estado === 'aplicada') {
        selectTab(operation.coleccion);
        await loadTable(result.docId);
      }
    } catch (error) {
      card.classList.add('fallida');
      tag.textContent = `No se aplicó: ${error.message}`;
      card.querySelector('.op-actions').remove();
    }
  }
  card.querySelector('.confirm').addEventListener('click', () => resolve('confirmar'));
  card.querySelector('.cancel').addEventListener('click', () => resolve('cancelar'));
  bot.querySelector('.steps').append(card);
  scrollDown();
}

// ───────── Chat ─────────

async function ensureConversation() {
  if (!conversationId) conversationId = (await api('/api/conversaciones')).id;
  return conversationId;
}

async function readEvents(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = /^event: (.+)$/m.exec(raw)?.[1];
      const data = /^data: (.+)$/m.exec(raw)?.[1];
      if (event && data) onEvent(event, JSON.parse(data));
    }
  }
}

async function send(text) {
  if (busy || !text.trim()) return;
  addUserMessage(text);
  input.value = '';
  autosize();
  setBusy(true, 'Pensando…');
  const bot = addBotMessage();
  const textNode = bot.querySelector('.text');
  let answer = '';
  let touchedData = false;

  try {
    await ensureConversation();
    let response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, mensaje: text }),
    });
    if (response.status === 404) {
      // El servidor se reinició y olvidó la conversación: se abre otra.
      conversationId = null;
      await ensureConversation();
      response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, mensaje: text }),
      });
    }
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Error ${response.status}`);

    await readEvents(response, (event, data) => {
      if (event === 'text') {
        answer += data.delta;
        textNode.innerHTML = markdown(answer);
        scrollDown();
      } else if (event === 'tool') {
        setBusy(true, 'Consultando Firestore…');
        addStep(bot, data);
      } else if (event === 'tool_result') {
        finishStep(bot, data);
        setBusy(true, 'Pensando…');
      } else if (event === 'operation') {
        touchedData = true;
        addOperation(bot, data);
      } else if (event === 'done') {
        if (data.model) lastModel = data.model;
      } else if (event === 'error') {
        throw new Error(data.error);
      }
    });
    if (!answer) textNode.innerHTML = '';
  } catch (error) {
    textNode.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  } finally {
    setBusy(false);
    refreshStatus();
    if (!touchedData) loadTable();
    input.focus();
  }
}

// ───────── Panel de datos ─────────

const COLUMNS = {
  libros: [['titulo', 'Título'], ['autor', 'Autor'], ['precio', 'Precio'], ['stock', 'Stock']],
  clientes: [['nombre', 'Nombre'], ['ciudad', 'Ciudad'], ['email', 'Email']],
  pedidos: [['fecha', 'Fecha'], ['clienteNombre', 'Cliente'], ['total', 'Total'], ['estado', 'Estado']],
};

function cell(field, value) {
  if (value == null) return '—';
  if (field === 'precio' || field === 'total') return `S/ ${value.toFixed(2)}`;
  if (field === 'fecha') return new Date(value).toLocaleDateString('es-PE', { day: '2-digit', month: 'short' });
  return String(value);
}

async function loadTable(highlightId) {
  const collection = activeCollection;
  const target = $('#table');
  try {
    const response = await fetch(`/api/datos/${collection}`);
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Error ${response.status}`);
    let docs = await response.json();
    if (collection !== activeCollection) return;
    if (collection === 'pedidos') docs = docs.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    else docs = docs.sort((a, b) => String(a.titulo ?? a.nombre).localeCompare(String(b.titulo ?? b.nombre), 'es'));

    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const [, title] of COLUMNS[collection]) {
      const th = document.createElement('th');
      th.textContent = title;
      head.append(th);
    }
    const body = table.createTBody();
    for (const doc of docs) {
      const row = body.insertRow();
      row.title = `id: ${doc.id}`;
      if (doc.id === highlightId) row.className = 'flash';
      if (collection === 'libros' && doc.stock < 3) row.classList.add('low');
      for (const [field] of COLUMNS[collection]) {
        const td = row.insertCell();
        td.textContent = cell(field, doc[field]);
        if (field === 'precio' || field === 'total' || field === 'fecha') td.className = 'num';
        if (field === 'estado') td.className = `state ${doc.estado}`;
      }
    }
    target.replaceChildren(table);
    const caption = document.createElement('p');
    caption.className = 'count';
    caption.textContent = `${docs.length} documentos en «${collection}»`;
    target.append(caption);
    target.querySelector('.flash')?.scrollIntoView({ block: 'nearest' });
  } catch (error) {
    target.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

function selectTab(collection) {
  activeCollection = collection;
  document.querySelectorAll('[role="tab"]').forEach((tab) => tab.setAttribute('aria-selected', String(tab.dataset.collection === collection)));
}

// Modelo que respondió el último mensaje: puede ser uno de respaldo si el principal está saturado.
let lastModel = null;

async function refreshStatus() {
  try {
    const state = await (await fetch('/api/estado')).json();
    $('#model').textContent = state.iaConfigurada
      ? `Modelo: ${lastModel ?? state.modelo} · ${state.mensajesHoy.usados}/${state.mensajesHoy.limite} mensajes hoy`
      : 'IA no configurada en este servidor';
  } catch {
    /* el pie es informativo */
  }
}

// ───────── Eventos ─────────

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  input.style.overflowY = input.scrollHeight > 160 ? 'auto' : 'hidden';
}

$('#composer').addEventListener('submit', (event) => {
  event.preventDefault();
  send(input.value);
});

input.addEventListener('input', autosize);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    send(input.value);
  }
});

$('#suggestions').addEventListener('click', (event) => {
  if (event.target instanceof HTMLButtonElement) send(event.target.textContent);
});

$('#new-chat').addEventListener('click', () => {
  if (busy) return;
  conversationId = null;
  window.location.reload();
});

document.querySelectorAll('[role="tab"]').forEach((tab) =>
  tab.addEventListener('click', () => {
    selectTab(tab.dataset.collection);
    loadTable();
  }),
);

loadTable();
refreshStatus();
input.focus();
