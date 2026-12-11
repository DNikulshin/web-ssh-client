import net from 'node:net';
import { unlinkSync, existsSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { Client } from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { createVault } from '../vault.ts';
import { openAndMigrate, getRow, now } from '../db/index.ts';
import { config, ensureDirs } from '../config.ts';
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
  encodeFrame,
  type Control,
  type FsEntry,
  type SessionStatus,
} from '../proto/frames.ts';

// Umask до создания любых файлов: БД, мастер-ключ и сокеты не должны быть доступны соседям.
process.umask(0o077);

/**
 * Воркер одной сессии: отдельный процесс, который держит SSH-соединение и переживает
 * перезапуск веб-слоя и хаба. Смерть веб-слоя не должна рвать терминал — поэтому SSH живёт
 * здесь, а не в HTTP-сервере, и клиенты подключаются к воркеру напрямую по Unix-сокету.
 */

interface SessionRow {
  id: string;
  user_id: string;
  host_id: string | null;
  title: string;
  rows: number;
  cols: number;
  last_seq: number;
  status: string;
}

interface HostRow {
  id: string;
  host: string;
  port: number;
  username: string;
  credential_id: string | null;
}

interface CredRow {
  id: string;
  kind: 'password' | 'key';
  aad: string;
  iv: string;
  tag: string;
  ciphertext: string;
  cipher: string;
  key_version: number;
  passphrase_enc: string | null;
}

interface ClientConn {
  socket: net.Socket;
  decoder: FrameDecoder;
  attached: boolean;
  /** Незавершённые загрузки этого клиента: id запроса → поток записи SFTP. */
  uploads: Map<number, Upload>;
}

type SftpWriteStream = ReturnType<SFTPWrapper['createWriteStream']>;

interface Upload {
  stream: SftpWriteStream;
  received: number;
  path: string;
}

interface RingChunk {
  seq: number;
  data: Buffer;
}

const sessionIdArg = process.argv[2];
const socketPathArg = process.argv[3];
const fakeMode = process.argv.includes('--fake');

if (!sessionIdArg || !socketPathArg) {
  console.error('usage: worker.ts <sessionId> <socketPath> [--fake]');
  process.exit(2);
}

// Явная аннотация: сужение через process.exit не переносится в замыкания, а воркер —
// это сплошные замыкания на sessionId/socketPath.
const sessionId: string = sessionIdArg;
const socketPath: string = socketPathArg;

ensureDirs();
const db = openAndMigrate(config.dbPath);
const vault = createVault({ keyFile: config.masterKeyFile });

const foundSession = getRow<SessionRow>(db, 'SELECT * FROM sessions WHERE id = ?', sessionId);
if (!foundSession) {
  console.error(`[worker ${sessionId}] сессии нет в БД`);
  process.exit(3);
}
const session: SessionRow = foundSession;

let seq = session.last_seq;
let status: SessionStatus = 'starting';
let rows = session.rows;
let cols = session.cols;
let stream: { write: (d: Buffer | string) => boolean; setWindow: (r: number, c: number, h: number, w: number) => void; close: () => void; stderr?: { on: (e: string, cb: (d: Buffer) => void) => void }; on: (e: string, cb: (...a: any[]) => void) => void } | null = null;
let ssh: Client | null = null;
let fakeTimer: NodeJS.Timeout | null = null;

// Готов ли канал SSH. Панель «Файлы» можно открыть через секунду после создания сессии,
// а DNS + хендшейк занимают больше: без этого флага `ssh.sftp()` при незавершённом
// подключении не отвечает вовсе, и запрос висит до таймаута клиента.
let sshReady = false;

// SFTP-канал поднимается лениво: сессии, которые только печатают в терминале, не должны
// платить за лишний канал, а «Файлы» открываются редко и требуют его сразу.
let sftp: SFTPWrapper | null = null;
let sftpPending: Promise<SFTPWrapper> | null = null;

const clients = new Set<ClientConn>();

