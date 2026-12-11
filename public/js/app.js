import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit/lib/addon-fit.mjs';
import {
  FRAME_CONTROL,
  FRAME_FILE,
  FRAME_IN,
  FRAME_OUT,
  FILE_CHUNK,
  FrameDecoder,
  decodeControl,
  decodeFileFrame,
  encodeControl,
  encodeFileFrame,
  encodeFrame,
} from './frames.js';
import { api } from './api.js';

/**
 * Клиент веб-терминала. Без фреймворка: состояние — один объект, DOM перерисовывается
 * точечно. Причина не в религии: здесь важна предсказуемость жизненного цикла терминалов,
 * а не реактивность — пересозданный xterm теряет историю прокрутки.
 *
 * Главное правило клиента: вкладка — это не сессия. Закрыл вкладку — SSH жив (detached),
 * вернулся — терминал восстановлен из истории на сервере.
 */

const $ = (sel, root = document) => root.querySelector(sel);

const TERM_THEME = {
  background: '#0d1117',
  foreground: '#c9d1d9',
  cursor: '#58a6ff',
  cursorAccent: '#0d1117',
  selectionBackground: 'rgba(88,166,255,.25)',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
};

const state = {
  user: null,
  needsSetup: false,
  hosts: [],
  credentials: [],
  sessions: [],
  tabs: [],
  active: null,
  /** @type {Map<string, any>} */
  contexts: new Map(),
  device: localStorage.getItem('wssh.device') || makeDeviceKey(),
  saveTimer: null,
};

if (!localStorage.getItem('wssh.device')) localStorage.setItem('wssh.device', state.device);

function makeDeviceKey() {
  // Телефон и ноутбук не должны перетягивать друг у друга раскладку: ключ устройства
  // живёт в localStorage и переезжает только вместе с профилем браузера.
  const rnd = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(rnd, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), 3800);
  setTimeout(() => el.remove(), 4400);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function statusLabel(status) {
  return (
    {
      active: 'подключено',
      starting: 'подключается',
      detached: 'в фоне',
      exited: 'завершено',
      lost: 'потеряно',
      connecting: 'соединение',
      reconnecting: 'переподключение',
    }[status] || status
  );
}

function statusClass(status) {
  if (status === 'active') return 'alive';
  if (status === 'detached' || status === 'connecting' || status === 'reconnecting' || status === 'starting') return 'detached';
  if (status === 'lost') return 'lost';
  return 'idle';
}

// ── Авторизация ─────────────────────────────────────────────────────────────────────

async function boot() {
  bindStaticHandlers();
  try {
    const auth = await api.authState();
    state.needsSetup = auth.needsSetup;
    if (!auth.authenticated) return showAuth();
    state.user = { login: auth.login };
    return enterApp();
  } catch (err) {
    showAuth(`сервис недоступен: ${err.message}`);
  }
}

function showAuth(notice) {
  $('#app').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  const setup = state.needsSetup;
  $('#auth-title').textContent = setup ? 'Первый запуск' : 'Вход';
  $('#auth-sub').textContent = setup
    ? 'В базе нет ни одного пользователя. Создай владельца — после этого регистрация закрывается.'
    : 'Веб-терминал с сессиями, которые переживают перезапуск сервиса.';
  $('#auth-submit').textContent = setup ? 'Создать владельца' : 'Войти';
  $('#auth-notice').textContent = notice || '';
  $('#auth-notice').classList.toggle('hidden', !notice);
}

async function submitAuth(event) {
  event.preventDefault();
  const login = $('#auth-login').value.trim();
  const password = $('#auth-password').value;
  $('#auth-error').textContent = '';
  try {
    if (state.needsSetup) await api.register(login, password);
    else await api.login(login, password);
    const auth = await api.authState();
    state.user = { login: auth.login };
    await enterApp();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
}

async function enterApp() {
  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
  try {
    await reloadAll();
    await restoreLayout();
  } catch (err) {
    if (err.status === 401) {
      state.user = null;
      return showAuth('сессия истекла — войди заново');
    }
    toast(err.message, 'error');
  }
  renderAll();
  // Раскладка восстановлена — активная вкладка должна не просто «быть», а подключиться:
  // иначе после F5 видно имя сессии и пустой экран.
  if (state.active) activate(state.active);
}

async function logout() {
  for (const ctx of state.contexts.values()) closeContext(ctx, { kill: false });
  state.contexts.clear();
  state.tabs = [];
  state.active = null;
  await api.logout().catch(() => {});
  state.user = null;
  showAuth();
}

// ── Данные ──────────────────────────────────────────────────────────────────────────

async function reloadAll() {
  const [hosts, credentials, sessions] = await Promise.all([api.hosts(), api.credentials(), api.sessions()]);
  state.hosts = hosts;
  state.credentials = credentials;
  state.sessions = sessions;
}

async function restoreLayout() {
  try {
    const saved = await api.getState(state.device);
    const data = saved.data || {};
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    // Только те, к чему можно подключиться: иначе F5 после удаления сессии запускает
    // бесконечный reconnect к мёртвому сокету.
    state.tabs = (data.tabs || []).filter((id) => isOpenable(byId.get(id)));
    state.active = state.tabs.includes(data.active) ? data.active : state.tabs[0] || null;
  } catch {
    state.tabs = [];
    state.active = null;
  }
}

function persistLayout() {
  // Дебаунс: переключение вкладок — частое действие, а запись в БД — fsync.
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    api.putState(state.device, { tabs: state.tabs, active: state.active }).catch(() => {});
  }, 400);
}

