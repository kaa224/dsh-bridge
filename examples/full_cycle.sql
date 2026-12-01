-- Поставить задание и дождаться результата (без цикла — просто два запроса).
with t as (
  insert into agent_bridge.tasks
    (agent_id, project_key, prompt, session_mode, thread_id, priority)
  values ('dsh', 'demo', 'Ответь одним словом: ok', 'new', 'pending', 100)
  returning id
)
select id from t;

-- повторить через 15–30 секунд:
select t.status, r.final_result, r.session_id
  from agent_bridge.tasks t
  left join agent_bridge.results r on r.task_id = t.id
 where t.project_key = 'demo'
 order by t.created_at desc
 limit 1;
