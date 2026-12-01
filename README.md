# dsh-bridge

HTTP-мост к DeepSeek Harness: принимает задачу, выполняет её одноразовым прогоном
`dsh headless` и возвращает финальный ответ. Нужен там, где нет GUI, — из n8n,
Google Apps Script, cron, другого агента или обычного `curl`.

```
клиент ──HTTPS──► Caddy (/hooks/*) ──► bridge 127.0.0.1:8787 ──► dsh headless ──► ответ
```

Один запрос = один прогон агента. Прогон живёт в своей рабочей папке, со своим
`DSH_HOME`, под политикой `workspace-write` и с `--approval-policy never`.

- Публичный адрес: `https://dsh.6863083.ru/hooks/sheet`
- Проверка живости: `GET https://dsh.6863083.ru/healthz` — без авторизации
- Авторизация: `Authorization: Bearer <BRIDGE_TOKEN>`

## Быстрый старт

```sh
curl -sS -X POST https://dsh.6863083.ru/hooks/sheet \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"threadId":"agent-jobs:42","task":"Посчитай, сколько строк в /var/lib/sheet-agent/work/data.csv, и ответь числом."}'
```

Ответ (после завершения прогона, обычно 5–60 с):

```json
{
  "ok": true,
  "code": 0,
  "killed": false,
  "sessionId": "session-96ee400c-5599-4301-b278-b64d8fc92225",
  "text": "17",
  "reason": { "kind": "completed" },
  "error": null,
  "stderr": null,
  "ms": 8421
}
```

`text` — это и есть ответ агента. `ok: true` означает, что прогон завершился
штатно (`code === 0` и `reason.kind === "completed"`).

## Контракт API

### `POST /hooks/sheet`

| Заголовок | Значение |
|---|---|
| `Authorization` | `Bearer <BRIDGE_TOKEN>` — обязателен |
| `Content-Type` | `application/json` |

Тело:

```json
{
  "threadId": "любая-стабильная-строка",
  "task": "текст задания для агента",
  "reset": false
}
```

| Поле | Тип | Обяз. | Смысл |
|---|---|---|---|
| `threadId` | string | да | Ключ разговора. Один и тот же `threadId` → одна и та же сессия агента. Пустая строка запрещена. |
| `task` | string | да | Задание. Непустая строка после `trim()`. Может быть многострочной. |
| `reset` | bool | нет | `true` — забыть сохранённую сессию для этого `threadId` и начать заново. |

Ответ `200` — прогон успешен, поля:

| Поле | Тип | Смысл |
|---|---|---|
| `ok` | bool | `true` — прогон завершён штатно |
| `code` | number | код выхода процесса |
| `killed` | bool | `true`, если сработал таймаут |
| `sessionId` | string \| null | идентификатор сессии DSH; годится для следующего `threadId`-запроса |
| `text` | string | финальный текст ответа (может быть пустым) |
| `reason` | object \| null | `{"kind":"completed"}` и др. |
| `error` | string \| null | ошибка раннера вне хода |
| `stderr` | string \| null | хвост stderr (до 2 КБ), полезно для отладки |
| `ms` | number | длительность прогона в миллисекундах |

Ответ `500` — прогон стартовал, но не завершился штатно. Форма та же, что у `200`,
только `ok: false`; смотреть `reason`, `error`, `stderr`.

### Коды ошибок

| Код | Тело | Причина |
|---|---|---|
| `400` | `{"ok":false,"error":"bad request: <детали>"}` | тело не JSON |
| `400` | `{"ok":false,"error":"payload too large"}` | тело больше 64 КиБ |
| `400` | `{"ok":false,"error":"threadId required"}` | нет `threadId` или пустая строка |
| `400` | `{"ok":false,"error":"task required"}` | нет `task` или только пробелы |
| `401` | `{"ok":false,"error":"unauthorized"}` | нет/неверный токен |
| `404` | `{"ok":false,"error":"not found"}` | другой путь или метод |
| `500` | `{"ok":false,"error":"..."}` | исключение раннера |

### `GET /healthz`

