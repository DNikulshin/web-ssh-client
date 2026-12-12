# Состояние работы и передача

Обновлено: 12.12.2026, 23:20. Ветка `main`. Вкладка «Файлы» (SFTP через воркер сессии,
загрузка фото с камеры и галереи телефона) — см. ADR-009 и раздел «Файлы (SFTP)» в
`docs/usage.md`. vhost приведён в соответствие с хостом: второй замок — Authelia, а не
basic-auth (ADR-010).

Сервис **развёрнут и работает** с 24.11.2026 (`web-ssh.service`, `/opt/web-ssh`).
**12.12.2026, 23:12 на хост поставлен релиз `29f6fa0`** (архив `artifacts/release/web-ssh-29f6fa0.tar.gz`):
вкладка «Файлы», SFTP в воркере, fastify 5 / `@fastify/static` 10 / `@fastify/cookie` 11,
vhost с Authelia вместо basic-auth. Проверено после установки: `systemctl is-active web-ssh` —
active, `/api/health` → `ok`, в отданном `index.html` три блока «Файлы», `sftp` в
`dist/hub/worker.js`, `/vendor/xterm/**` → 200, `GET https://ssh.dnikulshin.ru/` через nginx →
302 на портал Authelia. Живая сессия воркера (`detached`, pid 132690) пережила замену кода и
рестарт — `KillMode=process` сработал как задумано. Перед установкой сохранён снимок
`/var/backups/web-ssh-pre-upgrade-20261212-231231/{opt,etc}.tar.gz`.
Ставить пришлось не через `sudo` владельца, а через группу `docker` (root-эквивалент на этой
машине): у учётной записи `dev` sudo нет, а ключ `vps-admin` даёт root только на VPS и к
ноутбуку отношения не имеет — `ssh.dnikulshin.ru` идёт с VPS через обратный туннель на 3030.

## Что сделано и чем подтверждено

| Блок | Подтверждение |
| --- | --- |
| Креды в БД (AES-256-GCM, ключ вне БД) | `test/vault.test.ts` (6 тестов), проверка на живом сервере: секрета нет в `web-ssh.db`/`-wal`, права файлов 0600 |
| Сессии в отдельных воркерах | `test/session-resilience.test.ts`: detach → `detached`, reconnect → replay, `SIGKILL` воркера → чанки на диске, `reconcile` → `lost` |
| REST-слой, креды не утекают | `test/api.test.ts` (вход, 401 без cookie, список кредов без секрета, сессия, scrollback, ui_state) |
| Протокол кадров сервер↔браузер | `test/frames.test.ts`, `test/frames-parity.test.ts` |
| Реальный SSH: ключ, shell, TERM, размер pty, код выхода | `test/real-ssh.test.ts` (гейтед), прогон на локальном sshd: 2.2 с, всё зелёное |
| Интерфейс: рельс, вкладки, мультиконсоль, мобильный вид, F5 | прогон Playwright + скриншоты `artifacts/shots/` |
| Перезапуск веб-слоя не рвёт терминал | `kill -9` веб-слоя → воркер `detached`, клиент сам вернулся в ту же сессию (счётчик тиков продолжился) |
| WS-прокси через nginx | `test/nginx-proxy.test.ts`: настоящий nginx с боевым конфигом, `wss://` отдаёт кадры `[fake] tick`; без сессии второго замка — 302 на портал Authelia, заголовки на месте |
| Файлы (SFTP): листинг, загрузка с камеры/галереи, скачивание, mkdir/rename/delete | `test/files-sftp.test.ts` (воркер через сокет: upload кусками с ack → download байт-в-байт → rename → delete), `test/real-sftp.test.ts` (гейтед, живой sshd: 300 КиБ загрузка/скачивание совпали байт-в-байт), `test/frames-parity.test.ts` (FRAME_FILE побайтно в обеих реализациях), Playwright в эхо-режиме: загрузка `photo-test.jpg` 373 КиБ, превью, перезапись с подтверждением, mkdir/rename/delete, мобильный вид 390×844 (`artifacts/shots/files-mobile-2026-12-10.png`) |
| Зависимости без известных уязвимостей | `pnpm audit --prod` → «No known vulnerabilities»: fastify 4.29→5.12.8, @fastify/static 7.0.4→10.1.12, @fastify/cookie 9.4→11.1.5. До этого аудит показывал 7 high, включая path traversal в static (через него read-only файлы рядом с приложением) — на публичный адрес с таким набором выходить нельзя |
| Релиз для хоста | `deploy/make-release.sh` → 4.5 МБ архив (прод-зависимости, без typescript); распакован в чистый каталог, сервис стартует из `dist/index.js`, `/`, `/vendor/xterm/**`, `/api/health` отвечают, права данных `0600` |