// Ввод, пришедший до готовности shell, нельзя терять: пользователь начинает печатать
// сразу после подключения к странице, а SSH-хендшейк занимает секунды. Молчаливая потеря
// набранного выглядит как «клавиатура не работает». Ограничение нужно, чтобы клиент,
// заливший мегабайт в ещё не поднятую сессию, не съел память воркера.
const pendingInput: Buffer[] = [];
let pendingInputBytes = 0;
const MAX_PENDING_INPUT = 64 * 1024;

function writeInput(data: Buffer): void {
  if (stream) {
    stream.write(data);
    return;
  }
  if (pendingInputBytes + data.length > MAX_PENDING_INPUT) return;
  pendingInput.push(data);
  pendingInputBytes += data.length;
}

function flushPendingInput(): void {
  if (!stream) return;
  for (const chunk of pendingInput) stream.write(chunk);
  pendingInput.length = 0;
  pendingInputBytes = 0;
}
const ring: RingChunk[] = [];
let ringBytes = 0;

// ── Запись вывода: сначала в память (ring), затем пачкой в БД ──────────────────────────
// Пачка нужна не для экономии места, а для fsync: synchronous=FULL означает, что каждая
// транзакция ждёт диск. Писать по одному байту — гарантированная деградация на `yes`.
let pendingOut: Buffer[] = [];
let pendingBytes = 0;
let flushTimer: NodeJS.Timeout | null = null;

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushOutput();
  }, 25);
}

function flushOutput(): void {
  if (pendingOut.length === 0) return;
  const chunk = Buffer.concat(pendingOut);
  const bytes = chunk.length;
  pendingOut = [];
  pendingBytes = 0;

  const nextSeq = seq + 1;
  db.prepare(
    `INSERT INTO session_chunks (session_id, seq, ts, dir, data) VALUES (?, ?, ?, 'out', ?)`,
  ).run(sessionId, nextSeq, now(), chunk);
  db.prepare('UPDATE sessions SET last_seq = ? WHERE id = ?').run(nextSeq, sessionId);
  seq = nextSeq;

  ring.push({ seq, data: chunk });
  ringBytes += bytes;
  while (ringBytes > config.ringBytes && ring.length > 1) {
    const dropped = ring.shift()!;
    ringBytes -= dropped.data.length;
  }

  // Ретенция: держим не больше config.scrollbackBytes всего вывода сессии.
  const total = getRow<{ b: number }>(
    db,
    `SELECT COALESCE(SUM(LENGTH(data)), 0) AS b FROM session_chunks WHERE session_id = ? AND dir = 'out'`,
    sessionId,
  );
  if (total && total.b > config.scrollbackBytes) {
    const excess = total.b - config.scrollbackBytes;
    const oldest = db
      .prepare(
        `SELECT seq, LENGTH(data) AS len FROM session_chunks
         WHERE session_id = ? AND dir = 'out' ORDER BY seq ASC`,
      )
      .all(sessionId) as { seq: number; len: number }[];
    let freed = 0;
    const doomed: number[] = [];
    for (const row of oldest) {
      if (freed >= excess) break;
      doomed.push(row.seq);
      freed += row.len;
    }
    if (doomed.length > 0) {
      const placeholders = doomed.map(() => '?').join(',');
      db.prepare(
        `DELETE FROM session_chunks WHERE session_id = ? AND dir = 'out' AND seq IN (${placeholders})`,
      ).run(sessionId, ...doomed);
    }
  }
}

function onOutput(data: Buffer): void {
  for (const c of clients) {
    if (!c.attached) continue;
    writeFrame(c.socket, FRAME_OUT, data);
  }
  pendingOut.push(data);
  pendingBytes += data.length;
  // Крупный вывод не ждёт таймера: 64 КиБ — уже повод записать.
  if (pendingBytes >= 64 * 1024) flushOutput();
  else scheduleFlush();
}