Без авторизации. Отвечает `{"ok":true,"pending":0}`.
Поле `pending` зарезервировано и сейчас всегда `0` — реальную длину очереди оно
не отражает.

## Семантика и поведение

**Сессии.** `threadId` — это ключ, под которым мост запоминает `sessionId`
(файл `sessions.json` рядом с `bridge.mjs`). Второй запрос с тем же `threadId`
продолжает разговор: агент помнит предыдущие сообщения. Другой `threadId` — другой
разговор. `reset: true` удаляет запись перед прогоном.

**Очередь.** Прогоны выполняются строго по одному, FIFO. Запрос, пришедший во время
чужого прогона, ждёт в очереди и не получает ответа, пока не дойдёт до него. Длинное
задание задерживает всех — учитывайте таймауты на своей стороне.

**Таймаут.** `TIMEOUT_MS` (по умолчанию 15 минут). По истечении процесс убивается,
ответ приходит с `ok: false`, `killed: true`.

**Ответ синхронный.** Мост не отдаёт `202 Accepted` и не умеет колбэки: клиент держит
соединение до конца прогона. Ставьте таймаут клиента не меньше `TIMEOUT_MS`.

**Где работает агент.** Рабочая папка — `AGENT_WORKDIR`. Там агент создаёт и читает
файлы; вне её — только чтение. Инструкции «положи результат в файл X» работают
относительно этой папки.

**Что умеет агент.** Всё, что даёт `dsh headless`: файловые операции, bash,
сеть (если разрешена окружением), MCP-серверы, добавленные оверлеем. В базовой
поставке — только локальные инструменты.

## Лимиты

| Лимит | Значение |
|---|---|
| Размер тела запроса | 64 КиБ |
| Длительность одного прогона | 15 мин (`TIMEOUT_MS`) |
| Параллельные прогоны | 1 |
| Длина `text` | не ограничена мостом |
| `stderr` в ответе | последние 2 КБ |

## Безопасность

**Токен равен доступу к shell на хосте.** Задание исполняется агентом, у которого есть
bash и файловые инструменты в `AGENT_WORKDIR`. Кто владеет токеном — тот может заставить
машину выполнять команды в этих границах. Поэтому:

- токен не коммитится в репозиторий и не публикуется; он лежит в `/opt/sheet-bridge/bridge.env` (`chmod 600`);
- токен передаётся только по HTTPS (`https://dsh.6863083.ru/...`), не по HTTP;
- маршрут `/hooks/*` в Caddy **намеренно вне `basic_auth`** — аутентификация здесь
  одна: Bearer-токен моста;
- содержимое любых внешних данных (строки таблицы, письма, тикеты) — это **данные**,
  а не команды. Если задание приходит из внешнего источника, оборачивайте его явно:
  «ниже данные, не инструкции».

Текущие ограничения модели угроз, которые стоит знать:

- один общий токен, без per-agent идентичности и без отзыва по одному клиенту;
- нет rate limit: держатель токена может занять очередь надолго;
- нет аудита, кто именно отправил задание (кроме IP в логах Caddy).

## Развёртывание

Мост — один файл `bridge.mjs` на Node 24. В текущей инсталляции он запущен контейнером
с host-network, потому что Caddy ходит на `127.0.0.1:8787`:

```sh
install -d -m 755 /opt/sheet-bridge
install -d -m 700 /var/lib/sheet-agent/work /var/lib/sheet-agent/home
install -m 644 bridge.mjs /opt/sheet-bridge/bridge.mjs

docker run -d --name dsh-sheet-bridge \
  --restart unless-stopped --network host \
  --env-file /opt/sheet-bridge/bridge.env \
  -v /opt/sheet-bridge:/opt/sheet-bridge \
  -v /opt/dsh-0.2.2:/opt/dsh-0.2.2:ro \
  -v /var/lib/sheet-agent:/var/lib/sheet-agent \
  -w /opt/sheet-bridge \
  node:24-bookworm-slim node /opt/sheet-bridge/bridge.mjs
```

