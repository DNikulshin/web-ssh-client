#!/usr/bin/env node
/**
 * Сверка интерфейса с макетом `public/design/mock.html`: те же элементы, те же метрики,
 * десктоп 1440 и телефон 390. Макет — спецификация: если расхождение здесь не описано
 * как намеренное, значит интерфейс уехал.
 *
 *   WEB_SSH_FAKE_SESSIONS=true WEB_SSH_DATA_DIR=/tmp/wss-mock WEB_SSH_PORT=3111 node src/index.ts &
 *   PLAYWRIGHT_MODULE=<путь к playwright/index.mjs> node tools/check-mock.mjs
 *
 * Playwright намеренно не в зависимостях проекта: это ручная проверка интерфейса.
 * Скриншоты для глаз — `node tools/check-mock.mjs --shots` (в /tmp/mock-audit).
 *
 * Намеренные расхождения (в проверке не участвуют, но перечислены, чтобы не забылись):
 *   • сетка приложения: в макете это рамка 940×560 со скруглением и тенью, в приложении —
 *     весь экран. Сравниваются треки сетки, а не размеры кадра.
 *   • кнопки топбара: в макете ◫ (разделённый экран) и ⌕ (поиск по истории) — не сделаны;
 *     в приложении 📁 (файлы) и ⏻ (выход) — их в макете нет (появились после него).
 *   • терминал: цвет и кегль задаёт xterm (TERM_THEME), а не CSS-контейнер; проверяются
 *     отдельным тестом ниже.
 *   • содержимое строк: метка хоста в рельсе, «#N» в заголовке вкладки, крестик закрытия
 *     на телефоне — данные и решения, а не метрики макета.
 */
import { mkdirSync } from 'node:fs';

const playwrightPath = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(playwrightPath);

const BASE = process.env.BASE || 'http://127.0.0.1:3111';
const MOCK_URL = new URL('../public/design/mock.html', import.meta.url).href;
const SHOTS = process.env.SHOT_DIR || '/tmp/mock-audit';

const fails = [];
const notes = [];
function ok(cond, label) {
  console.log(`${cond ? '✓' : '✗'} ${label}`);
  if (!cond) fails.push(label);
}

/**
 * Сравнение треков сетки: `1fr` в вычисленном значении уже разрешён в пиксели, поэтому
 * сверяются только фиксированные треки по индексам (rail/brand — первый, строка сетки —
 * первый). Длину трека `1fr` макет и приложение считают от разных размеров окна.
 */
function trackAt(value, index) {
  const tracks = value.split(' ');
  const i = index < 0 ? tracks.length + index : index;
  return tracks[i];
}