// ── Отрисовка ───────────────────────────────────────────────────────────────────────

function renderAll() {
  renderRail();
  renderTabs();
  renderStatus();
  $('#btn-logout').title = `Выйти (${state.user?.login || ''})`;
}

function sessionById(id) {
  return state.sessions.find((s) => s.id === id) || null;
}

function isOpenable(s) {
  return Boolean(s) && s.status !== 'exited' && s.status !== 'lost';
}

function renderRail() {
  const sessionsBox = $('#list-sessions');
  sessionsBox.replaceChildren();
  const visible = state.sessions.filter((s) => s.status !== 'exited');
  if (visible.length === 0) {
    sessionsBox.append(emptyNote('Сессий нет: выбери хост ниже.'));
  }
  for (const s of visible) {
    const ctx = state.contexts.get(s.id);
    const status = ctx?.status || s.status;
    const row = document.createElement('div');
    row.className = 'rail-item' + (s.id === state.active ? ' active' : '');
    row.title = `${s.hostLabel || ''} ${s.title} — ${statusLabel(status)}`;

    const dot = document.createElement('i');
    dot.className = `dot ${statusClass(status)}`;
    row.append(dot);

    const name = document.createElement('span');
    name.className = 'rail-name';
    name.textContent = s.title;
    row.append(name);

    const kill = document.createElement('button');
    kill.className = 'rail-kill';
    kill.title = 'Завершить сессию (SSH закроется)';
    kill.textContent = '⏻';
    kill.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (!confirm(`Завершить сессию «${s.title}»? Канал SSH будет закрыт.`)) return;
      await api.killSession(s.id).catch((e) => toast(e.message, 'error'));
      removeTab(s.id);
      await reloadAll();
      renderAll();
    });
    row.append(kill);

    row.addEventListener('click', () => openTab(s.id));
    sessionsBox.append(row);
  }

  const hostsBox = $('#list-hosts');
  hostsBox.replaceChildren();
  if (state.hosts.length === 0) {
    hostsBox.append(emptyNote('Хостов нет — добавь в настройках (⚙).'));
  }
  for (const h of state.hosts) {
    const row = document.createElement('div');
    row.className = 'rail-item';
    row.title = `${h.username}@${h.host}:${h.port}`;
    const dot = document.createElement('i');
    dot.className = 'dot idle';
    row.append(dot);
    const name = document.createElement('span');
    name.className = 'rail-name';
    name.textContent = h.label;
    row.append(name);
    const meta = document.createElement('span');
    meta.className = 'rail-meta';
    meta.textContent = h.credential_id ? 'ключ' : 'порт ' + h.port;
    row.append(meta);
    row.addEventListener('click', () => createSessionFor(h));
    hostsBox.append(row);
  }
}

function emptyNote(text) {
  const el = document.createElement('div');
  el.className = 'rail-empty';
  el.textContent = text;
  return el;
}

function renderTabs() {
  const box = $('#tabs');
  box.replaceChildren();
  for (const id of state.tabs) {
    const s = sessionById(id);
    if (!s) continue;
    const ctx = state.contexts.get(id);
    const status = ctx?.status || s.status;
    const tab = document.createElement('div');
    tab.className = 'tab' + (id === state.active ? ' active' : '');
    const dot = document.createElement('i');
    dot.className = `dot ${statusClass(status)}`;
    tab.append(dot);
    const label = document.createElement('span');
    label.textContent = s.title;
    tab.append(label);
    const close = document.createElement('span');
    close.className = 'close';
    close.textContent = '✕';
    close.title = 'Закрыть вкладку — сессия останется жить на сервере';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      detachTab(id);
    });
    tab.append(close);
    tab.addEventListener('click', () => activate(id));
    box.append(tab);
  }

  const add = document.createElement('button');
  add.className = 'tab add';
  add.textContent = '+';
  add.title = 'Хосты и креды';
  add.addEventListener('click', openSettings);
  box.append(add);
}

