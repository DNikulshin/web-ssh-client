#!/usr/bin/env node
/**
 * Проверка камеры в живом браузере: Chromium с синтетическим видео вместо веб-камеры,
 * сервер в эхо-режиме (SSH нет, файлы живут в памяти воркера).
 *
 * Зачем отдельный скрипт, а не node --test: getUserMedia, canvas.toBlob и FileList
 * существуют только в браузере, и «камера отдала кадр» проверяется только там.
 * Playwright намеренно не в зависимостях проекта: это ручная проверка интерфейса.
 *
 *   WEB_SSH_FAKE_SESSIONS=true WEB_SSH_DATA_DIR=/tmp/wss-cam WEB_SSH_PORT=3111 node src/index.ts &
 *   PLAYWRIGHT_MODULE=/path/to/playwright node tools/check-camera.mjs
 *
 * Скриншоты кладутся в artifacts/shots/. Код выхода 1, если хоть одна проверка не прошла.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.BASE || 'http://127.0.0.1:3111';
const SHOTS = resolve(ROOT, 'artifacts/shots');
mkdirSync(SHOTS, { recursive: true });

const LOGIN = process.env.CHECK_LOGIN || 'owner';
const PASSWORD = process.env.CHECK_PASSWORD || 'correct-horse-battery';

const fails = [];
function ok(cond, label) {
  console.log(`${cond ? '✓' : '✗'} ${label}`);
  if (!cond) fails.push(label);
}

// Синтетическое видео: без этих флагов headless-браузер не даёт ни одной камеры.
const launchArgs = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
];

/** Большой PNG (4000×3000), чтобы проверить сжатие перед отправкой. */
async function makeBigPng(browser) {
  const page = await browser.newPage();
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 4000;
    canvas.height = 3000;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 4000, 3000);
    grad.addColorStop(0, '#1b2b44');
    grad.addColorStop(0.5, '#58a6ff');
    grad.addColorStop(1, '#0d1117');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4000, 3000);
    for (let i = 0; i < 200; i += 1) {
      ctx.fillStyle = `hsl(${i * 7} 70% 60% / 0.35)`;
      ctx.beginPath();
      ctx.arc((i * 397) % 4000, (i * 811) % 3000, 90, 0, Math.PI * 2);
      ctx.fill();
    }
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  });
  await page.close();
  const out = '/tmp/wide-photo.png';
  writeFileSync(out, Buffer.from(base64, 'base64'));
  return out;
}

async function login(page) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.fill('#auth-login', LOGIN);
  await page.fill('#auth-password', PASSWORD);
  await page.click('#auth-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
}

/** Добавляет демо-хост, если база пустая: скрипт не должен зависеть от прошлых прогонов. */
async function ensureHost(page) {
  await page.click('#btn-settings');
  await page.waitForSelector('#settings:not(.hidden)', { timeout: 5000 });
  const hasHost = await page.$('#list-hosts .rail-item');
  if (!hasHost) {
    await page.fill('#host-label', 'fake');
    await page.fill('#host-address', '127.0.0.1');
    await page.fill('#host-user', 'dev');
    await page.click('#form-host button[type=submit]');
    await page.waitForSelector('#list-hosts .rail-item', { timeout: 10000 });
  }
  await page.click('#btn-close-settings');
}

/**
 * Открывает сессию по первому хосту и ждёт именно новую активную вкладку.
 * «#tabs .tab» совпадает и с кнопкой «+», а сессия поднимается асинхронно
 * (POST + spawn воркера) — ждать появления класса мало.
 */
async function startSession(page, { mobile = false } = {}) {
  const before = await page.$$eval('#tabs .tab', (els) => els.map((e) => e.textContent));
  await page.click('#list-hosts .rail-item');
  await page.waitForFunction(
    (prev) =>
      [...document.querySelectorAll('#tabs .tab')].some((t) => !prev.includes(t.textContent)) &&
      document.querySelector('#tabs .tab.active') &&
      !prev.includes(document.querySelector('#tabs .tab.active').textContent),
    before,
    { timeout: 20000 },
  );
  // На телефоне рельс — drawer со scrim: пока он открыт, он перехватывает клики.
  if (mobile) await page.evaluate(() => document.querySelector('#scrim').click());
  await page.waitForTimeout(400);
}

async function openFiles(page) {
  await page.click('#btn-files');
  await page.waitForSelector('#files:not(.hidden)', { timeout: 10000 });
  await page.waitForSelector('#files-list .file-row', { timeout: 15000 });
}

const browser = await chromium.launch({ args: launchArgs });

// ── 1. Телефон 390×844: живая камера, серия снимков ────────────────────────────
const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera'] });
const phone = await phoneCtx.newPage();
const pageErrors = [];
phone.on('pageerror', (e) => pageErrors.push(e.message));

await login(phone);
await ensureHost(phone);
await phone.click('#btn-rail');
await phone.waitForSelector('#list-hosts .rail-item', { timeout: 15000 });
await startSession(phone, { mobile: true });
await openFiles(phone);
await phone.screenshot({ path: `${SHOTS}/files-sheet-mobile.png` });