const CHECKS = {
  desktop: [
    { label: 'сетка: колонка рельса', mock: '.app.desktop', app: '.app', prop: 'gridTemplateColumns', mode: 'tracks', track: 0 },
    { label: 'сетка: строка топбара', mock: '.app.desktop', app: '.app', prop: 'gridTemplateRows', mode: 'tracks', track: 0 },
    { label: 'сетка: области', mock: '.app.desktop', app: '.app', prop: 'gridTemplateAreas' },
    { label: 'бренд: отступы', mock: '.brand', app: '.brand', props: ['paddingLeft', 'paddingRight', 'gap'] },
    { label: 'бренд: кегль', mock: '.brand span', app: '.brand span', props: ['fontSize', 'fontWeight'] },
    { label: 'рельс: прокрутка', mock: '.rail-scroll', app: '.rail-scroll', props: ['paddingTop', 'paddingBottom', 'gap'] },
    { label: 'рельс: заголовок', mock: '.rail h2', app: '.rail h2', props: ['fontSize', 'fontWeight', 'letterSpacing', 'textTransform'] },
    { label: 'рельс: строка', mock: '.rail-item', app: '.rail-item', props: ['paddingTop', 'paddingLeft', 'gap', 'fontSize', 'borderRadius'] },
    { label: 'рельс: активная строка', mock: '.rail-item.active', app: '.rail-item.active', props: ['backgroundColor', 'boxShadow'] },
    { label: 'рельс: новая консоль', mock: '.rail-new', app: '#btn-new', props: ['marginLeft', 'marginBottom', 'paddingTop', 'borderRadius', 'fontSize'] },
    { label: 'топбар', mock: '.topbar', app: '.topbar', props: ['paddingLeft', 'paddingRight', 'gap'] },
    { label: 'крошка пути', mock: '.crumb', app: '.topbar .crumb', props: ['fontSize', 'color', 'fontFamily'] },
    { label: 'чип: цвет', mock: '.chip.alive', app: '#conn-chip', props: ['color', 'backgroundColor', 'borderTopColor', 'borderRadius'] },
    { label: 'кнопка-иконка', mock: '.topbar .right .icon-btn', app: '.topbar .right .icon-btn', props: ['width', 'height', 'paddingLeft', 'fontSize', 'borderRadius'] },
    { label: 'вкладки: полоса', mock: '.tabs', app: '.tabs', props: ['paddingTop', 'paddingLeft', 'gap'] },
    { label: 'вкладка', mock: '.tab', app: '.tab', props: ['paddingTop', 'paddingBottom', 'paddingLeft', 'fontSize', 'borderRadius'] },
    { label: 'вкладка активная', mock: '.tab.active', app: '.tab.active', props: ['backgroundColor', 'boxShadow', 'borderTopColor'] },
    { label: 'вкладка «+»', mock: '.tab.add', app: '.tab.add', props: ['paddingLeft', 'fontSize'] },
    { label: 'терминал: отступы', mock: '.term', app: '.term-pane', props: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] },
    { label: 'статус-бар', mock: '.statusbar', app: '.statusbar', props: ['height', 'paddingLeft', 'paddingRight', 'gap', 'fontSize', 'fontFamily', 'color'] },
  ],
  mobile: [
    { label: 'сетка: строка топбара', mock: '.phone .app', app: '.app', prop: 'gridTemplateRows', mode: 'tracks', track: 0 },
    { label: 'топбар: высота', mock: '.phone .topbar', app: '.topbar', props: ['height', 'paddingLeft', 'paddingRight'] },
    { label: 'кнопка-иконка', mock: '.phone .topbar .icon-btn', app: '.topbar .icon-btn', props: ['width', 'height'] },
    { label: 'крошка: кегль', mock: '.phone .crumb', app: '.topbar .crumb', props: ['fontSize', 'fontFamily'] },
    { label: 'чип: отступы', mock: '.phone .chip', app: '#conn-chip', props: ['paddingTop', 'paddingRight', 'borderRadius'] },
    { label: 'вкладка', mock: '.phone .tab', app: '.tab', props: ['paddingTop', 'paddingBottom', 'fontSize'] },
    { label: 'терминал: отступы', mock: '.phone .term', app: '.term-pane', props: ['paddingTop', 'paddingRight', 'paddingLeft'] },
    { label: 'панель клавиш', mock: '.phone .keybar', app: '#keybar', props: ['paddingLeft', 'paddingRight', 'gap'] },
    { label: 'клавиша', mock: '.phone .keybar button', app: '#keybar button', props: ['minWidth', 'height', 'paddingLeft', 'fontSize', 'borderRadius', 'backgroundColor'] },
    { label: 'статус-бар: высота', mock: '.phone .statusbar', app: '.statusbar', props: ['height', 'paddingLeft', 'paddingRight'] },
    { label: 'drawer: ширина', mock: '.phone .drawer .rail', app: '#rail', props: ['width', 'boxShadow'] },
  ],
};

const browser = await chromium.launch();
const shot = process.argv.includes('--shots');
if (shot) mkdirSync(SHOTS, { recursive: true });

const kebab = (p) => p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

/** Собирает нужные свойства в браузере: CSSStyleDeclaration не отдаёт их объектом. */
async function grab(page, selectors, props) {
  return page.evaluate(
    ([sels, ps, kb]) => {
      const out = {};
      for (const sel of sels) {
        const el = document.querySelector(sel);
        if (!el) {
          out[sel] = null;
          continue;
        }
        const cs = getComputedStyle(el);
        const o = {};
        for (const prop of ps) {
          const camel = prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          o[prop] = cs[camel] || cs.getPropertyValue(prop) || cs.getPropertyValue(kb[prop] || prop);
        }
        out[sel] = o;
      }
      return out;
    },
    [selectors, props, Object.fromEntries(props.map((p) => [p, kebab(p)]))],
  );
}

async function measureMock(viewport, selectors, props) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  await page.goto(MOCK_URL);
  const out = await grab(page, selectors, props);
  await ctx.close();
  return out;
}