function renderStatus() {
  const s = state.active ? sessionById(state.active) : null;
  const ctx = state.active ? state.contexts.get(state.active) : null;
  const status = ctx?.status || s?.status || 'idle';

  $('#conn-text').textContent = statusLabel(status);
  $('#conn-dot').className = `dot ${statusClass(status)}`;
  const statusDot = $('#conn-dot-status');
  if (statusDot) statusDot.className = `dot ${statusClass(status)}`;
  // Метка хоста уже входит в заголовок («prod #2»), дублировать её в статус-баре незачем.
  $('#status-host').textContent = s
    ? s.hostLabel && !s.title.startsWith(s.hostLabel)
      ? `${s.hostLabel} · ${s.title}`
      : s.title
    : '—';
  $('#status-size').textContent = ctx ? `${ctx.term.cols}×${ctx.term.rows}` : '—';
  // Не «seq» воркера: клиент знает только, до какого чанка он восстановил историю.
  // Показывать счётчик живого потока здесь было бы враньём — кадры его не несут.
  $('#status-seq').textContent = ctx ? `hist ${ctx.historySeq}` : '—';
  $('#status-mode').textContent = ctx?.term ? 'UTF-8' : '—';
}

// ── Терминалы ───────────────────────────────────────────────────────────────────────

