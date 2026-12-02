# Supabase Agent Bridge

Канал управления удалёнными агентами через PostgreSQL: клиент пишет задание в таблицу,
n8n забирает его, отдаёт агенту по HTTP, результат возвращается в ту же базу.
Текущий этап — только DSH; схема рассчитана на подключение Codex HIP, Codex Rialsat и Cline.

```
клиент (ChatGPT / SQL)
   │ insert into agent_bridge.tasks
   ▼
Supabase Postgres  ──►  n8n «DSH — Supabase Agent Bridge» (каждые 15 с)
                              │ claim_task() — атомарный захват
                              ▼
                        POST https://dsh.6863083.ru/hooks/sheet
                              │
                        DeepSeek Harness (dsh headless)
                              │
                        результат ──► finish_task() ──► tasks / results / sessions
   ▲
   └── select из agent_bridge.v_tasks
```

## Почему не Google Sheets

Запуск по `onEdit` не видит программных правок: Sheets API не порождает события
`onEdit`, а опрос листа — обходной путь с лишним состоянием в ячейках. Очередь в
PostgreSQL решает это на уровне транзакций: захват задания атомарный, состояния
явные, история и аудит лежат рядом с данными.

## Схема `agent_bridge`

Схема не выставляется в публичный Data API: у ролей `anon`, `authenticated` и `public`
нет ни `USAGE` на схему, ни прав на таблицы (проверено запросом к
`information_schema.role_table_grants`). Доступ есть только у владельца — роли,
под которой работает n8n.

| Таблица | Назначение |
|---|---|
| `agents` | реестр исполнителей: тип, хост, статус, capabilities, heartbeat |
| `tasks` | очередь заданий и их состояния |
| `results` | результат прогона: текст, сессия, код выхода, длительность, ошибка |
| `sessions` | соответствие `project_key` → `thread_id` → `session_id` |
| `agent_events` | журнал: claimed / finished / needs_review / resume_missing |
| `project_locks` | блокировки по проекту, каталогу, ветке и production target |

### `tasks`

| Поле | Тип | Смысл |
|---|---|---|
| `id` | uuid | первичный ключ |
| `agent_id` | text | исполнитель (`dsh`) |
| `project_key` | text | логический проект; по нему ищется сессия |
| `project_dir` | text | рабочий каталог (опционально) |
| `prompt` | text | задание |
| `input_data` | jsonb | данные, добавляются к промпту блоком JSON |
| `priority` | int | меньше — раньше |
| `status` | text | `queued`/`running`/`completed`/`failed`/`timed_out`/`cancelled`/`needs_review` |
| `thread_id` | text | ключ контекста; для `new` заполняется при захвате |
| `session_mode` | text | `new` или `resume` |
| `resume_session_id` | text | ожидаемая сессия (заполняется при захвате `resume`) |
| `timeout_sec` | int | лимит прогона; `NULL`/`0` = без лимита (по умолчанию `NULL`) |
| `idempotency_key` | text | уникальный ключ; повторная вставка отклоняется базой |
| `attempt_count` | int | число захватов |
| `heartbeat_at` | timestamptz | ставится при захвате и завершении |

Индексы: `(agent_id, status, priority, created_at)` для выбора очереди,
частичный `(agent_id, heartbeat_at) where status='running'` для поиска зависших,
уникальный частичный `idempotency_key`.

## Функции

| Функция | Что делает |
|---|---|
| `heartbeat(agent_id)` | обновляет `agents.last_heartbeat_at` и статус (`busy`/`online`). Не трогает heartbeat задач |
| `reap_stale(agent_id, grace_sec, agent_fresh_sec)` | переводит в `needs_review` только те `running`, у которых устарел heartbeat и задачи, и агента. `grace_sec` — это liveness-порог, а не лимит длительности; живой агент с heartbeat не reap'ится |
| `claim_task(agent_id)` | атомарный захват: advisory-lock на агента, не более одного `running`, `FOR UPDATE SKIP LOCKED`, порядок `priority, created_at`, `resume` без сессии → `failed` с явной причиной |
| `acquire_lock(...)` / `release_lock(task_id)` | блокировки по ключу `project|dir|branch|production_target` с TTL |
| `finish_task(...)` | одна транзакция: результат + статус + сессия + освобождение блокировки + событие |
| `finish_task_json(jsonb)` | та же функция из n8n: полезная нагрузка приходит одним JSON |
| `lock_key(...)` | сборка ключа блокировки |

