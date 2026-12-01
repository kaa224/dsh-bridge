-- heartbeat не должен «оживлять» чужие running-задачи:
-- он обновляет только агента, а heartbeat задачи ставится при захвате и завершении.
create or replace function agent_bridge.heartbeat(p_agent_id text)
returns jsonb language plpgsql as $fn$
declare
  v_running int;
begin
  select count(*) into v_running
    from agent_bridge.tasks
   where agent_id = p_agent_id and status = 'running';

  update agent_bridge.agents
     set last_heartbeat_at = now(),
         status = case when v_running > 0 then 'busy' else 'online' end
   where agent_id = p_agent_id;

  return jsonb_build_object('agent_id', p_agent_id, 'running', v_running, 'at', now());
end $fn$;

-- Зависшие задания: грейс не меньше собственного таймаута задачи + 5 минут.
create or replace function agent_bridge.reap_stale(p_agent_id text, p_grace_sec integer default 600)
returns integer language plpgsql as $fn$
declare
  v_id uuid;
  v_count int := 0;
begin
  for v_id in
    select t.id
      from agent_bridge.tasks t
     where t.agent_id = p_agent_id
       and t.status = 'running'
       and coalesce(t.heartbeat_at, t.started_at)
           < now() - make_interval(secs => greatest(p_grace_sec, t.timeout_sec + 300))
     for update skip locked
  loop
    update agent_bridge.tasks
       set status = 'needs_review',
           finished_at = now(),
           error_message = coalesce(error_message, 'прогон не подтвердил завершение: heartbeat устарел')
     where id = v_id;

    perform agent_bridge.release_lock(v_id);

    insert into agent_bridge.agent_events(agent_id, task_id, event_type, message)
    values (p_agent_id, v_id, 'needs_review', 'задание переведено в needs_review: нет heartbeat');

    v_count := v_count + 1;
  end loop;

  return v_count;
end $fn$;

-- Статус агента с учётом свежести heartbeat.
create or replace view agent_bridge.v_agents as
select a.agent_id, a.name, a.agent_type, a.hostname, a.enabled,
       case
         when not a.enabled then 'disabled'
         when a.last_heartbeat_at is null or a.last_heartbeat_at < now() - interval '90 seconds' then 'offline'
         else a.status
       end as status,
       a.last_heartbeat_at,
       (a.last_heartbeat_at is not null and a.last_heartbeat_at > now() - interval '90 seconds') as is_fresh,
       a.created_at, a.updated_at,
       a.capabilities
  from agent_bridge.agents a;
