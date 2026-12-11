import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';

/**
 * Реальный SFTP через ssh2: листинг, создание каталога, загрузка кусками, скачивание
 * байт-в-байт и удаление. Эхо-режим этого не доказывает — там файлы живут в памяти,
 * поэтому «файлы работают» проверяется на настоящем sshd, как и терминал:
 *
 *   WEB_SSH_TEST_HOST=127.0.0.1 \
 *   WEB_SSH_TEST_USER=dev \
 *   WEB_SSH_TEST_KEY=~/.ssh/webssh-test \
 *   node --test test/real-sftp.test.ts
 *
 * Без переменных тест пропускается, а не притворяется пройденным.
 */

const HOST = process.env.WEB_SSH_TEST_HOST;
const USER = process.env.WEB_SSH_TEST_USER;
const KEY_PATH = process.env.WEB_SSH_TEST_KEY;
const PORT = Number(process.env.WEB_SSH_TEST_PORT ?? 22);

const missing = !HOST || !USER || !KEY_PATH ? 'нужны WEB_SSH_TEST_HOST, WEB_SSH_TEST_USER, WEB_SSH_TEST_KEY' : false;

const dataDir = missing ? null : mkdtempSync(join(tmpdir(), 'wssh-real-sftp-'));
if (dataDir) process.env.WEB_SSH_DATA_DIR = dataDir;

const { config } = await import('../src/config.ts');
const { openAndMigrate } = await import('../src/db/index.ts');
const { createVault } = await import('../src/vault.ts');
const { buildServer } = await import('../src/web/server.ts');
const { killSession } = await import('../src/hub/manager.ts');
const { FRAME_CONTROL, FRAME_FILE, FrameDecoder, encodeControl, encodeFileFrame, decodeFileFrame } = await import(
  '../src/proto/frames.ts'
);

interface Control {
  t: string;
  id?: number;
  [k: string]: unknown;
}

test('реальный SFTP: mkdir, загрузка кусками, скачивание байт-в-байт, удаление', { skip: missing, timeout: 90_000 }, async (t) => {
  const db = openAndMigrate(config.dbPath);
  const vault = createVault({ keyFile: config.masterKeyFile });
  const app = await buildServer({ db, vault, fakeSessions: false });
  const dir = `/tmp/wssh-sftp-${Date.now()}`;
  let sessionId: string | null = null;

  t.after(async () => {
    if (sessionId) await killSession(db, sessionId).catch(() => {});
    await app.close();
    db.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { login: 'owner', password: 'very-secret-pass' },
  });
  const cookie = reg.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`).join('; ');

  const key = readFileSync(KEY_PATH!.replace(/^~/, process.env.HOME ?? ''), 'utf8');
  const cred = await app.inject({
    method: 'POST',
    url: '/api/credentials',
    headers: { cookie },
    payload: { label: 'test-key', kind: 'key', secret: key },
  });
  assert.equal(cred.statusCode, 200, cred.body);

  const host = await app.inject({
    method: 'POST',
    url: '/api/hosts',
    headers: { cookie },
    payload: { label: 'localhost-sshd', host: HOST, port: PORT, username: USER, credentialId: cred.json().id },
  });
  assert.equal(host.statusCode, 200, host.body);

  const created = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { cookie },
    payload: { hostId: host.json().id, rows: 24, cols: 80 },
  });
  assert.equal(created.statusCode, 201, created.body);
  sessionId = created.json().id;

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/session/${sessionId}?role=files`, { headers: { cookie } });

  const controls: Control[] = [];
  const files: { id: number; data: Buffer }[] = [];
  const decoder = new FrameDecoder();

  ws.on('message', (data: Buffer) => {
    for (const frame of decoder.push(Buffer.from(data))) {
      if (frame.type === FRAME_FILE) files.push(decodeFileFrame(frame));
      else if (frame.type === FRAME_CONTROL) controls.push(JSON.parse(frame.payload.toString('utf8')) as Control);
    }
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const waitCtl = async (pred: (m: Control) => boolean, what: string, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = controls.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`не дождались: ${what}. Пришло: ${JSON.stringify(controls.slice(-6))}`);
  };

  // 1. Домашний каталог читается по реальному SFTP, путь приходит нормализованным.
  ws.send(encodeControl({ t: 'fs.list', id: 1, path: '.' }));
  const home = await waitCtl((m) => m.t === 'fs.entries' && m.id === 1, 'листинг ~');
  assert.match(String(home.path), /^\//);
  assert.ok((home.entries as unknown[]).length > 0, 'домашний каталог не пуст');

  // 2. Каталог под тестовые файлы — внутри /tmp, чтобы не мусорить в ~ пользователя.
  ws.send(encodeControl({ t: 'fs.mkdir', id: 2, path: dir }));
  await waitCtl((m) => m.t === 'fs.ok' && m.id === 2, 'mkdir');

  // 3. Загрузка «фото» кусками: 256 КиБ + хвост, как это делает браузер.
  const photo = Buffer.alloc(300 * 1024 + 7);
  for (let i = 0; i < photo.length; i += 1) photo[i] = (i * 7) % 251;
  const chunk = 256 * 1024;

  ws.send(encodeControl({ t: 'fs.upload', id: 3, path: `${dir}/photo.jpg`, size: photo.length }));
  await waitCtl((m) => m.t === 'fs.ok' && m.id === 3, 'upload открыт');
  let sent = 0;
  for (let off = 0; off < photo.length; off += chunk) {
    const part = photo.subarray(off, off + chunk);
    sent += part.length;
    ws.send(encodeFileFrame(3, part));
    await waitCtl((m) => m.t === 'fs.ack' && m.id === 3 && m.received === sent, `ack ${sent}`);
  }
  ws.send(encodeControl({ t: 'fs.uploadEnd', id: 3 }));
  const uploaded = await waitCtl((m) => m.t === 'fs.done' && m.id === 3, 'upload завершён', 30_000);
  assert.equal(uploaded.bytes, photo.length);

  // 4. Скачивание возвращает те же байты — сравнение на стороне клиента, как в жизни.
  ws.send(encodeControl({ t: 'fs.download', id: 4, path: `${dir}/photo.jpg` }));
  await waitCtl((m) => m.t === 'fs.done' && m.id === 4, 'download завершён', 30_000);
  const got = Buffer.concat(files.filter((f) => f.id === 4).map((f) => f.data));
  assert.equal(got.length, photo.length);
  assert.deepEqual(got, photo);

  // 5. Листинг видит файл с точным размером, delete убирает каталог целиком.
  ws.send(encodeControl({ t: 'fs.list', id: 5, path: dir }));
  const listed = await waitCtl((m) => m.t === 'fs.entries' && m.id === 5, 'листинг каталога');
  const entry = (listed.entries as { name: string; size: number }[])[0];
  assert.equal(entry?.name, 'photo.jpg');
  assert.equal(entry?.size, photo.length);

  ws.send(encodeControl({ t: 'fs.delete', id: 6, path: `${dir}/photo.jpg` }));
  await waitCtl((m) => m.t === 'fs.ok' && m.id === 6, 'delete файла');
  ws.send(encodeControl({ t: 'fs.delete', id: 7, path: dir }));
  await waitCtl((m) => m.t === 'fs.ok' && m.id === 7, 'delete каталога');
});
