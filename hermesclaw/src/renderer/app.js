const hermes = window.hermes;

const state = {
  settings: null,
  sessions: [],
  activeSession: null,
  running: false,
  toolCards: new Map(),
};

const $ = (id) => document.getElementById(id);
const chat = $('chat');
const input = $('input');
const statusPill = $('status-pill');
const statusText = $('status-text');

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function mdLite(text) {
  const escaped = escapeHtml(text || '');
  const parts = escaped.split(/```/);
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const nl = parts[i].indexOf('\n');
      const body = nl >= 0 ? parts[i].slice(nl + 1) : parts[i];
      out += `<pre class="codeblock">${body}</pre>`;
    } else {
      let seg = parts[i]
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        .replace(/^### (.*)$/gm, '<h3>$1</h3>');
      if (parts.length > 1 && i === 0 && seg.trim() === '') seg = '';
      out += seg;
    }
  }
  return out;
}

function toast(msg, isError = false) {
  const t = document.createElement('div');
  t.className = 'statusline' + (isError ? ' error' : '');
  t.textContent = msg;
  chat.appendChild(t);
  chat.scrollTop = chat.scrollHeight;
}

function logLine(html) {
  const el = document.createElement('div');
  el.className = 'log-line';
  el.innerHTML = html;
  const box = $('activity-log');
  box.prepend(el);
  while (box.children.length > 200) box.removeChild(box.lastChild);
}

function setStatus(status, detail) {
  statusPill.className = 'status ' + (status === 'idle' ? 'idle' : status);
  statusText.textContent = detail || (status === 'running' ? 'working…' : status);
  state.running = status === 'running';
  $('btn-send').hidden = state.running;
  $('btn-stop').hidden = !state.running;
}

function addReasoning(parent, reasoning) {
  if (!reasoning || !reasoning.trim()) return;
  const d = document.createElement('details');
  d.className = 'reasoning';
  d.innerHTML = `<summary>Thinking</summary><div>${escapeHtml(reasoning)}</div>`;
  parent.appendChild(d);
}

function addUserMsg(content) {
  const m = document.createElement('div');
  m.className = 'msg user';
  m.innerHTML = `<div class="bubble">${escapeHtml(content)}</div>`;
  chat.appendChild(m);
  chat.scrollTop = chat.scrollHeight;
}

function addAssistantMsg(content, reasoning) {
  const m = document.createElement('div');
  m.className = 'msg assistant';
  const b = document.createElement('div');
  b.className = 'bubble';
  b.innerHTML = mdLite(content);
  m.appendChild(b);
  addReasoning(m, reasoning);
  if (content || reasoning) {
    chat.appendChild(m);
    chat.scrollTop = chat.scrollHeight;
  }
}

function makeToolCard(callId, name, danger) {
  const card = document.createElement('div');
  card.className = 'toolcard' + (danger === 'actuating' ? ' actuating' : '');
  card.innerHTML =
    `<div class="tc-head"><span class="tc-glyph">⚒</span><span class="tc-name">${escapeHtml(name)}</span>` +
    `<span class="chip ${danger === 'actuating' ? 'danger' : ''}">${danger}</span>` +
    `<span class="chip pending">running…</span><span class="tc-dur"></span></div>` +
    `<div class="tc-body"><div class="tc-label">Arguments</div><pre class="tc-args"></pre>` +
    `<div class="tc-label">Result</div><pre class="tc-out"></pre></div>`;
  card.querySelector('.tc-head').addEventListener('click', () => card.classList.toggle('open'));
  card.querySelector('.tc-body').classList.add('open');
  chat.appendChild(card);
  state.toolCards.set(callId, { card, t0: Date.now() });
  chat.scrollTop = chat.scrollHeight;
  return { card };
}

function fmtDuration(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function fillToolCard(entry, result) {
  const card = entry.card;
  const elapsed = Date.now() - entry.t0;
  const chipEl = card.querySelector('.chip.pending');
  chipEl.textContent = result.ok ? 'ok' : 'error';
  chipEl.className = 'chip ' + (result.ok ? 'ok' : 'err');
  card.querySelector('.tc-dur').textContent = fmtDuration(elapsed);
  card.querySelector('.tc-out').textContent = result.output || '(no output)';
  if (!result.ok) card.classList.add('err');
  if (result.imageBase64) {
    const img = $('shot');
    img.src = `data:image/png;base64,${result.imageBase64}`;
    img.hidden = false;
    $('shot-empty').hidden = true;
  }
}

function addStatusLine(status, detail) {
  if (status === 'running') {
    setStatus('running');
    logLine(`<span class="t-ok">▶</span> turn started`);
    return;
  }
  setStatus('idle', status === 'done' ? 'done' : status);
  const line = document.createElement('div');
  line.className = 'statusline ' + (status === 'error' ? 'error' : status === 'done' ? 'done' : '');
  line.textContent = status === 'stopped' ? 'Stopped by user' : detail ? `${status}: ${detail}` : status;
  chat.appendChild(line);
  chat.scrollTop = chat.scrollHeight;
  logLine(
    status === 'error'
      ? `<span class="t-err">✖</span> ${escapeHtml(detail || status)}`
      : `<span class="t-ok">✔</span> ${escapeHtml(detail || status)}`
  );
  refreshSessions();
}

function updateBadge() {
  const n = $('approval-list').querySelectorAll('.approval-card').length;
  const badge = $('approval-count');
  badge.hidden = n === 0;
  badge.textContent = String(n);
  const list = $('approval-list');
  if (n === 0) {
    list.textContent = 'Nothing pending';
    list.classList.add('empty');
  }
}

function addApprovalCard(approval) {
  const list = $('approval-list');
  if (list.classList.contains('empty')) {
    list.innerHTML = '';
    list.classList.remove('empty');
  }
  const card = document.createElement('div');
  card.className = 'approval-card';
  card.innerHTML =
    `<div class="ac-tool">${escapeHtml(approval.tool)}</div>` +
    `<pre>${escapeHtml(approval.argsPreview || '{}')}</pre>` +
    `<div class="approval-actions"><button class="btn accent btn-ok">Approve</button>` +
    `<button class="btn danger btn-no">Deny</button></div>`;
  card.querySelector('.btn-ok').addEventListener('click', async () => {
    await hermes.resolveApproval(approval.id, true);
    card.remove();
    updateBadge();
  });
  card.querySelector('.btn-no').addEventListener('click', async () => {
    await hermes.resolveApproval(approval.id, false);
    card.remove();
    updateBadge();
  });
  list.prepend(card);
  updateBadge();
  logLine(`<span class="t-warn">⏸</span> approval: ${escapeHtml(approval.tool)}`);
}

async function saveSettingsQuiet(patch) {
  state.settings = await hermes.saveSettings(patch);
}

async function refreshModels() {
  const sel = $('sel-model');
  sel.innerHTML = '<option>loading…</option>';
  try {
    const models = await hermes.listModels();
    sel.innerHTML = '';
    if (!models.length) {
      sel.innerHTML = '<option value="">(none found — check Settings)</option>';
      return;
    }
    for (const m of models) {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = m;
      sel.appendChild(o);
    }
    if (state.settings.model && models.includes(state.settings.model)) {
      sel.value = state.settings.model;
    } else if (state.settings.model) {
      const o = document.createElement('option');
      o.value = state.settings.model;
      o.textContent = `${state.settings.model} (saved)`;
      sel.prepend(o);
      sel.value = state.settings.model;
    } else {
      state.settings.model = sel.value;
      void saveSettingsQuiet({ model: sel.value });
    }
  } catch (e) {
    sel.innerHTML = `<option value="">⚠ ${escapeHtml(String(e.message || e).slice(0, 60))}</option>`;
  }
}

async function refreshSessions() {
  state.sessions = await hermes.listSessions();
  const list = $('session-list');
  list.innerHTML = '';
  for (const s of state.sessions) {
    const item = document.createElement('div');
    item.className = 'session-item' + (s.id === state.activeSession ? ' active' : '');
    const d = new Date(s.updatedAt);
    item.innerHTML = `${escapeHtml(s.title || 'New session')}<small>${s.messageCount} messages · ${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>`;
    item.addEventListener('click', () => activateSession(s.id));
    list.appendChild(item);
  }
}

function clearChat() {
  chat.innerHTML = '';
  state.toolCards.clear();
}

async function activateSession(id) {
  state.activeSession = id;
  clearChat();
  const data = await hermes.loadSession(id);
  if (!data) return;
  renderHistory(data.messages);
  await refreshSessions();
}

function renderHistory(messages) {
  const cardsByCallId = new Map();
  for (const m of messages) {
    if (m.role === 'user') {
      addUserMsg(m.content);
    } else if (m.role === 'assistant') {
      addAssistantMsg(m.content, m.reasoning);
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          const entry = makeToolCard(tc.id, tc.name, 'safe');
          entry.card.querySelector('.tc-args').textContent = JSON.stringify(tc.arguments ?? {}, null, 2);
          cardsByCallId.set(tc.id, entry);
        }
      }
    } else if (m.role === 'tool') {
      const entry = cardsByCallId.get(m.toolCallId);
      if (entry) fillToolCard(entry, { ok: true, output: m.content });
    }
  }
  chat.scrollTop = chat.scrollHeight;
}

async function send() {
  const text = input.value.trim();
  if (!text || !state.activeSession || state.running) return;
  input.value = '';
  autosize();
  addUserMsg(text);
  try {
    await hermes.sendChat(state.activeSession, text);
  } catch (e) {
    toast(`✖ ${e.message || e}`, true);
    setStatus('idle', 'idle');
  }
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
}

async function newSession() {
  const meta = await hermes.newSession();
  state.activeSession = meta.id;
  clearChat();
  await refreshSessions();
}

function setSegmented(value) {
  document.querySelectorAll('#seg-autonomy .seg-btn').forEach((b) => {
    b.classList.toggle('selected', b.dataset.value === value);
  });
}

function setSwitch(on) {
  $('chk-thinking').setAttribute('aria-checked', on ? 'true' : 'false');
}

function openSettings() {
  const s = state.settings;
  $('f-ollama').value = s.ollamaUrl;
  $('f-openai').value = s.openaiBaseUrl;
  $('f-key').value = s.apiKey;
  $('f-model').value = s.model;
  $('f-temp').value = s.temperature;
  $('f-steps').value = s.maxSteps;
  $('modal-backdrop').hidden = false;
}

async function closeSettings(save) {
  $('modal-backdrop').hidden = true;
  if (!save) return;
  await saveSettingsQuiet({
    ollamaUrl: $('f-ollama').value.trim() || 'http://127.0.0.1:11434',
    openaiBaseUrl: $('f-openai').value.trim() || 'http://127.0.0.1:8080/v1',
    apiKey: $('f-key').value.trim(),
    model: $('f-model').value.trim(),
    temperature: Number($('f-temp').value) || 0.6,
    maxSteps: Math.max(1, Number($('f-steps').value) || 24),
  });
  await refreshModels();
}

function handleEvent(ev) {
  switch (ev.type) {
    case 'step':
      logLine(`— step ${ev.step}/${ev.maxSteps}`);
      break;
    case 'assistant-message':
      addAssistantMsg(ev.content, ev.reasoning);
      break;
    case 'tool-call': {
      const entry = makeToolCard(ev.call.id, ev.call.name, ev.danger);
      entry.card.querySelector('.tc-args').textContent = JSON.stringify(ev.call.arguments ?? {}, null, 2);
      break;
    }
    case 'tool-result': {
      const entry = state.toolCards.get(ev.callId);
      if (entry) fillToolCard(entry, ev.result);
      logLine(
        ev.result.ok
          ? `⚒ ${escapeHtml(ev.name)} <span class="t-ok">ok</span>`
          : `⚒ ${escapeHtml(ev.name)} <span class="t-err">err</span>`
      );
      break;
    }
    case 'approval-request':
      addApprovalCard(ev.approval);
      break;
    case 'status':
      if (ev.sessionId === state.activeSession) {
        addStatusLine(ev.status, ev.detail);
      } else if (['error', 'stopped', 'done'].includes(ev.status)) {
        refreshSessions();
      }
      break;
  }
}

function wireWindowControls() {
  $('win-min').addEventListener('click', () => hermes.minimizeWindow());
  $('win-max').addEventListener('click', () => hermes.maximizeWindow());
  $('win-close').addEventListener('click', () => hermes.closeWindow());
  $('titlebar').addEventListener('dblclick', (e) => {
    if (e.target.closest('.tb-btn')) return;
    hermes.maximizeWindow();
  });
  hermes.onMaximized((maximized) => {
    $('ic-max').hidden = maximized;
    $('ic-restore').hidden = !maximized;
  });
}

async function init() {
  state.settings = await hermes.getSettings();
  const s = state.settings;

  $('sel-provider').value = s.providerId;
  setSegmented(s.approvalMode);
  setSwitch(s.thinking);

  wireWindowControls();

  $('sel-provider').addEventListener('change', async (e) => {
    await saveSettingsQuiet({ providerId: e.target.value });
    await refreshModels();
  });
  $('sel-model').addEventListener('change', (e) => saveSettingsQuiet({ model: e.target.value }));
  $('btn-refresh-models').addEventListener('click', refreshModels);

  document.querySelectorAll('#seg-autonomy .seg-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      setSegmented(b.dataset.value);
      await saveSettingsQuiet({ approvalMode: b.dataset.value });
    });
  });

  $('chk-thinking').addEventListener('click', async () => {
    const next = $('chk-thinking').getAttribute('aria-checked') !== 'true';
    setSwitch(next);
    await saveSettingsQuiet({ thinking: next });
  });

  $('btn-send').addEventListener('click', send);
  $('btn-stop').addEventListener('click', () => hermes.stopAgent(state.activeSession));
  $('btn-new').addEventListener('click', newSession);
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-cancel').addEventListener('click', () => closeSettings(false));
  $('btn-save').addEventListener('click', () => closeSettings(true));

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('input', autosize);

  hermes.onEvent(handleEvent);

  const sessions = await hermes.listSessions();
  if (sessions.length) {
    state.activeSession = sessions[0].id;
    await activateSession(sessions[0].id);
  } else {
    await newSession();
  }
  await refreshModels();
}

init().catch((e) => {
  document.body.innerHTML = `<pre style="padding:20px;color:#ff99a4;font-family:Consolas">Init failed: ${String(e && e.stack ? e.stack : e)}</pre>`;
});