await phone.click('#files-camera');
await phone.waitForSelector('#camera:not(.hidden)', { timeout: 5000 });
const frame = await phone.waitForFunction(
  () => {
    const v = document.querySelector('#cam-video');
    return v && v.videoWidth > 0 ? { w: v.videoWidth, h: v.videoHeight } : null;
  },
  { timeout: 15000 },
);
ok(true, `живая камера отдала кадр ${JSON.stringify(await frame.jsonValue())}`);
ok(!(await phone.isDisabled('#cam-shoot')), 'затвор активен, когда кадр готов');
ok(
  !(await phone.evaluate(() => document.querySelector('#cam-video').classList.contains('mirrored'))),
  'задняя камера не зеркалится',
);
await phone.screenshot({ path: `${SHOTS}/files-camera-live-mobile.png` });

await phone.click('#cam-shoot');
await phone.waitForFunction(
  () => [...document.querySelectorAll('#files-list .file-name')].some((e) => /^photo-\d{8}-\d{6}/.test(e.textContent)),
  { timeout: 20000 },
);
const shot1 = await phone.$$eval('#files-list .file-name', (els) =>
  els.map((e) => e.textContent).find((n) => /^photo-/.test(n)),
);
ok(/^photo-\d{8}-\d{6}\.jpg$/.test(shot1), `снимок лёг под именем ${shot1}`);

await phone.waitForTimeout(1100); // чтобы имя по секундам не совпало
await phone.click('#cam-shoot');
await phone.waitForFunction(
  () => [...document.querySelectorAll('#files-list .file-name')].filter((e) => /^photo-/.test(e.textContent)).length >= 2,
  { timeout: 20000 },
);
const shots = await phone.$$eval('#files-list .file-name', (els) =>
  els.map((e) => e.textContent).filter((n) => /^photo-/.test(n)),
);
ok(new Set(shots).size === shots.length, `серия не затирает кадры: ${shots.join(', ')}`);
const rows = await phone.$$eval('#files-list .file-row', (all) =>
  all
    .filter((r) => /^photo-/.test(r.querySelector('.file-name')?.textContent || ''))
    .map((r) => r.textContent.replace(/\s+/g, ' ').trim()),
);
ok(rows.length >= 2, `в списке ${rows.length} снимка: ${rows.join(' | ')}`);
await phone.screenshot({ path: `${SHOTS}/files-camera-after-shots-mobile.png` });

await phone.click('#btn-close-cam');
await phone.waitForTimeout(300);
ok(
  await phone.evaluate(() => document.querySelector('#cam-video').srcObject === null),
  'закрытие гасит поток (камера не остаётся включённой)',
);
ok(pageErrors.length === 0, `ошибок в консоли нет${pageErrors.length ? ': ' + pageErrors.join('; ') : ''}`);

// ── 2. Отказ в доступе: объяснение вместо пустого чёрного экрана ──────────────
const deniedCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const denied = await deniedCtx.newPage();
await denied.addInitScript(() => {
  navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
});
await login(denied);
await ensureHost(denied);
await denied.click('#btn-rail');
await denied.waitForSelector('#list-hosts .rail-item', { timeout: 15000 });
await startSession(denied, { mobile: true });
await openFiles(denied);
await denied.click('#files-camera');
await denied.waitForSelector('#camera:not(.hidden)', { timeout: 5000 });
await denied.waitForFunction(() => document.querySelector('#cam-note')?.textContent.includes('запрещён'), {
  timeout: 5000,
});
ok(true, 'при отказе видно объяснение и путь через штатную камеру');
ok(await denied.isDisabled('#cam-shoot'), 'при отказе затвор недоступен');
await denied.screenshot({ path: `${SHOTS}/files-camera-denied-mobile.png` });

// ── 3. Ноутбук 1440: большой PNG из галереи → сжатие перед отправкой ──────────
const big = await makeBigPng(browser);
const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const desk = await deskCtx.newPage();
await login(desk);
await ensureHost(desk);
await startSession(desk);
await openFiles(desk);
await desk.setInputFiles('#input-gallery', big);
await desk.waitForFunction(
  () => [...document.querySelectorAll('#files-list .file-name')].some((e) => e.textContent === 'wide-photo.jpg'),
  { timeout: 30000 },
);
const shrunk = await desk.evaluate(() => {
  const row = [...document.querySelectorAll('#files-list .file-row')].find(
    (r) => r.querySelector('.file-name')?.textContent === 'wide-photo.jpg',
  );
  return row ? row.textContent.replace(/\s+/g, ' ').trim() : null;
});
const rawKiB = Math.round(statSync(big).size / 1024);
ok(Boolean(shrunk), `PNG ${rawKiB} КиБ перекодирован в JPEG и загружен: ${shrunk}`);
await desk.screenshot({ path: `${SHOTS}/files-shrink-desktop.png` });

await browser.close();
console.log(`\n${fails.length === 0 ? 'ВСЁ ЗЕЛЁНОЕ' : `ПРОВАЛЫ: ${fails.join(' | ')}`}`);
process.exit(fails.length === 0 ? 0 : 1);