## Протокол состояний

```
queued ──claim──► running ──finish──► completed
                     │                 failed
                     │                 timed_out
                     └──reap──────────► needs_review
```

`needs_review` — честный статус «мы не знаем, выполнилось ли». Ставится, когда связь
с агентом потеряна или heartbeat устарел. Автоматического повтора нет: задание могло
уже произвести внешние изменения.

## Защита от повторного исполнения

Четыре независимых механизма:

1. **Advisory-lock на агента** внутри `claim_task` — два параллельных вызова не могут
   одновременно пройти проверку и выбрать одну строку.
2. **`FOR UPDATE SKIP LOCKED`** — второй захватчик не блокируется, а берёт следующую
   строку (или ничего).
3. **Не более одного `running` на агента** — проверка внутри той же транзакции.
4. **`idempotency_key`** — уникальный индекс в БД; повторная вставка того же задания
   отклоняется на уровне схемы.

Плюс `reap_stale`: зависшая строка уходит в `needs_review`, а не перезапускается.

## Управление сессиями

`thread_id` — ключ контекста в DSH Bridge. Мост хранит соответствие
`threadId → sessionId` у себя и умеет сбрасывать его флагом `reset`.

**`session_mode = new`.** При захвате `thread_id` становится
`dsh:<project_key>:<task_id>` — уникальный для задания, поэтому контекст не может
«прилипнуть» к прошлому разговору. Дополнительно n8n отправляет `reset: true`.

**`session_mode = resume`.** Функция берёт последнюю сессию пары
`(agent_id, project_key)` из `agent_bridge.sessions` и подставляет её `thread_id`
и `session_id` в `resume_session_id`. n8n отправляет `reset: false`.

**Проверка подмены.** `finish_task` сравнивает `session_id`, который вернул мост, с
`resume_session_id`. Если они разные — задача помечается `failed` с текстом
«мост вернул другую сессию», а не «продолжается» молча. Это закрывает случай, когда
мост потерял состояние и молча начал новый разговор.

Если для `resume` сессии нет вовсе, `claim_task` не запускает задание, а сразу
переводит его в `failed` с причиной `нет сохранённой сессии для проекта`.

Проекты не смешиваются: выборка сессии всегда по `project_key`.

## Workflow n8n

Название: **DSH — Supabase Agent Bridge**
ID: `hA97MiKDErD9tM3k` (инстанс `6863083.ru`)

Шаги: Schedule Trigger (15 с) → `heartbeat + reap_stale` → `claim_task('dsh')` →
подготовка промпта → `POST /hooks/sheet` → разбор ответа → `finish_task_json`.

- Если заданий нет, `claim_task` возвращает 0 строк и цепочка останавливается —
  пустой тик занимает ~0,4 с.
- Ответ моста разбирается в `completed` / `failed` / `timed_out` (`killed`).
- Сетевой сбой HTTP-узла уводит ветку в `needs_review` с текстом ошибки.
- Полезная нагрузка передаётся в SQL одним base64-параметром: в тексте результата
  могут быть запятые и кавычки, и параметризация исключает и склейку, и инъекцию.

Интервал меняется в узле «Каждые 15 секунд» (поле `secondsInterval`).

## Безопасность

- Схема `agent_bridge` не входит в Exposed schemas; права у `anon`/`authenticated`/`public`
  отозваны.
- Секреты (токен моста) не хранятся в таблицах и не попадают в `agent_events`.
- n8n работает под ролью-владельцем Postgres, приложение — через ограниченный API.
- DSH исполняет задания в каталоге `/var/lib/sheet-agent/work` (смонтирован в контейнер),
  под `workspace-write` и `--approval-policy never`.

## Эксплуатация

```sql
-- что сейчас в работе
select id, project_key, started_at from agent_bridge.tasks where status='running';

-- агент жив?
select agent_id, status, is_fresh, last_heartbeat_at from agent_bridge.v_agents;

-- зависшие за последние сутки
select id, status, finished_at from agent_bridge.tasks
 where status='needs_review' and finished_at > now() - interval '1 day';
```

Ручной перевод задания в работу после `needs_review` — осознанное действие оператора:

```sql
update agent_bridge.tasks set status='queued', error_message=null, heartbeat_at=null
 where id = '<task_id>';
```