function writeFrame(socket: net.Socket, type: 1 | 2 | 3 | 4, payload: Buffer): void {
  if (socket.destroyed) return;
  // Медленный читатель: буфер сокета растёт быстрее, чем приложение читает.
  // Рвать соединение лучше, чем растить память воркера до OOM и уносить чужие сессии.
  if (socket.writableLength > 16 * 1024 * 1024) {
    socket.destroy(new Error('slow consumer'));
    return;
  }
  socket.write(encodeFrame(type, payload));
}

function sendControl(c: ClientConn, msg: Control): void {
  writeFrame(c.socket, FRAME_CONTROL, Buffer.from(JSON.stringify(msg), 'utf8'));
}

function setStatus(next: SessionStatus, extra: { exitCode?: number | null } = {}): void {
  status = next;
  if (next === 'exited' || next === 'lost') {
    db.prepare('UPDATE sessions SET status = ?, exit_code = ?, ended_at = ? WHERE id = ?').run(
      next,
      extra.exitCode ?? null,
      now(),
      sessionId,
    );
  } else {
    db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(next, sessionId);
  }
  for (const c of clients) {
    if (c.attached) sendControl(c, { t: 'status', status: next });
  }
}

// ── Транспорт: настоящий SSH или локальный эхо-режим для тестов ────────────────────────
function startFakeTransport(): void {
  let counter = 0;
  fakeTimer = setInterval(() => {
    counter += 1;
    onOutput(Buffer.from(`[fake] tick ${counter}\r\n`));
  }, 250);
  stream = {
    write(data) {
      onOutput(Buffer.from(`[fake-echo] ${data.toString('utf8')}`));
      return true;
    },
    setWindow(r, c) {
      rows = r;
      cols = c;
    },
    close() {
      if (fakeTimer) clearInterval(fakeTimer);
      finish(0);
    },
    on() {},
  };
  setStatus('active');
  flushPendingInput();
}

function startSshTransport(): void {
  if (!session.host_id) {
    fail('у сессии нет хоста');
    return;
  }
  const host = getRow<HostRow>(db, 'SELECT * FROM hosts WHERE id = ?', session.host_id);
  if (!host) {
    fail('хост сессии удалён');
    return;
  }
  let password: string | undefined;
  let privateKey: string | undefined;
  let passphrase: string | undefined;

  if (host.credential_id) {
    const cred = getRow<CredRow>(db, 'SELECT * FROM credentials WHERE id = ?', host.credential_id);
    if (!cred) {
      fail('креденшл хоста удалён');
      return;
    }
    const secret = vault.openText(
      { cipher: 'aes-256-gcm', keyVersion: cred.key_version, iv: cred.iv, tag: cred.tag, ciphertext: cred.ciphertext },
      cred.aad,
    );
    if (cred.kind === 'password') password = secret;
    else privateKey = secret;

    if (cred.passphrase_enc) {
      const envelope = JSON.parse(cred.passphrase_enc) as Record<string, string | number>;
      passphrase = vault.openText(envelope as never, cred.aad + ':passphrase');
    }
  }

  ssh = new Client();
  ssh.on('ready', () => {
    sshReady = true;
    ssh!.shell({ term: 'xterm-256color', rows, cols }, (err, ch) => {
      if (err) {
        fail(`shell: ${err.message}`);
        return;
      }
      stream = ch as never;
      setStatus('active');
      flushPendingInput();
      ch.on('data', (data: Buffer) => onOutput(data));
      ch.stderr?.on('data', (data: Buffer) => onOutput(data));
      ch.on('close', (code: number | null, signal?: string) => {
        finish(code ?? null, signal);
      });
    });
  });
  ssh.on('error', (err: Error) => fail(`SSH: ${err.message}`));
  ssh.on('close', () => {
    if (status !== 'exited' && status !== 'lost') finish(null);
  });

  ssh.connect({
    host: host.host,
    port: host.port,
    username: host.username,
    // keepalive важнее таймаутов: мобильный клиент уходит в сон, соединение должно выжить.
    keepaliveInterval: 15_000,
    keepaliveCountMax: 6,
    readyTimeout: 20_000,
    ...(privateKey ? { privateKey, passphrase } : { password }),
  });
}

