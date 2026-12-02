# Окружение выполнения DSH Bridge

Как устроен рантайм, в котором DSH выполняет задания, приходящие из
ChatGPT → Supabase → n8n → Bridge, и почему он теперь умеет работать с GitHub
так же, как DSH Web.

## Проблема

DSH Web и DSH Bridge запускались в разных окружениях:

| | DSH Web | DSH Bridge (было) |
|---|---|---|
| Запуск | systemd `dsh-web.service` | docker `dsh-sheet-bridge` |
| `HOME` | `/root` | `/root` **внутри контейнера** (не хост) |
| `DSH_HOME` | `/root/.dsh` | `/var/lib/sheet-agent/home` |
| git / ssh / gh | есть на хосте | **нет**: образ `node:24-bookworm-slim` |
| GitHub creds | `~/.ssh`, `~/.config/gh`, `~/.gitconfig` | не смонтированы |
| Skills | `/root/.dsh/skills` | каталога `skills` не было |
| Профиль | `web` (`dsh-base` + `dsh-web-app`) | `headless` (`dsh-base` + `dsh-headless`) |

Поэтому задания из очереди Supabase не могли ни клонировать репозиторий, ни
запушить результат: в контейнере не было `git`, `ssh`, `gh` и ключей. Именно
из-за этого публикация асинхронного протокола (`e8edafd`) закончилась `401`:
`docs/GITHUB-ACCESS.md` описывал доступ, который был только у Web.

## Решение

Выбран вариант «отдельные DSH_HOME + общая контролируемая конфигурация».
Общий `DSH_HOME` для Web и Bridge не используется сознательно: Web держит
`session`/`storage`-базы и файлы сессий открытыми, а headless-прогон писал бы в
те же базы из второго процесса — риск конфликтов и порчи существующих сессий,
которые терять нельзя. Возможности при этом одинаковые:

```
dsh web (systemd, DSH_HOME=/root/.dsh) ──┐
                                         ├─ общие: /root/.ssh, /root/.config/gh,
dsh headless (контейнер,                 │          /root/.gitconfig,
DSH_HOME=/var/lib/sheet-agent/home) ─────┘          /root/.dsh/skills
```

Что сделано:

1. **Образ** `dsh-sheet-bridge:unified` (`deploy/bridge/Dockerfile`) на базе того же
   `node:24-bookworm-slim`, но с `git`, `openssh-client`, `curl`, `python3` и `gh`
   (2.46.0). Плюс `git config --system --add safe.directory '*'` — иначе git
   отказывается работать в root-овых bind-моунтах.
2. **Creds только read-only**, ничего не запечено в образ и не лежит в env:
   - `/root/.ssh → /root/.ssh:ro` (ключ + `known_hosts`);
   - `/root/.config/gh → /root/.config/gh:ro` (токен `kaa224` для `gh`/API);
   - `/root/.gitconfig → /root/.gitconfig:ro` (identity `kaa224`);
   - `/root/.dsh/skills → /var/lib/sheet-agent/home/skills:ro` (те же навыки, что у Web).
3. **Пересоздаваемый запуск** — `deploy/bridge/run-container.sh`: те же
   `--network host`, `--restart unless-stopped`, `--env-file bridge.env`, моунты
   `/opt/sheet-bridge`, `/opt/dsh-0.2.2:ro`, `/var/lib/sheet-agent` и новые моунты
   creds/skills. Скрипт отказывается пересоздавать контейнер, если идёт
   `dsh … headless`.
4. **Ничего не сломано**: `DSH_HOME=/var/lib/sheet-agent/home` и рабочий каталог
   `/var/lib/sheet-agent/work` остались прежними bind-моунтами, сессии и файлы
   переживают пересоздание контейнера.

`GH_TOKEN` в env контейнера **не** используется: `gh` читает токен из
смонтированного `hosts.yml`, поэтому источник правды один — конфиг на хосте.

## Проверка (2026-12-02)

Всё проверялось изнутри контейнера — и через `docker exec`, и полноценными
заданиями через Bridge (`POST /hooks/sheet`).

