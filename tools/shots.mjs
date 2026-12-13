#!/usr/bin/env node
/**
 * Снимки интерфейса для README и `artifacts/shots/index.html`. Сервер поднимается в
 * эхо-режиме, поэтому в терминале `[fake] tick N`: это настоящий xterm через настоящий
 * WebSocket и SQLite, просто вместо SSH — эхо-транспорт.
 *
 *   WEB_SSH_FAKE_SESSIONS=true WEB_SSH_DATA_DIR=/tmp/wss-shots WEB_SSH_PORT=3111 node src/index.ts &
 *   PLAYWRIGHT_MODULE=<путь к playwright/index.mjs> node tools/shots.mjs
 *
 * Playwright не в зависимостях проекта: снимки делаются вручную, когда меняется интерфейс.
 */
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'artifacts/shots');
const BASE = process.env.BASE || 'http://127.0.0.1:3111';
const LOGIN = process.env.CHECK_LOGIN || 'owner';
const PASSWORD = process.env.CHECK_PASSWORD || 'correct-horse-battery';

mkdirSync(OUT, { recursive: true });

// Синтетическая камера: иначе снимок панели камеры сделать нечем.
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});

async function prepare(page, hosts) {
  await page.goto(`${BASE}/`);
  await page.fill('#auth-login', LOGIN);
  await page.fill('#auth-password', PASSWORD);
  await page.click('#auth-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });

  await page.click('#btn-settings');
  await page.waitForSelector('#settings:not(.hidden)', { timeout: 5000 });
  for (const h of hosts) {
    if (await page.$(`#list-hosts .rail-item[title="${h.username}@${h.host}:${h.port}"]`)) continue;
    await page.fill('#host-label', h.label);
    await page.fill('#host-address', h.host);
    await page.fill('#host-port', String(h.port));
    await page.fill('#host-user', h.username);
    await page.click('#form-host button[type=submit]');
    await page.waitForTimeout(300);
  }
  await page.click('#btn-close-settings');
}

/**
 * Открывает консоль с этой меткой и дожидается активной вкладки. `reuse` — сначала искать
 * уже существующую сессию: второй снимок в той же базе иначе плодит «host #2».
 */
async function openConsole(page, label, { mobile = false, reuse = false } = {}) {
  if (mobile) await page.click('#btn-rail');
  await page.waitForSelector('#list-hosts .rail-item', { timeout: 10000 });
  const before = await page.$$eval('#tabs .tab', (els) => els.map((e) => e.textContent));
  const existing = reuse ? await page.$(`#list-sessions .rail-item:has-text("${label}")`) : null;
  await page.click(existing ? `#list-sessions .rail-item:has-text("${label}")` : `#list-hosts .rail-item:has-text("${label}")`);
  await page.waitForFunction(
    (prev) =>
      [...document.querySelectorAll('#tabs .tab')].some((t) => !prev.includes(t.textContent)) &&
      document.querySelector('#tabs .tab.active'),
    before,
    { timeout: 20000 },
  );
  if (mobile) await page.evaluate(() => document.querySelector('#scrim').click());
  await page.waitForTimeout(1200);
}

const HOSTS = [
  { label: 'prod-db-01', host: '10.0.0.14', port: 22, username: 'root' },
  { label: 'staging-web', host: '10.0.0.20', port: 22, username: 'deploy' },
];

// ── Десктоп: две консоли, активна первая ─────────────────────────────────────
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await prepare(page, HOSTS);
  await openConsole(page, 'prod-db-01');
  await openConsole(page, 'staging-web');
  // Возврат на первую вкладку кликом, а не новой консолью: иначе в списке сессий
  // появится третий экземпляр и заголовок получит суффикс «#N».
  await page.click('#tabs .tab:has-text("prod-db-01")');
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/desktop-1440.png` });
  await ctx.close();
}

// ── Телефон: терминал, drawer, панель файлов, камера ─────────────────────────
{
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    permissions: ['camera'],
  });
  const page = await ctx.newPage();
  await prepare(page, HOSTS);
  await openConsole(page, 'prod-db-01', { mobile: true, reuse: true });
  await page.screenshot({ path: `${OUT}/mobile-390.png` });

  await page.click('#btn-rail');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/mobile-drawer.png` });
  await page.evaluate(() => document.querySelector('#scrim').click());

  await page.click('#btn-files');
  await page.waitForSelector('#files-list .file-row', { timeout: 15000 });
  await page.screenshot({ path: `${OUT}/files-sheet-mobile.png` });

  await page.click('#files-camera');
  await page.waitForSelector('#camera:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('#cam-video')?.videoWidth > 0, { timeout: 15000 });
  await page.screenshot({ path: `${OUT}/files-camera-live-mobile.png` });
  await page.click('#cam-shoot');
  await page.waitForFunction(
    () => [...document.querySelectorAll('#files-list .file-name')].some((e) => /^photo-/.test(e.textContent)),
    { timeout: 20000 },
  );
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/files-camera-after-shots-mobile.png` });
  await ctx.close();
}

await browser.close();
console.log(`снимки обновлены: ${OUT}`);