function fail(message: string): void {
  sshReady = false;
  for (const c of clients) sendControl(c, { t: 'error', message });
  setStatus('lost');
  cleanupAndExit(1);
}

function finish(code: number | null, signal?: string): void {
  flushOutput();
  sshReady = false;
  sftp = null;
  if (fakeTimer) clearInterval(fakeTimer);
  setStatus('exited', { exitCode: code });
  for (const c of clients) {
    sendControl(c, { t: 'exit', code, ...(signal ? { signal } : {}) });
  }
  ssh?.end();
  // Дать клиентам дочитать кадр exit, но не висеть вечно.
  setTimeout(() => cleanupAndExit(0), 150);
}

function cleanupAndExit(code: number): void {
  flushOutput();
  if (flushTimer) clearTimeout(flushTimer);
  sshReady = false;
  sftp = null;
  sftpPending = null;
  for (const c of clients) c.socket.end();
  server.close();
  try {
    if (existsSync(socketPath)) unlinkSync(socketPath);
    if (existsSync(pidFile())) unlinkSync(pidFile());
  } catch {
    /* файлы мог убрать хаб */
  }
  process.exit(code);
}

function pidFile(): string {
  return `${socketPath}.pid`;
}

// ── Файловый менеджер (SFTP) ──
// Живёт здесь, а не в веб-слое, по той же причине, что и терминал: SSH-соединение одно,
// и перезапуск веб-слоя не должен рвать ни консоль, ни идущую загрузку файла.

/** Сколько байт разрешаем накопить в буфере сокета, прежде чем притормозить чтение. */
const FILE_HIGH_WATER = 4 * 1024 * 1024;

function filePayload(id: number, data: Buffer): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(id, 0);
  return Buffer.concat([head, data]);
}

function getSftp(): Promise<SFTPWrapper> {
  if (sftp) return Promise.resolve(sftp);
  if (sftpPending) return sftpPending;
  sftpPending = (async () => {
    // Ждём готовности соединения, а не отвечаем «SSH ещё не подключён»: пользователь
    // только что создал сессию, и этот отказ был бы ложью — канал просто ещё поднимается.
    const deadline = Date.now() + 20_000;
    while (!sshReady && Date.now() < deadline) {
      if (status === 'lost' || status === 'exited') break;
      await pause(100);
    }
    if (!ssh || !sshReady) throw new Error('SSH-соединение не установлено');
    return await new Promise<SFTPWrapper>((resolve, reject) => {
      ssh!.sftp((err, wrapper) => {
        if (err) {
          reject(err);
          return;
        }
        sftp = wrapper;
        wrapper.on('close', () => {
          sftp = null;
        });
        resolve(wrapper);
      });
    });
  })().finally(() => {
    sftpPending = null;
  });
  return sftpPending;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function realpath(wrapper: SFTPWrapper, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    wrapper.realpath(path, (err, abs) => (err ? reject(err) : resolve(abs)));
  });
}

/**
 * Путь в абсолютный. Относительный считается от домашнего каталога, а не от корня:
 * `scp file host:.` кладёт файл в `~`, и пользователь ждёт того же.
 */
async function absolutePath(wrapper: SFTPWrapper, path: string): Promise<string> {
  if (path.startsWith('/')) return posix.normalize(path);
  const home = await realpath(wrapper, '.');
  return posix.normalize(posix.join(home, path || '.'));
}

function fsRun(client: ClientConn, id: number, task: () => Promise<void>): void {
  task().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    sendControl(client, { t: 'fs.error', id, message });
  });
}

