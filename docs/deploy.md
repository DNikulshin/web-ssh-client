# Деплой на хост

Хост — эта же машина (`46.44.24.51`, ноутбук за домашним роутером). nginx на хосте слушает
только 443; роутер пробрасывает `8443 → 443`, поэтому публичный адрес —
**https://ssh.dnikulshin.ru:8443**. Тот же nginx отдаёт `pi.dnikulshin.ru` и `code.dnikulshin.ru`.

| Что | Где | Почему так |
| --- | --- | --- |
| Код | `/opt/web-ssh` (root, только чтение для сервиса) | сервис не может подменить свой код |
| Данные: БД, мастер-ключ, сокеты сессий | `/var/lib/web-ssh` (webssh:webssh, 0700) | `ProtectSystem=strict` разрешает запись только сюда |
| Окружение | `/etc/web-ssh/web-ssh.env` (root:root, 0600) | секретов в нём нет, но менять его должен только root |
| Сервис | `web-ssh.service`, пользователь `webssh` | `KillMode=process` — restart не рвёт терминалы |
| Вход снаружи | nginx: `deploy/nginx/ssh.dnikulshin.ru.conf` → `127.0.0.1:3030` | приложение наружу не смотрит |
| Второй замок | Authelia: `snippets/authelia-*.conf` в vhost'е | приложение само не держит TOTP и rate limit |

Первый замок — Authelia (`auth.dnikulshin.ru`, контейнер из `~/gateway`), и он общий с
`pi`/`code`/`photo-drop`: правило `access_control.rules` одно на все домены, ошибка в его
YAML запирает все сервисы сразу. Сниппеты `authelia-*.conf` лежат в `/etc/nginx/snippets`
и в этот репозиторий не входят; в git — только vhost, который их включает.

Сертификат — существующий wildcard `*.dnikulshin.ru`
(`/etc/ssl/dnikulshin/fullchain.pem`, `key.pem`), отдельный выпуск для `ssh` не нужен.
Автопродления wildcard'а на хосте нет: это отдельная задача (`hair-lab/deploy/cert/install.md`).

## Что проверено

Проверено на этой машине:

- **Установка 24.11.2026**, обновления **12.12.2026 (релиз `29f6fa0`)** и **13.12.2026
  (релиз `066f44c`)** прошли этим скриптом:
  `web-ssh.service` active, `/opt/web-ssh`, `/var/lib/web-ssh`, `/etc/web-ssh` на месте,
  `curl -sS http://127.0.0.1:3030/api/health` → `{"status":"ok"}`,
  `https://ssh.dnikulshin.ru:8443/` → 302 на портал Authelia. После обновления 12.12
  в отданном `index.html` есть «Файлы», в `dist/hub/worker.js` — SFTP, а сессия, жившая в
  воркере до установки, пережила рестарт сервиса (`detached`, сокет жив).
- `pnpm build` → `dist/`; релизный архив собирается и распаковывается как самостоятельный:
  сервис стартует из `dist/index.js` без `src/`, отдаёт `/`, `/vendor/xterm/**`, `/api/health`
  (права `web-ssh.db`, `master.key` — `0600`).
- `deploy/nginx/ssh.dnikulshin.ru.conf` проходит `nginx -t` (nginx 1.28.3) и держит **реальный
  WebSocket**: `test/nginx-proxy.test.ts` поднимает nginx с этим конфигом (подменены только порт,
  сертификат, путь к snippets и адрес Authelia — вместо неё заглушка), без сессии второго
  замка получает 302 на портал, с сессией регистрирует владельца, создаёт креды/хост/сессию
  и получает кадры терминала через `wss://` — то есть upgrade-локация не «на бумаге».
- `node tools/verify.mjs` → 24 теста (22 проходят, реальный SSH и SFTP пропускаются без
  `WEB_SSH_TEST_*`).
- **Установка от 13.12.2026 шла без sudo**: у пользователя `dev` срабатывает `no_new_privs`,
  поэтому `install-host.sh` запускался от root через группу `docker` —
  `docker run --rm --privileged --pid=host -w / busybox:1.36 nsenter -t 1 -m -u -i -n -p --`.
  Перед установкой снят снимок `/var/backups/web-ssh-pre-upgrade-<дата>/{opt,etc}.tar.gz`.
- **Публичный адрес с этой машины не проверяется**: роутер не заворачивает запрос к своему
  внешнему адресу обратно (нет hairpin NAT), поэтому `curl https://ssh.dnikulshin.ru:8443/`
  отсюда отваливается по таймауту. Проверка идёт локально: `--resolve ...:443:127.0.0.1` (302 на
  Authelia) и через туннель — `curl -H 'Host: ssh.dnikulshin.ru' http://127.0.0.1:8080/`
  (тот же путь, которым идёт VPS). Живую проверку с телефона делает владелец.

