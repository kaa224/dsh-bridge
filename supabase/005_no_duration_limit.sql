-- 005: длительность нормального задания не ограничена по времени.
--
-- timeout_sec = NULL или 0 — явная семантика «нет лимита длительности».
-- Это не отключает:
--   * heartbeat и обнаружение мёртвого агента;
--   * сетевые таймауты коротких HTTP-запросов (n8n HTTP node / reverse proxy);
--   * ручную остановку прогона оператором (SIGTERM/SIGKILL).
--
-- Reaper теперь не трогает running-задачу, пока сам агент шлёт heartbeat.
-- Иначе задание, идущее дольше grace_sec, ошибочно попадало в needs_review.

alter table agent_bridge.tasks
  alter column timeout_sec drop not null,
  alter column timeout_sec set default null;

comment on column agent_bridge.tasks.timeout_sec is
  'NULL или 0 = без лимита длительности; >0 = явный лимит в секундах';

-- В существующей БД уже есть 2-аргументная версия. Без drop вызов
-- reap_stale('dsh', 900) продолжил бы попадать в старую функцию.
drop function if exists agent_bridge.reap_stale(text, integer);

create or replace function agent_bridge.reap_stale(
  p_agent_id text,
  p_grace_sec integer default 600,
  p_agent_fresh_sec integer default 90
)
returns integer language plpgsql as $fn$
declare
  v_id uuid;
  v_count int := 0;
begin
  for v_id in
    select t.id from agent_bridge.tasks t
     where t.agent_id = p_agent_id
       and t.status = 'running'
       and coalesce(t.heartbeat_at, t.started_at) < now() - make_interval(secs => p_grace_sec)
       and not exists (
         select 1 from agent_bridge.agents a
          where a.agent_id = t.agent_id
            and a.last_heartbeat_at is not null
            and a.last_heartbeat_at > now() - make_interval(secs => p_agent_fresh_sec)
       )
     for update skip locked
  loop
    update agent_bridge.tasks
       set status = 'needs_review',
           finished_at = now(),
           error_message = coalesce(error_message, 'прогон не подтвердил завершение: heartbeat устарел')
     where id = v_id;

    perform agent_bridge.release_lock(v_id);

    insert into agent_bridge.agent_events(agent_id, task_id, event_type, message)
    values (p_agent_id, v_id, 'needs_review', 'задание переведено в needs_review: нет heartbeat агента и задачи');

    v_count := v_count + 1;
  end loop;

  return v_count;
end $fn$;