function handleFsControl(client: ClientConn, msg: Control): void {
  switch (msg.t) {
    case 'fs.list':
      fsList(client, msg.id, msg.path);
      return;
    case 'fs.mkdir':
      fsRun(client, msg.id, async () => {
        if (fakeMode) {
          fakeMkdir(client, msg.id, msg.path);
          return;
        }
        const wrapper = await getSftp();
        const path = await absolutePath(wrapper, msg.path);
        await new Promise<void>((resolve, reject) => {
          wrapper.mkdir(path, (err) => (err ? reject(err) : resolve()));
        });
        sendControl(client, { t: 'fs.ok', id: msg.id, path });
      });
      return;
    case 'fs.rename':
      fsRun(client, msg.id, async () => {
        if (fakeMode) {
          fakeRename(client, msg.id, msg.from, msg.to);
          return;
        }
        const wrapper = await getSftp();
        const from = await absolutePath(wrapper, msg.from);
        const to = await absolutePath(wrapper, msg.to);
        await new Promise<void>((resolve, reject) => {
          wrapper.rename(from, to, (err) => (err ? reject(err) : resolve()));
        });
        sendControl(client, { t: 'fs.ok', id: msg.id, path: to });
      });
      return;
    case 'fs.delete':
      fsRun(client, msg.id, async () => {
        if (fakeMode) {
          fakeDelete(client, msg.id, msg.path);
          return;
        }
        const wrapper = await getSftp();
        const path = await absolutePath(wrapper, msg.path);
        const attrs = await new Promise<{ isDirectory: () => boolean }>((resolve, reject) => {
          wrapper.stat(path, (err, stats) => (err ? reject(err) : resolve(stats)));
        });
        // Рекурсивного удаления нет намеренно: одна кнопка не должна сносить дерево.
        // Непустой каталог честно ругается, и это лучше молчаливой потери файлов.
        await new Promise<void>((resolve, reject) => {
          const done = (err?: Error | null) => (err ? reject(err) : resolve());
          if (attrs.isDirectory()) wrapper.rmdir(path, done);
          else wrapper.unlink(path, done);
        });
        sendControl(client, { t: 'fs.ok', id: msg.id, path });
      });
      return;
    case 'fs.download':
      fsDownload(client, msg.id, msg.path);
      return;
    case 'fs.upload':
      fsUpload(client, msg.id, msg.path);
      return;
    case 'fs.uploadEnd': {
      const up = client.uploads.get(msg.id);
      up?.stream.end();
      return;
    }
    case 'fs.abort': {
      const up = client.uploads.get(msg.id);
      if (!up) return;
      client.uploads.delete(msg.id);
      try {
        up.stream.destroy();
      } catch {
        /* поток мог закрыться сам */
      }
      sendControl(client, { t: 'fs.error', id: msg.id, message: 'загрузка отменена' });
      return;
    }
    default:
      return;
  }
}

function fsList(client: ClientConn, id: number, rawPath: string): void {
  fsRun(client, id, async () => {
    if (fakeMode) {
      fakeList(client, id, rawPath);
      return;
    }
    const wrapper = await getSftp();
    const path = await absolutePath(wrapper, rawPath);
    const items = await new Promise<{ filename: string; attrs: { isDirectory: () => boolean; size: number; mtime: number } }[]>(
      (resolve, reject) => {
        wrapper.readdir(path, (err, list) => (err ? reject(err) : resolve(list as never)));
      },
    );
    const entries: FsEntry[] = items
      .filter((it) => it.filename !== '.' && it.filename !== '..')
      .map((it) => ({
        name: it.filename,
        dir: it.attrs.isDirectory(),
        size: it.attrs.size ?? 0,
        mtime: (it.attrs.mtime ?? 0) * 1000,
      }));
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    sendControl(client, { t: 'fs.entries', id, path, entries });
  });
}

function fsDownload(client: ClientConn, id: number, rawPath: string): void {
  fsRun(client, id, async () => {
    if (fakeMode) {
      fakeDownload(client, id, rawPath);
      return;
    }
    const wrapper = await getSftp();
    const path = await absolutePath(wrapper, rawPath);
    const stream = wrapper.createReadStream(path);
    let sent = 0;
    stream.on('data', (chunk: Buffer) => {
      sent += chunk.length;
      writeFrame(client.socket, FRAME_FILE, filePayload(id, chunk));
      // Медленный мобильный канал не должен превращаться в OOM воркера: пауза чтения
      // дешевле, чем уничтожение клиента по превышению буфера в writeFrame.
      if (client.socket.writableLength > FILE_HIGH_WATER) {
        stream.pause();
        client.socket.once('drain', () => stream.resume());
      }
    });
    stream.on('error', (err: Error) => {
      sendControl(client, { t: 'fs.error', id, message: `чтение: ${err.message}` });
    });
    stream.on('end', () => {
      sendControl(client, { t: 'fs.done', id, bytes: sent });
    });
  });
}