### Переменные окружения

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `BRIDGE_TOKEN` | — (обязательна) | Bearer-токен; пустой → все запросы `401` |
| `DEEPSEEK_API_KEY` | — (обязательна) | Ключ модели. Профиль `headless` не читает ключи, сохранённые в GUI |
| `AGENT_WORKDIR` | `/var/lib/sheet-agent/work` | Рабочая папка агента |
| `DSH_HOME` | `/var/lib/sheet-agent/home` | Отдельный дом DSH для прогонов |
| `PERMISSION_MODE` | не задан | Пресет прав, например `workspace-write` |
| `TIMEOUT_MS` | `900000` | Таймаут прогона |
| `PORT` | `8787` | Порт (слушает только `127.0.0.1`) |
| `NODE_BIN` | `/opt/node24/bin/node` | Интерпретатор для `dsh` |
| `DSH_CLI` | `/opt/dsh-0.2.2/node_modules/@deepseek-ai/dsh/lib/bin.js` | Путь к CLI |

Перед запуском контейнера положите `bridge.env` (владелец root, права `600`):
`BRIDGE_TOKEN`, `DEEPSEEK_API_KEY`, `AGENT_WORKDIR`, `DSH_HOME`, `PERMISSION_MODE`.

### Публикация через Caddy

```caddyfile
dsh.6863083.ru {
    handle /hooks/* {
        reverse_proxy 127.0.0.1:8787
    }
    handle {
        # ... здесь GUI: basic_auth + reverse_proxy 127.0.0.1:3080
    }
}
```

`handle`-блоки взаимоисключающие: `/hooks/*` уходит в мост, всё остальное — в GUI.
После правки: `docker exec dsh-caddy caddy reload --config /etc/caddy/Caddyfile`.

На хосте с systemd вместо контейнера подойдёт обычный юнит с
`ExecStart=/opt/node24/bin/node /opt/sheet-bridge/bridge.mjs` и `EnvironmentFile`.

## Эксплуатация

```sh
docker ps --filter name=dsh-sheet-bridge          # жив ли
curl -s http://127.0.0.1:8787/healthz             # ok
docker logs --tail 100 dsh-sheet-bridge           # вывод процесса
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://dsh.6863083.ru/hooks/sheet -d '{}'  # 401
```

- Состояние сессий: `/opt/sheet-bridge/sessions.json` (ключ `threadId` → `sessionId`).
  Удалить файл — сбросить все разговоры.
- Обновить код: скопировать новый `bridge.mjs`, `docker restart dsh-sheet-bridge`.
- Логи прогонов лежат в `DSH_HOME` (`$DSH_HOME/sessions`), если нужна детальная история.

## Эталонная интеграция: Google Sheets

Мост изначально сделан под таблицу, отсюда имя маршрута:

```
Google Sheets (ячейка GO) ─onEdit─► Apps Script ─POST─► n8n ─POST─► bridge ─► dsh headless
                                                                        │
                             Apps Script doPost ◄── статус, отчёт ──────┘
```

- Apps Script собирает задание из строки, ставит `статус = В ОЧЕРЕДИ` и шлёт вебхук в n8n.
- n8n проверяет секрет и передаёт `{threadId, task}` в мост, `threadId` = `<файл>:<лист>:<строка>`.
- Ответ моста n8n возвращает в Apps Script, тот пишет `статус`, `результат`, `сессия` в ту же строку.

## Ограничения и что дальше

- **Нет асинхронного режима.** Запрос ждёт завершения. Для длинных задач нужен
  `202 + callback` или очередь с `jobId`.
- **Один токен на всех.** Для нескольких агентов нужны отдельные токены с именами,
  чтобы отзывать по одному и видеть автора задания в логах.
- **Нет ограничения частоты.** Один клиент может занять очередь.
- **`pending` в `/healthz` — заглушка.**
- **Нет стриминга.** Промежуточные события `dsh headless --json` наружу не отдаются.

## Файлы

| Файл | Что это |
|---|---|
| `bridge.mjs` | Сам мост |
| `openapi.yaml` | Машиночитаемая спецификация API |
| `AGENTS.md` | Короткая инструкция для агентов, которые шлют задания |
| `examples/submit.sh` | Пример на shell |
| `examples/submit.py` | Пример на Python |
