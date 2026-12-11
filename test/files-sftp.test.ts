import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

/**
 * Файловый канал проверяется на живом воркере в эхо-режиме: тест идёт через тот же
 * Unix-сокет и тот же протокол кадров, что и браузер. Смысл именно в этом — «файлы
 * работают» здесь означает, что листинг, загрузка, скачивание и переименование
 * проходят полный путь клиент → воркер → клиент, а не что функция вернула объект.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'wssh-files-'));
process.env.WEB_SSH_DATA_DIR = dataDir;

const { config } = await import('../src/config.ts');
const { openAndMigrate } = await import('../src/db/index.ts');
const { spawnSession, killSession } = await import('../src/hub/manager.ts');
const { FrameDecoder, encodeControl, encodeFileFrame, FRAME_CONTROL, FRAME_FILE, decodeFileFrame } = await import(
  '../src/proto/frames.ts'
);

interface Control {
  t: string;
  id?: number;
  [k: string]: unknown;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Agent {
  socket: net.Socket;
  controls: Control[] = [];
  files: { id: number; data: Buffer }[] = [];
  #decoder = new FrameDecoder();

  constructor(path: string) {
    this.socket = net.connect(path);
    this.socket.on('data', (chunk: Buffer) => {
      for (const frame of this.#decoder.push(chunk)) {
        if (frame.type === FRAME_FILE) this.files.push(decodeFileFrame(frame));
        else if (frame.type === FRAME_CONTROL) this.controls.push(JSON.parse(frame.payload.toString('utf8')) as Control);
      }
    });
  }

  static async attach(path: string): Promise<Agent> {
    const agent = new Agent(path);
    await new Promise<void>((resolve, reject) => {
      agent.socket.once('connect', () => resolve());
      agent.socket.once('error', reject);
    });
    // hello приходит сразу после подключения; ждём его, чтобы не путать с ответами.
    await agent.waitCtl((m) => m.t === 'hello', 'hello');
    agent.controls = [];
    return agent;
  }

  send(msg: Control): void {
    this.socket.write(encodeControl(msg as never));
  }

  sendFile(id: number, data: Buffer): void {
    this.socket.write(encodeFileFrame(id, data));
  }

  clear(): void {
    this.controls = [];
    this.files = [];
  }

  async waitCtl(pred: (m: Control) => boolean, what: string, timeoutMs = 5000): Promise<Control> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.controls.find(pred);
      if (found) return found;
      await sleep(20);
    }
    throw new Error(`не дождались: ${what}`);
  }

  async waitFileBytes(id: number, expected: number, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const total = this.files.filter((f) => f.id === id).reduce((sum, f) => sum + f.data.length, 0);
      if (total >= expected) return;
      await sleep(20);
    }
    throw new Error(`не дождались ${expected} байт по запросу ${id}`);
  }

  fileBytes(id: number): Buffer {
    return Buffer.concat(this.files.filter((f) => f.id === id).map((f) => f.data));
  }

  close(): void {
    this.socket.destroy();
  }
}

test('файловый канал: листинг, каталоги, загрузка фото, скачивание и переименование', async (t) => {
  const db = openAndMigrate(config.dbPath);
  const userId = 'user-files';
  const sessionId = 'sess-files';
  const ts = Date.now();

  db.prepare('INSERT INTO users (id, login, password_hash, created_at) VALUES (?, ?, ?, ?)').run(
    userId,
    'files-tester',
    'scrypt$1$1$1$AA$AA',
    ts,
  );
  db.prepare(
    `INSERT INTO sessions (id, user_id, host_id, title, status, rows, cols, created_at)
     VALUES (?, ?, NULL, ?, 'starting', 24, 80, ?)`,
  ).run(sessionId, userId, 'files', ts);

  const { socketPath } = await spawnSession(db, sessionId, { fake: true });
  const agent = await Agent.attach(socketPath);

  t.after(async () => {
    agent.close();
    await killSession(db, sessionId).catch(() => {});
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Домашний каталог: путь нормализован на стороне воркера, относительный «.» — это `~`.
  agent.send({ t: 'fs.list', id: 1, path: '.' });
  const home = await agent.waitCtl((m) => m.t === 'fs.entries' && m.id === 1, 'листинг домашнего каталога');
  assert.equal(home.path, '/home/dev');
  const homeNames = (home.entries as { name: string; dir: boolean }[]).map((e) => e.name);
  assert.deepEqual(homeNames.sort(), ['uploads', 'welcome.txt']);

  // 2. Новый каталог под фотографии.
  agent.send({ t: 'fs.mkdir', id: 2, path: '/home/dev/pics' });
  assert.equal((await agent.waitCtl((m) => m.t === 'fs.ok' && m.id === 2, 'mkdir')).path, '/home/dev/pics');

  // 3. Загрузка «фото» кусками с подтверждением на каждый кусок — так же, как это делает браузер.
  const photo = Buffer.alloc(300 * 1024 + 17);
  for (let i = 0; i < photo.length; i += 1) photo[i] = i % 251;
  const chunkSize = 256 * 1024;

  agent.send({ t: 'fs.upload', id: 3, path: '/home/dev/pics/photo.jpg', size: photo.length });
  await agent.waitCtl((m) => m.t === 'fs.ok' && m.id === 3, 'upload открыт');

  let sent = 0;
  for (let off = 0; off < photo.length; off += chunkSize) {
    const part = photo.subarray(off, off + chunkSize);
    sent += part.length;
    agent.sendFile(3, part);
    await agent.waitCtl((m) => m.t === 'fs.ack' && m.id === 3 && m.received === sent, `ack ${sent}`);
  }
  agent.send({ t: 'fs.uploadEnd', id: 3 });
  const uploaded = await agent.waitCtl((m) => m.t === 'fs.done' && m.id === 3, 'upload завершён');
  assert.equal(uploaded.bytes, photo.length);

  // 4. Файл виден в листинге с точным размером.
  agent.clear();
  agent.send({ t: 'fs.list', id: 4, path: '/home/dev/pics' });
  const pics = await agent.waitCtl((m) => m.t === 'fs.entries' && m.id === 4, 'листинг pics');
  const entry = (pics.entries as { name: string; size: number; dir: boolean }[])[0];
  assert.equal(entry?.name, 'photo.jpg');
  assert.equal(entry?.size, photo.length);
  assert.equal(entry?.dir, false);

  // 5. Скачивание возвращает ровно те же байты: канал не теряет и не добавляет ничего.
  agent.clear();
  agent.send({ t: 'fs.download', id: 5, path: '/home/dev/pics/photo.jpg' });
  await agent.waitFileBytes(5, photo.length);
  const done = await agent.waitCtl((m) => m.t === 'fs.done' && m.id === 5, 'download завершён');
  assert.equal(done.bytes, photo.length);
  assert.deepEqual(agent.fileBytes(5), photo);

  // 6. Переименование и удаление — по одному запросу каждое.
  agent.clear();
  agent.send({ t: 'fs.rename', id: 6, from: '/home/dev/pics/photo.jpg', to: '/home/dev/pics/shot.jpg' });
  assert.equal((await agent.waitCtl((m) => m.t === 'fs.ok' && m.id === 6, 'rename')).path, '/home/dev/pics/shot.jpg');
  agent.send({ t: 'fs.list', id: 7, path: '/home/dev/pics' });
  const renamed = await agent.waitCtl((m) => m.t === 'fs.entries' && m.id === 7, 'листинг после rename');
  assert.deepEqual(
    (renamed.entries as { name: string }[]).map((e) => e.name),
    ['shot.jpg'],
  );

  agent.send({ t: 'fs.delete', id: 8, path: '/home/dev/pics/shot.jpg' });
  await agent.waitCtl((m) => m.t === 'fs.ok' && m.id === 8, 'delete файла');
  agent.send({ t: 'fs.delete', id: 9, path: '/home/dev/pics' });
  await agent.waitCtl((m) => m.t === 'fs.ok' && m.id === 9, 'delete каталога');

  // 7. Ошибки приходят адресно и с текстом, а не молчанием.
  agent.send({ t: 'fs.list', id: 10, path: '/home/dev/pics' });
  const missing = await agent.waitCtl((m) => m.t === 'fs.error' && m.id === 10, 'ошибка листинга');
  assert.match(String(missing.message), /нет такого каталога/);
});