function fsUpload(client: ClientConn, id: number, rawPath: string): void {
  fsRun(client, id, async () => {
    if (fakeMode) {
      fakeUpload(client, id, rawPath);
      return;
    }
    const wrapper = await getSftp();
    const path = await absolutePath(wrapper, rawPath);
    const stream = wrapper.createWriteStream(path);
    const upload: Upload = { stream, received: 0, path };
    client.uploads.set(id, upload);
    stream.on('error', (err: Error) => {
      client.uploads.delete(id);
      sendControl(client, { t: 'fs.error', id, message: `запись: ${err.message}` });
    });
    stream.on('close', () => {
      client.uploads.delete(id);
      sendControl(client, { t: 'fs.done', id, bytes: upload.received });
    });
    sendControl(client, { t: 'fs.ok', id, path });
  });
}

/**
 * Кусок файла от клиента. Бэкпрешер настоящий: подтверждение уходит только после того,
 * как SFTP принял данные (или буфер записи освободился). Иначе браузер залил бы в память
 * воркера весь файл, а «загрузка 3%» висела бы над уже отправленным файлом.
 */
function handleFileChunk(client: ClientConn, payload: Buffer): void {
  const chunk = decodeFileFrame({ type: FRAME_FILE, payload });
  const upload = client.uploads.get(chunk.id);
  if (!upload) return;
  upload.received += chunk.data.length;
  const accepted = upload.stream.write(chunk.data);
  if (accepted) {
    sendControl(client, { t: 'fs.ack', id: chunk.id, received: upload.received });
    return;
  }
  upload.stream.once('drain', () => sendControl(client, { t: 'fs.ack', id: chunk.id, received: upload.received }));
}

// ── Демо-файлы для --fake ──
// Эхо-режим существует, чтобы UI можно было проверить без живого SSH; панель «Файлы»
// должна вести себя так же, иначе половина интерфейса остаётся непроверенной.

interface FakeNode {
  dir: boolean;
  data: Buffer;
}

const fakeNodes = new Map<string, FakeNode>();

function fakeSeed(): void {
  const dir = (path: string) => fakeNodes.set(path, { dir: true, data: Buffer.alloc(0) });
  const file = (path: string, text: string) => fakeNodes.set(path, { dir: false, data: Buffer.from(text, 'utf8') });
  dir('/');
  dir('/home');
  dir('/home/dev');
  dir('/home/dev/uploads');
  file('/home/dev/welcome.txt', 'Это эхо-режим без SSH: файлы живут в памяти воркера.\n');
  file('/home/dev/uploads/readme.txt', 'Сюда можно загружать файлы, чтобы проверить интерфейс.\n');
}

function fakeAbs(path: string): string {
  return path.startsWith('/') ? posix.normalize(path) : posix.normalize(posix.join('/home/dev', path || '.'));
}

function fakeChildren(path: string): FsEntry[] {
  const prefix = path === '/' ? '/' : `${path}/`;
  const out: FsEntry[] = [];
  for (const [full, node] of fakeNodes) {
    if (full === path || !full.startsWith(prefix)) continue;
    const rest = full.slice(prefix.length);
    if (rest.includes('/')) continue;
    out.push({ name: rest, dir: node.dir, size: node.data.length, mtime: 0 });
  }
  out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return out;
}

function fakeList(client: ClientConn, id: number, rawPath: string): void {
  const path = fakeAbs(rawPath);
  const node = fakeNodes.get(path);
  if (!node) {
    sendControl(client, { t: 'fs.error', id, message: `нет такого каталога: ${path}` });
    return;
  }
  if (!node.dir) {
    sendControl(client, { t: 'fs.error', id, message: `это файл, а не каталог: ${path}` });
    return;
  }
  sendControl(client, { t: 'fs.entries', id, path, entries: fakeChildren(path) });
}

