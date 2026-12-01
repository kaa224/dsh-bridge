# Инструкция для ChatGPT: задания через Supabase

Ты пишешь задание в `agent_bridge.tasks`, n8n опрашивает очередь каждые 15 секунд и
отдаёт задание агенту DSH. Результат появляется в `agent_bridge.results` и в
представлении `agent_bridge.v_tasks`.

Агент: `dsh`. Проект (`project_key`) — обязательная строка, по ней выбирается сессия.
Один `project_key` = один контекст разговора.

## 1. Список агентов

```sql
select agent_id, name, agent_type, status, is_fresh, last_heartbeat_at, capabilities
  from agent_bridge.v_agents
 order by agent_id;
```

## 2. Проверка доступности агента

```sql
select agent_id, status, is_fresh,
       now() - last_heartbeat_at as since_heartbeat
  from agent_bridge.v_agents
 where agent_id = 'dsh';
```

`is_fresh = false` (heartbeat старше 90 секунд) — исполнитель недоступен, задания
будут копиться в `queued`.

## 3. Новое задание в новой сессии

```sql
insert into agent_bridge.tasks
  (agent_id, project_key, prompt, session_mode, thread_id, priority, idempotency_key)
values
  ('dsh', 'my-project',
   'Посчитай через Bash сумму чисел 137, 248, 619 и верни только число.',
   'new', 'pending', 100, 'my-project-2026-12-02-001')
returning id, status, created_at;
```

- `thread_id` для `new` можно ставить любой — при захвате он будет перезаписан на
  уникальный `dsh:<project_key>:<task_id>`.
- `idempotency_key` защищает от случайного дубля: повторная вставка упадёт с ошибкой
  уникальности.

## 4. Продолжение существующей сессии

```sql
insert into agent_bridge.tasks
  (agent_id, project_key, prompt, session_mode, thread_id, priority, idempotency_key)
values
  ('dsh', 'my-project',
   'Какой файл ты создавал в прошлый раз? Найди его и верни SHA-256.',
   'resume', 'pending', 100, 'my-project-2026-12-02-002')
returning id;
```

`resume` сам подставит `thread_id` и `session_id` последней сессии проекта.
Если сессии нет — задание сразу станет `failed` с причиной
`нет сохранённой сессии для проекта`.

## 5. Новая сессия в том же проекте

```sql
insert into agent_bridge.tasks
  (agent_id, project_key, prompt, session_mode, thread_id, priority)
values
  ('dsh', 'my-project',
   'Начнём с чистого листа: перечисли файлы рабочей папки.',
   'new', 'pending', 100)
returning id;
```

Сессия будет новой, даже если в проекте уже был разговор.

## 6. Проверка статуса задания

```sql
select id, status, attempt_count, started_at, finished_at,
       now() - started_at as running_for
  from agent_bridge.tasks
 where id = '<task_id>';
```

| Статус | Что делать |
|---|---|
| `queued` | ждать, задание в очереди |
| `running` | ждать, агент работает |
| `completed` | забрать результат |
| `failed` | смотреть `error_message` и `results.error_details` |
| `timed_out` | прогон прерван по таймауту |
| `needs_review` | связь потеряна, результат неизвестен — проверять вручную |

## 7. Получение результата

```sql
select t.id, t.status, r.success, r.final_result, r.session_id,
       r.exit_code, r.duration_ms, r.error_details
  from agent_bridge.tasks t
  left join agent_bridge.results r on r.task_id = t.id
 where t.id = '<task_id>';
```

`final_result` — Markdown-отчёт агента. `session_id` — идентификатор сессии DSH
(нужен только для диагностики; для продолжения используй `session_mode='resume'`).

## 8. История заданий проекта

```sql
select id, status, session_mode, created_at, started_at, finished_at,
       left(coalesce(r.final_result, t.error_message), 200) as summary
  from agent_bridge.tasks t
  left join agent_bridge.results r on r.task_id = t.id
 where t.project_key = 'my-project'
 order by t.created_at desc
 limit 20;
```

## 9. Ошибки

```sql
select id, project_key, status, error_message, finished_at
  from agent_bridge.tasks
 where status in ('failed','timed_out','needs_review')
 order by finished_at desc nulls last
 limit 20;
```

Журнал по конкретному заданию:

```sql
select created_at, event_type, message, metadata
  from agent_bridge.agent_events
 where task_id = '<task_id>'
 order by created_at;
```

## 10. Активные задания

```sql
select t.id, t.project_key, t.status, t.started_at,
       now() - t.started_at as running_for
  from agent_bridge.tasks t
 where t.status in ('queued','running')
 order by t.priority, t.created_at;
```

## Правила

1. **Один проект — один контекст.** Не переиспользуй `project_key` под другую задачу,
   если не хочешь продолжения.
2. **`resume` только осознанно.** Если предыдущая сессия не нужна — `new`.
3. **Не меняй статусы руками** без причины: `queued` → система подхватит,
   а `running` может быть живым прогоном.
4. **`needs_review` не перезапускай автоматически**: сначала проверь,
   не произвёл ли агент внешних изменений.
5. **`idempotency_key`** используй там, где повторная постановка недопустима.
6. **Данные — в `input_data`**, а не склейкой в промпт: они уйдут отдельным блоком JSON.

## Полный цикл одной командой

```sql
-- поставить
with t as (
  insert into agent_bridge.tasks (agent_id, project_key, prompt, session_mode, thread_id, priority)
  values ('dsh','my-project','Ответь одним словом: ok','new','pending',100)
  returning id
)
select id from t;

-- подождать 15–30 секунд и забрать
select t.id, t.status, r.final_result
  from agent_bridge.tasks t
  left join agent_bridge.results r on r.task_id = t.id
 where t.project_key = 'my-project'
 order by t.created_at desc limit 1;
```