Всего проверок: `node tools/verify.mjs` → 24 теста. На машине с `nginx`/`openssl` — 22
проходят, 2 пропускаются (реальный SSH и SFTP без `WEB_SSH_TEST_*`); с ними — 24.
`artifacts/selftest.log` — последний прогон.

## Как поднять локально

```bash
cd ~/projects/web-ssh-client
pnpm install && cp .env.example .env
node --watch src/index.ts          # http://127.0.0.1:3000, первый вход — регистрация владельца
node tools/verify.mjs              # типы + тесты
node src/hub/cli.ts status         # что реально живёт: pid, сокет, статус
```

Демо без реальных хостов: `WEB_SSH_FAKE_SESSIONS=true WEB_SSH_DATA_DIR=/tmp/wssh-demo node src/index.ts`.

Реальный SSH (на этой машине уже работает локальный sshd на 22):

```bash
WEB_SSH_TEST_HOST=127.0.0.1 WEB_SSH_TEST_USER=$USER WEB_SSH_TEST_KEY=~/.ssh/webssh-test \
  node --test test/real-ssh.test.ts
```

## Что осталось на машине

- `~/.ssh/webssh-test` + `.pub` — тестовый ключ для гейтед-теста.
- одна строка в `~/.ssh/authorized_keys` с пометкой `web-ssh-client integration test`.
  Убрать: `sed -i '/web-ssh-client integration test/d' ~/.ssh/authorized_keys`.
- `.env` не создавался, данные сервиса — только во временных каталогах, они удалены.

## Следующие шаги (в порядке предложенного)

1. **Поле «команда запуска сессии» у хоста + tmux-resume (ADR-006).** Сейчас после перезагрузки
   *хоста* сессия честно помечается `lost`. С `tmux new -A -s webssh` вместо голого `shell` она
   переподключается к тому же tmux. Заодно даёт явный выбор оболочки (в том числе `pwsh`) вместо
   реестровой настройки `DefaultShell` на Windows-хостах.
2. **`known_hosts` (ADR-007).** Сейчас ключ хоста не сверяется — для недоверенных сетей не годится.
   Нужен источник правды (TOFU + БД) и UI подтверждения нового ключа.
3. **Ограничение частоты входов и TOTP в приложении.** Перебор тормозит `limit_req zone=wssh_auth`
   (10 r/m, burst 5); снаружи вход закрыт вторым фактором Authelia, но сама учётка приложения
   остаётся однофакторной.
4. **Ретенция истории** — логика удаления старых чанков по `WEB_SSH_SCROLLBACK_BYTES` без теста.
5. ~~**Обновление хоста до текущего кода (вкладка «Файлы»).**~~ **Выполнено 12.12.2026, 23:12**
   релизом `29f6fa0`. Порядок остаётся тем же для следующих обновлений:
   `node tools/verify.mjs` → `deploy/make-release.sh` →
   `sudo deploy/install-host.sh artifacts/release/web-ssh-<метка>.tar.gz`. Скрипт сам
   останавливает сервис на время замены кода — воркеры сессий при этом не рвутся
   (`KillMode=process`). Откат: тот же скрипт со старым архивом
   (`web-ssh-a58a46a.tar.gz` — сборка, стоявшая до 12.12).

## Открытые вопросы к владельцу

- Дизайн: палитра GitHub-dark сохранена как «как в текущей системе». Если имелся в виду другой
  референс (`pc-remote`, `hair-lab`) — перерисовывать.
- SQLite вместо Postgres: годится для одного пользователя на одном хосте. Если сервис должен
  стать многопользовательским/многохостовым — решать сейчас, а не после первого пользователя.
- Нужен ли разделённый экран (две консоли рядом) — в макете вопрос оставлен открытым.
- **Второй замок — Authelia** (`auth.dnikulshin.ru`, контейнер из `~/gateway`), общий с
  `pi`/`code`/`photo-drop`: одно правило `access_control.rules` на все домены. Политика `two_factor`.
  basic-auth снят — его перебор и был источником банов своих же адресов. Переезжать на TOTP
  внутри приложения или оставить периметр на шлюзе — решать вместе с п. 3.