function fakeMkdir(client: ClientConn, id: number, rawPath: string): void {
  const path = fakeAbs(rawPath);
  if (fakeNodes.has(path)) {
    sendControl(client, { t: 'fs.error', id, message: `уже существует: ${path}` });
    return;
  }
  fakeNodes.set(path, { dir: true, data: Buffer.alloc(0) });
  sendControl(client, { t: 'fs.ok', id, path });
}

function fakeRename(client: ClientConn, id: number, rawFrom: string, rawTo: string): void {
  const from = fakeAbs(rawFrom);
  const to = fakeAbs(rawTo);
  const node = fakeNodes.get(from);
  if (!node) {
    sendControl(client, { t: 'fs.error', id, message: `нет такого пути: ${from}` });
    return;
  }
  fakeNodes.delete(from);
  fakeNodes.set(to, node);
  for (const [path, child] of [...fakeNodes]) {
    if (path.startsWith(`${from}/`)) {
      fakeNodes.delete(path);
      fakeNodes.set(to + path.slice(from.length), child);
    }
  }
  sendControl(client, { t: 'fs.ok', id, path: to });
}

function fakeDelete(client: ClientConn, id: number, rawPath: string): void {
  const path = fakeAbs(rawPath);
  const node = fakeNodes.get(path);
  if (!node) {
    sendControl(client, { t: 'fs.error', id, message: `нет такого пути: ${path}` });
    return;
  }
  if (node.dir && fakeChildren(path).length > 0) {
    sendControl(client, { t: 'fs.error', id, message: `каталог не пуст: ${path}` });
    return;
  }
  fakeNodes.delete(path);
  sendControl(client, { t: 'fs.ok', id, path });
}

function fakeDownload(client: ClientConn, id: number, rawPath: string): void {
  const path = fakeAbs(rawPath);
  const node = fakeNodes.get(path);
  if (!node || node.dir) {
    sendControl(client, { t: 'fs.error', id, message: `это не файл: ${path}` });
    return;
  }
  for (let off = 0; off < node.data.length; off += FILE_CHUNK) {
    writeFrame(client.socket, FRAME_FILE, filePayload(id, node.data.subarray(off, off + FILE_CHUNK)));
  }
  sendControl(client, { t: 'fs.done', id, bytes: node.data.length });
}

function fakeUpload(client: ClientConn, id: number, rawPath: string): void {
  const path = fakeAbs(rawPath);
  let received = 0;
  const chunks: Buffer[] = [];
  // Заглушка потока: тот же контракт write/end/destroy, что у SFTP, чтобы обработчик
  // кусков файла не раздваивался на «настоящий» и «демо».
  const stream = {
    write(data: Buffer) {
      chunks.push(Buffer.from(data));
      received += data.length;
      return true;
    },
    end() {
      fakeNodes.set(path, { dir: false, data: Buffer.concat(chunks) });
      client.uploads.delete(id);
      sendControl(client, { t: 'fs.done', id, bytes: received });
    },
    destroy() {
      client.uploads.delete(id);
    },
    once() {},
    on() {},
  } as unknown as SftpWriteStream;
  client.uploads.set(id, { stream, received: 0, path });
  sendControl(client, { t: 'fs.ok', id, path });
}