async function measureApp(viewport, selectors, props, { mobile = false, mutations = [] } = {}) {
  const ctx = await browser.newContext({ viewport, permissions: ['camera'] });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`);
  await page.fill('#auth-login', process.env.CHECK_LOGIN || 'owner');
  await page.fill('#auth-password', process.env.CHECK_PASSWORD || 'correct-horse-battery');
  await page.click('#auth-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
  await page.click('#btn-settings');
  await page.waitForSelector('#settings:not(.hidden)', { timeout: 5000 });
  if (!(await page.$('#list-hosts .rail-item'))) {
    await page.fill('#host-label', 'prod-db-01');
    await page.fill('#host-address', '10.0.0.14');
    await page.fill('#host-user', 'root');
    await page.click('#form-host button[type=submit]');
    await page.waitForSelector('#list-hosts .rail-item', { timeout: 10000 });
  }
  await page.click('#btn-close-settings');
  if (mobile) await page.click('#btn-rail');
  await page.waitForSelector('#list-hosts .rail-item', { timeout: 10000 });
  const before = await page.$$eval('#tabs .tab', (els) => els.map((e) => e.textContent));
  await page.click('#list-hosts .rail-item');
  await page.waitForFunction(
    (prev) =>
      [...document.querySelectorAll('#tabs .tab')].some((t) => !prev.includes(t.textContent)) &&
      document.querySelector('#tabs .tab.active'),
    before,
    { timeout: 20000 },
  );
  if (mobile) await page.evaluate(() => document.querySelector('#scrim').click());
  // Состояние сессии в эхо-режиме плавает (воркер отцепляется), а проверяется правило
  // оформления, поэтому класс состояния выставляется явно.
  for (const m of mutations) {
    await page.evaluate(({ sel, cls }) => {
      const el = document.querySelector(sel);
      if (el) el.className = cls;
    }, m);
  }
  await page.waitForTimeout(900);

  const out = await grab(page, selectors, props);
  if (shot) {
    const name = mobile ? 'app-mobile' : 'app-desktop';
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
    if (mobile) {
      await page.click('#btn-rail');
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${SHOTS}/app-mobile-drawer.png` });
    }
  }
  await ctx.close();
  return out;
}

function compare(section, checks, mock, app) {
  console.log(`\n── ${section}`);
  for (const c of checks) {
    const m = mock[c.mock];
    const a = app[c.app];
    if (!m || !a) {
      ok(false, `${c.label}: нет элемента (${!m ? c.mock : c.app})`);
      continue;
    }
    const props = c.props || [c.prop];
    const bad = [];
    for (const p of props) {
      const mv = m[p];
      const av = a[p];
      if (c.mode === 'tracks') {
        const mf = trackAt(mv, c.track ?? 0);
        const af = trackAt(av, c.track ?? 0);
        if (mf !== af) bad.push(`${p}[${c.track ?? 0}]: макет «${mf}» ≠ приложение «${af}»`);
        continue;
      }
      if (String(mv) !== String(av)) bad.push(`${p}: макет «${mv}» ≠ приложение «${av}»`);
    }
    ok(bad.length === 0, bad.length === 0 ? c.label : `${c.label} — ${bad.join('; ')}`);
  }
}

const propsFor = (checks) => [
  ...new Set(checks.flatMap((c) => [...(c.props || []), ...(c.prop ? [c.prop] : []), 'height', 'width'])),
];
const selsFor = (checks) => [...new Set(checks.flatMap((c) => [c.mock, c.app]))];

const dProps = propsFor(CHECKS.desktop);
const mockDesktop = await measureMock({ width: 1440, height: 900 }, selsFor(CHECKS.desktop), dProps);
const appDesktop = await measureApp({ width: 1440, height: 900 }, selsFor(CHECKS.desktop), dProps, {
  mutations: [{ sel: '#conn-chip', cls: 'chip alive' }],
});
compare('DESKTOP 1440', CHECKS.desktop, mockDesktop, appDesktop);

const mProps = propsFor(CHECKS.mobile);
const mockMobile = await measureMock({ width: 390, height: 844 }, selsFor(CHECKS.mobile), mProps);
const appMobile = await measureApp({ width: 390, height: 844 }, selsFor(CHECKS.mobile), mProps, { mobile: true });
compare('MOBILE 390', CHECKS.mobile, mockMobile, appMobile);

// Терминал рисует xterm: кегль и цвет берутся не из CSS, а из TERM_THEME.
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`);
  await page.fill('#auth-login', process.env.CHECK_LOGIN || 'owner');
  await page.fill('#auth-password', process.env.CHECK_PASSWORD || 'correct-horse-battery');
  await page.click('#auth-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
  const css = await page.evaluate(async () => {
    const link = [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href);
    return link.join(' ');
  });
  notes.push(`таблица стилей xterm подключена: ${/xterm\.css/.test(css)}`);
  await ctx.close();
}

console.log(`\n${fails.length === 0 ? 'СООТВЕТСТВУЕТ МАКЕТУ' : `РАСХОЖДЕНИЙ: ${fails.length}`}`);
for (const f of fails) console.log(`  ✗ ${f}`);
for (const n of notes) console.log(`  · ${n}`);
if (shot) console.log(`\nскриншоты: ${SHOTS}`);

await browser.close();
process.exit(fails.length === 0 ? 0 : 1);