function terminalFor(id) {
  const existing = state.contexts.get(id);
  if (existing) return existing;

  const pane = document.createElement('div');
  pane.className = 'term-pane';
  pane.dataset.session = id;
  $('#terminals').append(pane);

  const term = new Terminal({
    theme: TERM_THEME,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 12.5,
    lineHeight: 1.45,
    cursorBlink: true,
    scrollback: 5000,
    convertEol: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);

  const ctx = {
    id,
    pane,
    term,
    fit,
    ws: null,
    status: 'connecting',
    lastSeq: 0,
    historySeq: 0,
    retries: 0,
    detachedByUser: false,
    reconnectTimer: null,
    exited: false,
  };
  state.contexts.set(id, ctx);

  term.onData((data) => {
    if (ctx.ws && ctx.ws.readyState === WebSocket.OPEN) {
      ctx.ws.send(encodeFrame(FRAME_IN, new TextEncoder().encode(data)));
    }
  });

  term.onResize(({ cols, rows }) => {
    sendResize(ctx, cols, rows);
  });

  return ctx;
}

function sendResize(ctx, cols = ctx.term.cols, rows = ctx.term.rows) {
  if (ctx.ws && ctx.ws.readyState === WebSocket.OPEN) {
    ctx.ws.send(encodeControl({ t: 'resize', rows, cols }));
  }
}

function setCtxStatus(ctx, status) {
  ctx.status = status;
  const s = sessionById(ctx.id);
  if (s) s.status = status === 'connecting' ? s.status : status;
  renderRail();
  renderTabs();
  renderStatus();
}

/**
 * Подключение к воркеру. История запрашивается из БД до открытия сокета: так после
 * перезагрузки страницы на экране оказывается всё, что сервер успел записать, а живой
 * поток начинается с ровно того места, где кончилась история.
 */
async function connect(ctx) {
  if (ctx.connecting || ctx.ws) return;
  ctx.connecting = true;
  setCtxStatus(ctx, ctx.retries > 0 ? 'reconnecting' : 'connecting');
  let from = 0;
  try {
    const { chunks } = await api.scrollback(ctx.id, 0, 5000);
    ctx.term.reset();
    for (const chunk of chunks) {
      ctx.term.write(base64ToBytes(chunk.data));
      from = chunk.seq;
    }
    ctx.lastSeq = from;
    ctx.historySeq = from;
  } catch (err) {
    ctx.term.writeln(`\r\n\x1b[31m[история недоступна: ${err.message}]\x1b[0m`);
  }

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/session/${encodeURIComponent(ctx.id)}`);
  ws.binaryType = 'arraybuffer';
  ctx.ws = ws;
  ctx.connecting = false;
  const decoder = new FrameDecoder();

  ws.addEventListener('open', () => {
    ws.send(encodeControl({ t: 'attach', from }));
    sendResize(ctx);
  });

  ws.addEventListener('message', (event) => {
    const bytes = new Uint8Array(event.data);
    let frames;
    try {
      frames = decoder.push(bytes);
    } catch (err) {
      ctx.term.writeln(`\r\n\x1b[31m[повреждённый кадр: ${err.message}]\x1b[0m`);
      ws.close();
      return;
    }
    for (const frame of frames) {
      if (frame.type === FRAME_OUT) {
        ctx.term.write(frame.payload);
      } else if (frame.type === FRAME_CONTROL) {
        handleControl(ctx, decodeControl(frame));
      }
    }
  });

  ws.addEventListener('close', () => {
    ctx.ws = null;
    if (ctx.detachedByUser || ctx.exited) return;
    scheduleReconnect(ctx);
  });

  ws.addEventListener('error', () => {
    /* close придёт следом; повтор — там же */
  });
}

function handleControl(ctx, msg) {
  switch (msg.t) {
    case 'hello':
      ctx.lastSeq = Math.max(ctx.lastSeq, msg.lastSeq || 0);
      if (msg.status === 'exited' || msg.status === 'lost') {
        ctx.exited = true;
        setCtxStatus(ctx, msg.status);
      }
      break;
    case 'attached':
      ctx.retries = 0;
      setCtxStatus(ctx, 'active');
      // fit() прошёл до открытия сокета — актуальные размеры отправляем здесь,
      // иначе удалённый pty остаётся 80×24 и переносит строки не там.
      sendResize(ctx);
      renderStatus();
      break;
    case 'status':
      if (msg.status === 'exited' || msg.status === 'lost') ctx.exited = true;
      setCtxStatus(ctx, msg.status);
      break;
    case 'exit':
      ctx.exited = true;
      setCtxStatus(ctx, 'exited');
      ctx.term.writeln(`\r\n\x1b[2m[сессия завершена${msg.code !== null ? `, код ${msg.code}` : ''}]\x1b[0m`);
      break;
    case 'error':
      ctx.term.writeln(`\r\n\x1b[31m[${msg.message}]\x1b[0m`);
      break;
    default:
      break;
  }
}

const MAX_RECONNECT = 8;

function scheduleReconnect(ctx) {
  if (ctx.reconnectTimer) return;
  ctx.retries += 1;
  if (ctx.retries > MAX_RECONNECT) {
    ctx.exited = true;
    setCtxStatus(ctx, 'lost');
    ctx.term.writeln('\r\n\x1b[31m[соединение не восстановилось — сессия помечена потерянной]\x1b[0m');
    return;
  }
  const delay = Math.min(1000 * 2 ** (ctx.retries - 1), 15000);
  setCtxStatus(ctx, 'reconnecting');
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null;
    connect(ctx).catch(() => scheduleReconnect(ctx));
  }, delay);
}

function closeContext(ctx, { kill }) {
  clearTimeout(ctx.reconnectTimer);
  ctx.detachedByUser = true;
  if (ctx.ws) {
    try {
      ctx.ws.send(encodeControl({ t: 'detach' }));
    } catch {
      /* сокет мог уже закрыться */
    }
    ctx.ws.close();
    ctx.ws = null;
  }
  if (kill) ctx.term.dispose();
}

async function openTab(id) {
  const s = sessionById(id);
  if (!s) return;
  if (s.status === 'lost' || s.status === 'exited') {
    const again = confirm(`Сессия «${s.title}» ${s.status === 'lost' ? 'потеряна (соединение не пережило перезапуск)' : 'завершена'}. Открыть новую к этому хосту?`);
    if (again && s.hostId) {
      const host = state.hosts.find((h) => h.id === s.hostId);
      if (host) return createSessionFor(host);
    }
    return;
  }
  if (!state.tabs.includes(id)) state.tabs.push(id);
  activate(id);
}

function activate(id) {
  const s = sessionById(id);
  if (s && !isOpenable(s)) {
    toast(`Сессия «${s.title}» ${s.status === 'lost' ? 'потеряна' : 'завершена'} — открой новую к этому хосту`, 'error');
    return;
  }
  state.active = id;
  const ctx = terminalFor(id);
  for (const [key, other] of state.contexts) {
    other.pane.classList.toggle('visible', key === id);
  }
  ctx.pane.classList.add('visible');
  requestAnimationFrame(() => {
    try {
      ctx.fit.fit();
    } catch {
      /* панель могла быть скрыта */
    }
    ctx.term.focus();
  });
  if (!ctx.ws && !ctx.exited) connect(ctx).catch(() => scheduleReconnect(ctx));
  renderAll();
  persistLayout();
}

function detachTab(id) {
  const ctx = state.contexts.get(id);
  if (ctx) {
    closeContext(ctx, { kill: true });
    state.contexts.delete(id);
    ctx.pane.remove();
  }
  state.tabs = state.tabs.filter((t) => t !== id);
  if (state.active === id) state.active = state.tabs[state.tabs.length - 1] || null;
  if (state.active) activate(state.active);
  else {
    for (const pane of document.querySelectorAll('.term-pane')) pane.classList.remove('visible');
    renderAll();
  }
  persistLayout();
  toast('Вкладка закрыта, сессия живёт на сервере — вернуться можно из списка слева');
}

function removeTab(id) {
  const ctx = state.contexts.get(id);
  if (ctx) {
    closeContext(ctx, { kill: true });
    state.contexts.delete(id);
    ctx.pane.remove();
  }
  state.tabs = state.tabs.filter((t) => t !== id);
  if (state.active === id) state.active = state.tabs[state.tabs.length - 1] || null;
  persistLayout();
}

async function createSessionFor(host) {
  const term = state.contexts.get(state.active)?.term;
  const rows = term?.rows ?? 24;
  const cols = term?.cols ?? 80;
  try {
    const { id } = await api.createSession({ hostId: host.id, rows, cols });
    await reloadAll();
    state.tabs.push(id);
    activate(id);
  } catch (err) {
    toast(`Не удалось открыть сессию: ${err.message}`, 'error');
  }
}

// ── Файлы: SFTP через воркер сессии ─────────────────────────────────────────────────
// Второго SSH-соединения нет: канал файлов идёт через тот же воркер, что держит терминал.
// Поэтому загрузка фото с телефона не требует ни повторного пароля, ни отдельного хоста,
// а перезапуск веб-слоя её не рвёт.
//
// Протокол — кадры FRAME_FILE с номером запроса: на каждый кусок клиент ждёт fs.ack.
// Это и есть бэкпрешер: без него телефон залил бы в память воркера весь файл целиком,
// а «загрузка идёт» висела бы над уже принятыми байтами.

const files = {
  sessionId: null,
  ws: null,
  path: null,
  entries: [],
  nextId: 1,
  /** @type {Map<number, {onFile?: (data: Uint8Array) => void, resolve: (v: any) => void, reject: (e: Error) => void}>} */
  pending: new Map(),
  upload: null,
  previewUrl: null,
};

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i;
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;

function joinRemote(dir, name) {
  return `${(dir || '/').replace(/\/+$/, '')}/${name}`;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ'];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i > 0 && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

function formatDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

function filesSocket() {
  if (files.ws && files.ws.readyState === WebSocket.OPEN) return Promise.resolve(files.ws);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(
    `${proto}://${location.host}/ws/session/${encodeURIComponent(files.sessionId)}?role=files`,
  );
  ws.binaryType = 'arraybuffer';
  files.ws = ws;
  const decoder = new FrameDecoder();

  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error('канал файлов не открылся')), { once: true });
  });

  ws.addEventListener('message', (event) => {
    let frames;
    try {
      frames = decoder.push(new Uint8Array(event.data));
    } catch (err) {
      toast(`файловый канал: ${err.message}`, 'error');
      ws.close();
      return;
    }
    for (const frame of frames) {
      if (frame.type === FRAME_FILE) {
        const { id, data } = decodeFileFrame(frame);
        files.pending.get(id)?.onFile?.(data);
      } else if (frame.type === FRAME_CONTROL) {
        filesControl(decodeControl(frame));
      }
    }
  });

  ws.addEventListener('close', () => {
    files.ws = null;
    for (const req of files.pending.values()) req.reject(new Error('канал файлов закрыт'));
    files.pending.clear();
  });

  return opened;
}

function filesControl(msg) {
  const up = files.upload;
  if (up && msg.id === up.id) {
    if (msg.t === 'fs.ack') {
      up.acked = msg.received;
      if (up.target !== null && up.acked >= up.target) {
        const done = up.resolveAck;
        up.target = null;
        up.resolveAck = null;
        done?.();
      }
      return;
    }
    if (msg.t === 'fs.ok') return up.openResolve?.();
    if (msg.t === 'fs.done') return up.doneResolve?.(msg);
    if (msg.t === 'fs.error') {
      const err = new Error(msg.message);
      up.openReject?.(err);
      up.doneReject?.(err);
      return;
    }
  }

  const req = files.pending.get(msg.id);
  if (!req) return;
  if (msg.t === 'fs.error') req.reject(new Error(msg.message));
  else if (msg.t === 'fs.entries' || msg.t === 'fs.ok' || msg.t === 'fs.done') req.resolve(msg);
}

function filesCall(msg, onFile) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      files.pending.delete(msg.id);
      reject(new Error('таймаут: сервер не ответил'));
    }, 20000);
    files.pending.set(msg.id, {
      onFile,
      resolve: (v) => {
        clearTimeout(timer);
        files.pending.delete(msg.id);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        files.pending.delete(msg.id);
        reject(e);
      },
    });
    files.ws.send(encodeControl(msg));
  });
}