// ── Сервер сокета: клиенты (веб-слой, повторные подключения) ──────────────────────────
const server = net.createServer((socket) => {
  const client: ClientConn = { socket, decoder: new FrameDecoder(), attached: false, uploads: new Map() };
  clients.add(client);

  sendControl(client, { t: 'hello', sessionId: sessionId, status, rows, cols, lastSeq: seq, pid: process.pid });

  socket.on('data', (chunk) => {
    let frames;
    try {
      frames = client.decoder.push(chunk);
    } catch (err) {
      socket.destroy(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    for (const frame of frames) {
      if (frame.type === FRAME_IN) {
        writeInput(frame.payload);
        continue;
      }
      if (frame.type === FRAME_FILE) {
        handleFileChunk(client, frame.payload);
        continue;
      }
      if (frame.type !== FRAME_CONTROL) continue;
      let msg: Control;
      try {
        msg = decodeControl(frame);
      } catch {
        continue;
      }
      handleControl(client, msg);
    }
  });

  socket.on('error', () => {
    clients.delete(client);
  });
  socket.on('close', () => {
    clients.delete(client);
    // Недокачанный файл не должен оставлять открытый дескриптор: удалённый хост
    // считает его живым, пока воркер не закроет поток.
    for (const upload of client.uploads.values()) {
      try {
        upload.stream.destroy();
      } catch {
        /* поток мог закрыться сам */
      }
    }
    client.uploads.clear();
    // Никого не осталось — сессия живёт дальше, но факт надо записать: иначе после
    // перезагрузки нельзя отличить «ушли» от «воркер умер». Условие не включает
    // «был ли attached»: клиент со штатным detach закрывает сокет уже отцепленным,
    // а статус обязан стать detached в обоих случаях.
    if (attachedCount() === 0 && status === 'active') {
      db.prepare('UPDATE sessions SET status = ?, attached_at = ? WHERE id = ?').run('detached', now(), sessionId);
      status = 'detached';
    }
  });
});

function attachedCount(): number {
  let n = 0;
  for (const c of clients) if (c.attached) n += 1;
  return n;
}

function handleControl(client: ClientConn, msg: Control): void {
  switch (msg.t) {
    case 'attach': {
      const from = msg.from ?? 0;
      let replayed = 0;
      for (const chunk of ring) {
        if (chunk.seq <= from) continue;
        writeFrame(client.socket, FRAME_OUT, chunk.data);
        replayed += chunk.data.length;
      }
      client.attached = true;
      db.prepare('UPDATE sessions SET attached_at = ? WHERE id = ?').run(now(), sessionId);
      if (status === 'detached') setStatus('active');
      sendControl(client, { t: 'attached', fromSeq: from, replayedBytes: replayed });
      return;
    }
    case 'resize': {
      rows = msg.rows;
      cols = msg.cols;
      stream?.setWindow(msg.rows, msg.cols, 0, 0);
      db.prepare('UPDATE sessions SET rows = ?, cols = ? WHERE id = ?').run(rows, cols, sessionId);
      return;
    }
    case 'ping':
      sendControl(client, { t: 'pong', at: msg.at });
      return;
    case 'detach':
      client.attached = false;
      client.socket.end();
      return;
    default:
      // Всё, что начинается на fs., — файловый менеджер. Отдельная ветка вместо
      // длинного switch по каждому запросу: список растёт быстрее, чем типы.
      if (msg.t.startsWith('fs.')) handleFsControl(client, msg);
      return;
  }
}

process.on('SIGTERM', () => {
  // Мягкая остановка: закрываем SSH честно, чтобы удалённая сторона не ждала таймаута.
  finish(null, 'SIGTERM');
});
process.on('uncaughtException', (err) => {
  console.error(`[worker ${sessionId}] uncaught: ${err.message}`);
  try {
    setStatus('lost');
    flushOutput();
  } catch {
    /* best effort */
  }
  process.exit(1);
});

// Сокет мог остаться от прошлого запуска с тем же id.
if (existsSync(socketPath)) unlinkSync(socketPath);
server.listen(socketPath, () => {
  writeFileSync(pidFile(), String(process.pid));
  db.prepare('UPDATE sessions SET worker_pid = ?, socket_path = ? WHERE id = ?').run(
    process.pid,
    socketPath,
    sessionId,
  );
  if (fakeMode) {
    fakeSeed();
    startFakeTransport();
  } else startSshTransport();
});
server.on('error', (err) => {
  console.error(`[worker ${sessionId}] socket: ${err.message}`);
  process.exit(4);
});
