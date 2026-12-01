-- Новое задание в новой сессии.
insert into agent_bridge.tasks
  (agent_id, project_key, prompt, session_mode, thread_id, priority, idempotency_key)
values
  ('dsh', 'demo',
   'Посчитай через Bash сумму чисел 137, 248, 619. Верни только число.',
   'new', 'pending', 100, 'demo-001')
returning id, status, created_at;

-- Продолжение последней сессии проекта.
insert into agent_bridge.tasks
  (agent_id, project_key, prompt, session_mode, thread_id, priority)
values
  ('dsh', 'demo', 'Повтори прошлый ответ.', 'resume', 'pending', 100)
returning id;