async function openFiles() {
  const s = state.active ? sessionById(state.active) : null;
  if (!s) {
    toast('Сначала открой консоль: файлы ходят через её SSH-соединение', 'error');
    return;
  }
  if (files.sessionId !== s.id) files.path = null;
  files.sessionId = s.id;
  $('#files-host').textContent = s.hostLabel || s.title;
  $('#files').classList.remove('hidden');
  $('#files-list').replaceChildren(emptyNote('Загружаю список…'));
  try {
    await filesSocket();
    await filesList(files.path ?? '.');
  } catch (err) {
    toast(`Файлы: ${err.message}`, 'error');
  }
}

function closeFiles() {
  $('#files').classList.add('hidden');
  if (files.ws) {
    try {
      files.ws.close();
    } catch {
      /* уже закрыт */
    }
    files.ws = null;
  }
  files.sessionId = null;
  files.upload = null;
  files.pending.clear();
}

async function filesList(path) {
  await filesSocket();
  const res = await filesCall({ t: 'fs.list', id: files.nextId++, path: path ?? '.' });
  files.path = res.path;
  files.entries = res.entries;
  renderFiles();
}

function renderFiles() {
  const pathBox = $('#files-path');
  pathBox.replaceChildren();
  const parts = (files.path || '/').split('/').filter(Boolean);
  // Корень — символом, а не «/»: иначе с разделителем получается «/ / home / dev».
  const crumbs = [{ label: '⌂', path: '/' }];
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      pathBox.append(sep);
    }
    const btn = document.createElement('button');
    btn.className = 'crumb';
    btn.textContent = crumb.label;
    btn.title = crumb.path;
    btn.addEventListener('click', () => filesList(crumb.path).catch((e) => toast(e.message, 'error')));
    pathBox.append(btn);
  });

  const box = $('#files-list');
  box.replaceChildren();
  if (files.entries.length === 0) {
    box.append(emptyNote('Пусто. Можно загрузить файл или снять фото.'));
    return;
  }

  for (const entry of files.entries) {
    const full = joinRemote(files.path || '/', entry.name);
    const row = document.createElement('div');
    row.className = 'file-row';

    const icon = document.createElement('span');
    icon.className = 'file-icon';
    icon.textContent = entry.dir ? '📁' : IMAGE_RE.test(entry.name) ? '🖼' : '📄';
    row.append(icon);

    const name = document.createElement('button');
    name.className = 'file-name';
    name.textContent = entry.name;
    name.title = full;
    name.addEventListener('click', () => {
      if (entry.dir) filesList(full).catch((e) => toast(e.message, 'error'));
      else if (IMAGE_RE.test(entry.name)) previewImage(full, entry.name).catch((e) => toast(e.message, 'error'));
      else downloadFile(full, entry.name).catch((e) => toast(e.message, 'error'));
    });
    row.append(name);

    const meta = document.createElement('span');
    meta.className = 'file-meta';
    meta.textContent = entry.dir ? '' : `${formatBytes(entry.size)} · ${formatDate(entry.mtime)}`;
    row.append(meta);

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    if (!entry.dir && IMAGE_RE.test(entry.name)) {
      const eye = document.createElement('button');
      eye.className = 'icon-btn';
      eye.title = 'Посмотреть';
      eye.textContent = '👁';
      eye.addEventListener('click', (event) => {
        event.stopPropagation();
        previewImage(full, entry.name).catch((e) => toast(e.message, 'error'));
      });
      actions.append(eye);
    }

    if (!entry.dir) {
      const dl = document.createElement('button');
      dl.className = 'icon-btn';
      dl.title = 'Скачать на устройство';
      dl.textContent = '⤓';
      dl.addEventListener('click', (event) => {
        event.stopPropagation();
        downloadFile(full, entry.name).catch((e) => toast(e.message, 'error'));
      });
      actions.append(dl);
    }

    const ren = document.createElement('button');
    ren.className = 'icon-btn';
    ren.title = 'Переименовать';
    ren.textContent = '✎';
    ren.addEventListener('click', async (event) => {
      event.stopPropagation();
      const next = prompt(`Новое имя для «${entry.name}»`, entry.name);
      if (!next || next === entry.name) return;
      if (next.includes('/')) {
        toast('Имя не должно содержать «/»', 'error');
        return;
      }
      try {
        await filesCall({ t: 'fs.rename', id: files.nextId++, from: full, to: joinRemote(files.path, next) });
        await filesList(files.path);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    actions.append(ren);

    const del = document.createElement('button');
    del.className = 'icon-btn danger';
    del.title = 'Удалить';
    del.textContent = '✕';
    del.addEventListener('click', async (event) => {
      event.stopPropagation();
      const extra = entry.dir ? ' Каталог удаляется, только если пуст.' : '';
      if (!confirm(`Удалить «${entry.name}»?${extra}`)) return;
      try {
        await filesCall({ t: 'fs.delete', id: files.nextId++, path: full });
        await filesList(files.path);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    actions.append(del);
    row.append(actions);
    box.append(row);
  }
}

function filesUp() {
  if (!files.path) return;
  const parent = files.path.replace(/\/[^/]+$/, '') || '/';
  filesList(parent).catch((e) => toast(e.message, 'error'));
}

async function filesMkdir() {
  const name = prompt('Имя новой папки');
  if (!name) return;
  if (name.includes('/')) {
    toast('Имя не должно содержать «/»', 'error');
    return;
  }
  try {
    await filesCall({ t: 'fs.mkdir', id: files.nextId++, path: joinRemote(files.path, name) });
    await filesList(files.path);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function fetchRemote(path) {
  await filesSocket();
  const id = files.nextId++;
  const parts = [];
  let total = 0;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      files.pending.delete(id);
      reject(new Error('таймаут: сервер не ответил'));
    }, 60000);
    const fail = (err) => {
      clearTimeout(timer);
      files.pending.delete(id);
      reject(err);
    };
    files.pending.set(id, {
      onFile: (data) => {
        total += data.length;
        if (total > MAX_PREVIEW_BYTES) {
          fail(new Error('файл больше 64 МиБ — скачивай кнопкой ⤓'));
          return;
        }
        parts.push(data);
      },
      resolve: () => {
        clearTimeout(timer);
        files.pending.delete(id);
        resolve(new Blob(parts));
      },
      reject: fail,
    });
    files.ws.send(encodeControl({ t: 'fs.download', id, path }));
  });
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadFile(path, name) {
  const blob = await fetchRemote(path);
  saveBlob(blob, name);
  toast(`Скачивается: ${name}`);
}

async function previewImage(path, name) {
  toast(`Открываю «${name}»…`);
  const blob = await fetchRemote(path);
  if (files.previewUrl) URL.revokeObjectURL(files.previewUrl);
  files.previewUrl = URL.createObjectURL(blob);
  $('#preview-name').textContent = name;
  const body = $('#preview-body');
  body.replaceChildren();
  const img = document.createElement('img');
  img.src = files.previewUrl;
  img.alt = name;
  body.append(img);
  $('#preview').classList.remove('hidden');
}

function closePreview() {
  $('#preview').classList.add('hidden');
  $('#preview-body').replaceChildren();
  if (files.previewUrl) {
    URL.revokeObjectURL(files.previewUrl);
    files.previewUrl = null;
  }
}

function showProgress(text) {
  const el = $('#files-progress');
  el.textContent = text;
  el.classList.remove('hidden');
}

function hideProgress() {
  const el = $('#files-progress');
  el.textContent = '';
  el.classList.add('hidden');
}

async function uploadFiles(list) {
  const items = Array.from(list || []);
  if (items.length === 0) return;
  if (!files.ws || !files.path) {
    toast('Сначала открой папку назначения', 'error');
    return;
  }
  let done = 0;
  for (const file of items) {
    // Перезапись не молчаливая: камера часто выдаёт одинаковые имена, и молча затереть
    // прошлое фото — неприятный сюрприз, который замечают уже на другом конце провода.
    const exists = files.entries.some((e) => !e.dir && e.name === file.name);
    if (exists && !confirm(`«${file.name}» уже есть в этой папке. Перезаписать?`)) continue;
    try {
      await uploadOne(file);
      done += 1;
    } catch (err) {
      toast(`«${file.name}»: ${err.message}`, 'error');
      files.upload = null;
    }
  }
  hideProgress();
  const target = files.path;
  await filesList(target).catch(() => {});
  if (done > 0) toast(`Загружено: ${done} → ${target}`);
}

async function uploadOne(file) {
  const id = files.nextId++;
  const path = joinRemote(files.path, file.name);
  const up = {
    id,
    name: file.name,
    size: file.size,
    acked: 0,
    target: null,
    resolveAck: null,
    openResolve: null,
    openReject: null,
    doneResolve: null,
    doneReject: null,
  };
  files.upload = up;

  const opened = new Promise((resolve, reject) => {
    up.openResolve = resolve;
    up.openReject = reject;
  });
  const finished = new Promise((resolve, reject) => {
    up.doneResolve = resolve;
    up.doneReject = reject;
  });

  files.ws.send(encodeControl({ t: 'fs.upload', id, path, size: file.size }));
  await opened;
  showProgress(`0 % · ${file.name}`);

  let sent = 0;
  for (let off = 0; off < file.size; off += FILE_CHUNK) {
    const bytes = new Uint8Array(await file.slice(off, off + FILE_CHUNK).arrayBuffer());
    if (bytes.length === 0) break;
    sent += bytes.length;
    const ack = new Promise((resolve) => {
      up.target = sent;
      up.resolveAck = resolve;
    });
    files.ws.send(encodeFileFrame(id, bytes));
    await ack;
    const percent = Math.min(100, Math.round((sent / Math.max(1, file.size)) * 100));
    showProgress(`${percent} % · ${file.name}`);
  }

  files.ws.send(encodeControl({ t: 'fs.uploadEnd', id }));
  await finished;
}

// ── Настройки: хосты и креды ────────────────────────────────────────────────────────

function openSettings() {
  $('#settings').classList.remove('hidden');
  renderSettings();
}

function closeSettings() {
  $('#settings').classList.add('hidden');
}

function renderSettings() {
  const credSelect = $('#host-credential');
  credSelect.replaceChildren();
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '— без кредов (спросит сервер) —';
  credSelect.append(none);
  for (const c of state.credentials) {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = `${c.label} (${c.kind === 'key' ? 'ключ' : 'пароль'})`;
    credSelect.append(opt);
  }

  const credList = $('#cred-list');
  credList.replaceChildren();
  if (state.credentials.length === 0) credList.append(emptyNote('Кредов нет.'));
  for (const c of state.credentials) {
    const row = document.createElement('div');
    row.className = 'list-row';
    const name = document.createElement('span');
    name.textContent = `${c.label} · ${c.kind === 'key' ? 'ключ' : 'пароль'}`;
    row.append(name);
    const del = document.createElement('button');
    del.className = 'link-danger';
    del.textContent = 'удалить';
    del.addEventListener('click', async () => {
      if (!confirm(`Удалить кред «${c.label}»? Хосты, которые им пользовались, останутся без кредов.`)) return;
      await api.deleteCredential(c.id).catch((e) => toast(e.message, 'error'));
      await reloadAll();
      renderSettings();
      renderRail();
    });
    row.append(del);
    credList.append(row);
  }

  const hostList = $('#host-list');
  hostList.replaceChildren();
  if (state.hosts.length === 0) hostList.append(emptyNote('Хостов нет.'));
  for (const h of state.hosts) {
    const row = document.createElement('div');
    row.className = 'list-row';
    const name = document.createElement('span');
    name.textContent = `${h.label} — ${h.username}@${h.host}:${h.port}`;
    row.append(name);
    const del = document.createElement('button');
    del.className = 'link-danger';
    del.textContent = 'удалить';
    del.addEventListener('click', async () => {
      if (!confirm(`Удалить хост «${h.label}»?`)) return;
      await api.deleteHost(h.id).catch((e) => toast(e.message, 'error'));
      await reloadAll();
      renderSettings();
      renderRail();
    });
    row.append(del);
    hostList.append(row);
  }
}

async function submitHost(event) {
  event.preventDefault();
  const payload = {
    label: $('#host-label').value.trim(),
    host: $('#host-address').value.trim(),
    port: Number($('#host-port').value) || 22,
    username: $('#host-user').value.trim(),
    credentialId: $('#host-credential').value || undefined,
    note: $('#host-note').value.trim() || undefined,
  };
  if (!payload.label || !payload.host || !payload.username) {
    toast('Нужны метка, адрес и пользователь', 'error');
    return;
  }
  try {
    await api.addHost(payload);
    $('#form-host').reset();
    await reloadAll();
    renderSettings();
    renderRail();
    toast(`Хост «${payload.label}» добавлен`);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function submitCredential(event) {
  event.preventDefault();
  const kind = $('#cred-kind').value;
  const payload = {
    label: $('#cred-label').value.trim(),
    kind,
    secret: $('#cred-secret').value,
    passphrase: kind === 'key' ? $('#cred-passphrase').value || undefined : undefined,
  };
  if (!payload.label || !payload.secret) {
    toast('Нужны метка и секрет', 'error');
    return;
  }
  try {
    await api.addCredential(payload);
    $('#form-credential').reset();
    await reloadAll();
    renderSettings();
    toast('Кред сохранён (шифрование на сервере, обратно не отдаётся)');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ── Обвязка интерфейса ──────────────────────────────────────────────────────────────

function bindStaticHandlers() {
  $('#form-auth').addEventListener('submit', submitAuth);
  $('#btn-logout').addEventListener('click', logout);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-close-settings').addEventListener('click', closeSettings);
  $('#form-host').addEventListener('submit', submitHost);
  $('#form-credential').addEventListener('submit', submitCredential);

  $('#btn-files').addEventListener('click', openFiles);
  $('#btn-close-files').addEventListener('click', closeFiles);
  $('#btn-close-preview').addEventListener('click', closePreview);
  $('#files-up').addEventListener('click', filesUp);
  $('#files-refresh').addEventListener('click', () => filesList(files.path).catch((e) => toast(e.message, 'error')));
  $('#files-mkdir').addEventListener('click', filesMkdir);
  // Три разных input: capture открывает камеру, accept=image/* без capture — галерею,
  // без accept — любой файл. Один элемент так себя не ведёт ни на iOS, ни на Android.
  $('#files-camera').addEventListener('click', () => $('#input-camera').click());
  $('#files-gallery').addEventListener('click', () => $('#input-gallery').click());
  $('#files-any').addEventListener('click', () => $('#input-any').click());
  for (const selector of ['#input-camera', '#input-gallery', '#input-any']) {
    const input = $(selector);
    input.addEventListener('change', () => {
      // Снимок FileList до сброса value: список живой, и `input.value = ''` его опустошает.
      // Без копии загрузка молча ничего не делает.
      const picked = Array.from(input.files || []);
      input.value = '';
      uploadFiles(picked).catch((e) => toast(e.message, 'error'));
    });
  }

  const rail = $('#rail');
  const scrim = $('#scrim');
  const toggleRail = () => {
    rail.classList.toggle('open');
    scrim.classList.toggle('visible');
  };
  $('#btn-rail').addEventListener('click', toggleRail);
  scrim.addEventListener('click', toggleRail);

  $('#btn-new').addEventListener('click', () => {
    if (state.hosts.length === 0) openSettings();
    else toast('Выбери хост в списке слева — откроется новая консоль');
  });

  // Клавиши, которых нет на мобильной клавиатуре. Шлём готовые байты, а не
  // «нажимаем Ctrl»: предсказуемо и работает одинаково на iOS и Android.
  for (const btn of document.querySelectorAll('#keybar button')) {
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      const ctx = state.active ? state.contexts.get(state.active) : null;
      if (!ctx || !ctx.ws || ctx.ws.readyState !== WebSocket.OPEN) return;
      const seq = JSON.parse(btn.dataset.seq);
      ctx.ws.send(encodeFrame(FRAME_IN, new TextEncoder().encode(seq)));
      ctx.term.focus();
    });
  }

  window.addEventListener('resize', () => {
    const ctx = state.active ? state.contexts.get(state.active) : null;
    if (ctx) {
      try {
        ctx.fit.fit();
        renderStatus();
      } catch {
        /* игнорируем: панель может быть в процессе перестроения */
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('#preview').classList.contains('hidden')) return closePreview();
    if (!$('#files').classList.contains('hidden')) return closeFiles();
    if (!$('#settings').classList.contains('hidden')) closeSettings();
  });
}

boot();