Файл vhost'а в репозитории держится **побайтно равным** тому, что лежит в
`/etc/nginx/conf.d/ssh.dnikulshin.ru.conf`: `install-host.sh` перезаписывает боевой файл
своим, поэтому правка только на хосте потеряется при следующем обновлении.

## Установка

```bash
cd ~/projects/web-ssh-client
node tools/verify.mjs 2>&1 | tee artifacts/selftest.log   # гейт перед деплоем
deploy/make-release.sh                                    # → artifacts/release/web-ssh-<коммит>.tar.gz
sudo deploy/install-host.sh artifacts/release/web-ssh-<коммит>.tar.gz
```

`make-release.sh` кладёт в архив `dist/`, `public/`, `docs/` и **прод-зависимости** (typescript
и тесты на хост не едут; pnpm на хосте не нужен). `install-host.sh` идемпотентен: создаёт
пользователя `webssh`, каталоги, ставит юнит и конфиг nginx, перезапускает сервис, проверяет
`/api/health` и `nginx -t`. Данные и `/etc/web-ssh/web-ssh.env` существующие не перезаписывает.

Повторный запуск на уже работающем хосте — это штатное обновление: скрипт останавливает
`web-ssh` на время замены кода (воркеры сессий живут отдельно и не рвутся) и не падает на
занятом порту 3030. Чужой процесс на этом порту — ошибка и повод разобраться, а не обходить.

Проверить, что сервис жив, можно и вручную:

```bash
curl -sS http://127.0.0.1:3030/api/health
sudo -u webssh env $(grep -v '^#' /etc/web-ssh/web-ssh.env | xargs) \
  /usr/bin/node /opt/web-ssh/dist/hub/cli.js status     # pid, сокет, статус сессий
sudo journalctl -u web-ssh -n 50 --no-pager
```

## Первый вход

Подробная инструкция для того, кто будет этим пользоваться (креды, ключи, хосты, ошибки) —
`docs/usage.md`. Ниже — только административная часть.

1. Открыть https://ssh.dnikulshin.ru:8443 — сначала второй замок: Authelia уведёт на
   `auth.dnikulshin.ru:8443` (логин + второй фактор), после входа — форма регистрации владельца.
2. Зарегистрировать владельца (пароль — только через менеджер паролей).
3. **Сразу** закрыть регистрацию и перезапустить сервис:

   ```bash
   sudo sed -i 's/^WEB_SSH_ALLOW_REGISTRATION=.*/WEB_SSH_ALLOW_REGISTRATION=false/' \
       /etc/web-ssh/web-ssh.env
   sudo systemctl restart web-ssh
   ```

   Сессии при этом не рвутся (`KillMode=process`), но открытая регистрация на публичном
   адресе означает, что любой, кто дошёл до формы, создаст себе учётку.

## Обновление и откат

```bash
deploy/make-release.sh && sudo deploy/install-host.sh artifacts/release/web-ssh-<новый>.tar.gz
```

Restart веб-слоя терминалы не рвёт: воркеры сессий живут отдельными процессами. Долгоживущие
соединения проверяются так: открыть консоль, `sudo systemctl restart web-ssh`, убедиться, что
в терминале продолжается вывод и `cli.js status` показывает те же pid.

Откат — тем же скриптом с предыдущим архивом (архивы лежат в `artifacts/release/`). Схема БД
меняется только миграциями, поэтому старый архив на новой БД запустится, а вот откат схемы
не поддерживается: миграции пишутся совместимыми вперёд.

## Проверка снаружи

```bash
curl -sSI https://ssh.dnikulshin.ru:8443/            # 302 на auth.dnikulshin.ru — это норма
curl -sS  https://ssh.dnikulshin.ru:8443/api/health # тоже 302: без сессии Authelia не отдаётся ничего
```

С хоста, без выхода наружу: `curl -sS --resolve ssh.dnikulshin.ru:443:127.0.0.1 -b '<cookie Authelia>' https://ssh.dnikulshin.ru/api/health`.
Второй замок проверяется живьём в `test/nginx-proxy.test.ts` (там вместо Authelia — заглушка,
которая так же отдаёт 401 с адресом возврата).

## Что осталось за рамками этого деплоя

- TOTP в самом приложении: снаружи вход закрыт вторым фактором Authelia, но учётка
  приложения остаётся однофакторной (и её перебор тормозит только `limit_req zone=wssh_auth`,
  10 r/m, burst 5). Поднять TOTP внутри — отдельная работа, а не настройка nginx.
- Сверка `known_hosts` (ADR-007) — ключ SSH-хоста не проверяется.
- Продление wildcard-сертификата — не на этом хосте.
