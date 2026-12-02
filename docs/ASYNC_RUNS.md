# Асинхронные прогоны: durable run_id

Синхронный `POST /hooks/sheet` сохранён без изменений. Для длинных заданий
используйте отдельный асинхронный канал: HTTP-соединение нужно только на старт
и на короткий polling, а результат живёт на диске bridge независимо от клиента.

## Эндпоинты

| Метод | Путь | Назначение |
|---|---|---|
| `POST` | `/runs` | старт, возвращает `202` и `run_id` |
| `GET` | `/runs/:run_id` | статус, heartbeat, `session_id`, результат |
| `GET` | `/runs/:run_id/result` | то же (алиас для polling результата) |
| `GET` | `/runs?status=&threadId=&limit=` | последние run'ы |
| `POST` | `/runs/:run_id/cancel` | ручная остановка: `SIGTERM` child |
| `POST` | `/hooks/sheet` | синхронный режим, обратная совместимость |

Все пути, кроме `GET /healthz`, требуют `Authorization: Bearer <BRIDGE_TOKEN>`.

## Старт

```http
POST /runs
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: task-09b0dc76

{"threadId":"dsh:project:task-id","task":"...","reset":false}
```

Ответ `202`:

```json
{"ok":true,"run_id":"...","status":"queued","poll":"/runs/...","deduplicated":false}
```

`Idempotency-Key` (или `idempotencyKey` в теле) сохраняется на диск. Повторный
старт с тем же ключом возвращает тот же `run_id` и `deduplicated:true`, второй
DSH-процесс не запускается. Ключ ограничен 256 символами; в ответе он не
раскрывается.

`prefer: respond-async` или `"async": true` на `/hooks/sheet` — тот же
асинхронный старт без смены привычного URL.

## Polling

```http
GET /runs/<run_id>
Authorization: Bearer <token>
```

Ответ содержит `status`, `terminal`, `session_id`, `heartbeat_at`, `text`,
`reason`, `error`, `exit_code`, `killed`, `ms`. Поле `task`/prompt наружу не
отдаётся.

Статусы: `queued`, `running`, `cancelling`, `completed`, `failed`, `timed_out`,
`cancelled`, `needs_review`.

## Heartbeat и reconciliation

- Пока child жив, bridge обновляет `heartbeat_at` каждые `RUN_HEARTBEAT_MS`
  (по умолчанию 15 с) и пишет `pid`.
- `GET /runs/:id` при `running` без активного child и heartbeat старше
  `RUN_STALE_MS` (по умолчанию 120 с) проверяет `pid`; если процесс мёртв —
  переводит run в `needs_review` с явной ошибкой. Автоматического повтора нет.
- При старте bridge `markInterrupted()` переводит все `queued/running/cancelling`
  из прошлого процесса в `needs_review`: stdout потерян, результат неизвестен.
  Это безопаснее, чем повторно выполнить задачу с возможными побочными эффектами.
- `POST /runs/:id/cancel` посылает `SIGTERM`; финальный статус — `cancelled`.
  Прерванный/зависший run не перезапускается.

## Совместимость с n8n

Текущий синхронный workflow продолжает работать. Для устранения обрыва на 900 с
нужно перевести его на polling:

1. `claim_task` → `POST /runs` с `Idempotency-Key = task.id`, короткий timeout
   (10–15 с); сохранить `run_id` в задаче/событии.
2. `Wait` 15 с → `GET /runs/:run_id` (timeout 10–15 с).
3. Пока `terminal=false`: обновить `tasks.heartbeat_at` и повторить Wait/GET.
4. При `terminal=true`: один `finish_task_json` с `session_id`, `text`,
   `exit_code`, `duration_ms` и `run_id` в metadata. `needs_review` — без
   автоматического повтора.
5. `POST /runs` с тем же idempotency key безопасен при неизвестном ответе:
   сервер вернёт существующий run, а не создаст второй.

Так n8n больше не держит HTTP-соединение на весь прогон, а `reap_stale` может
опираться на обновляемый heartbeat задачи.

## Переменные

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `RUNS_DIR` | `runs/` рядом с bridge | durable-состояние, файлы `0600`, каталог `0700` |
| `RUN_HEARTBEAT_MS` | `15000` | период heartbeat живого child |
| `RUN_STALE_MS` | `120000` | порог reconcile для `running` |
| `TIMEOUT_MS` | `0` | 0 = без обязательного лимита; явный >0 — `timed_out` |

## Ограничения

- Файловое состояние локально для контейнера; при переносе на другой хост
  нужен общий volume.
- `needs_review` после рестарта — это сохранённый неизвестный результат, а не
  автоматический retry.
- Результат хранится на диске и доступен только через авторизованный API;
  публичного доступа к `RUNS_DIR` нет.
