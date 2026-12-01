-- Статус и результат одного задания.
select t.id, t.status, t.attempt_count, t.started_at, t.finished_at,
       r.success, r.final_result, r.session_id, r.error_details
  from agent_bridge.tasks t
  left join agent_bridge.results r on r.task_id = t.id
 where t.id = '<task_id>';