| Проверка | Результат |
|---|---|
| `git --version` / `ssh -V` / `gh --version` | 2.39.5 / OpenSSH / 2.46.0 |
| `gh auth status` внутри прогона DSH | `Logged in to github.com account kaa224 (/root/.config/gh/hosts.yml)` |
| `gh api /user` | `kaa224` |
| `ssh -T git@github.com` | `Hi kaa224!` |
| clone + commit + push из прогона | коммит `2b8b0fc` «bridge: check push access», remote подтверждён через API |
| skills | `$DSH_HOME/skills` → `github`; навык загружен и процитирован агентом (`git rev-parse HEAD origin/main`) |
| возобновление сессии | та же сессия `session-a0bc5f3c…` вернула `MARKER=ZX-41` после пересоздания контейнера |
| DSH Web | `dsh-web.service` active, GUI на `https://dsh.6863083.ru/` работает |

Временный репозиторий `kaa224/bridge-access-check` после проверки удалён.

## Монитор Bridge

- Адрес: <https://dsh.6863083.ru/dshBridgeMonitor/>
- Caddy: `handle_path /dshBridgeMonitor/* → 127.0.0.1:8792`, **без `basic_auth`**;
  аутентификация в самом приложении отключена (`MONITOR_AUTH_MODE=none`).
- Доступ открытый, без логина и пароля. Это решение владельца: панель личная,
  read-only и нужна для быстрого просмотра очереди с любого устройства.
  Раньше путь закрывался Basic Auth монитора, из-за чего браузер подставлял в API
  кэшированные креды DSH Web (тот же origin) и UI показывал «нет соединения».
- БД: роль `agent_bridge_monitor` — только `SELECT` (INSERT/UPDATE/DELETE запрещены),
  строка подключения хранится на сервере в `/opt/dsh-monitor/monitor.env` (`0600`).
- Что видно снаружи: задачи, промпты, результаты, статусы, heartbeat. Всё, что
  попадает в `prompt`/`final_result`, становится публично читаемым — секретам там
  не место.
- Вернуть авторизацию: в `/opt/dsh-monitor/monitor.env` выставить
  `MONITOR_AUTH_MODE=basic`, убрать `MONITOR_ALLOW_INSECURE`, затем
  `systemctl restart dsh-bridge-monitor`. Логин/хэш (`MONITOR_AUTH_USER`,
  `MONITOR_AUTH_PASSWORD_SCRYPT`) остались в файле.

## Эксплуатация

```bash
# пересборка образа (после правок deploy/bridge/Dockerfile)
docker build -t dsh-sheet-bridge:unified /opt/sheet-bridge

# пересоздание контейнера (проверит, что нет активных прогонов)
/opt/sheet-bridge/run-container.sh

# проверка
docker exec dsh-sheet-bridge sh -lc 'gh auth status && ssh -T git@github.com'
curl -s http://127.0.0.1:8787/healthz
```

- **Ротация токена**: выполнить `gh auth login`/`gh auth refresh` на хосте.
  Контейнер увидит новый `hosts.yml` через ro-моунт; перезапуск не нужен
  для новых прогонов, потому что процесс `gh` стартует в каждом прогоне заново.
- **Новый skill**: положить каталог в `/root/.dsh/skills/<name>/SKILL.md` — он
  появится и у Bridge (моунт read-only), и у Web.
- **Новый ключ**: только на хосте (`/root/.ssh`), контейнер получит его при
  следующем прогоне.
- **Сессии и файлы**: `/var/lib/sheet-agent/home` (сессии, profiles) и
  `/var/lib/sheet-agent/work` (рабочие файлы) — bind-моунты, пересоздание
  контейнера их не трогает.
- **Async run protocol** (`62cd5cf`) опубликован в репозитории, но production
  bridge работает на синхронном коде. Порядок включения — в
  `handoff/async/README.md` (бэкап `/opt/sheet-bridge`, `RUNS_DIR` на
  `/var/lib/sheet-agent/bridge-runs`, затем пересоздание контейнера).

## Ограничения

- Прогон Bridge идёт с `--permission-mode workspace-write` и
  `--approval-policy never`: запись только в `/var/lib/sheet-agent/work`,
  creds смонтированы read-only. Это осознанно: мост не должен уметь править
  ключи и конфиги хоста.
- `gh` не может перелогиниться из контейнера (конфиг read-only) — это делается
  на хосте.
- Один прогон за раз (очередь внутри bridge); параллельные задания ждут.
- Образ вырос с ~200 МБ до ~582 МБ (git + ssh + python3 + gh).
- `deploy/bridge/*` — копии файлов из `/opt/sheet-bridge`; при правках на хосте
  обновляй и репозиторий.
