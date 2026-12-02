-- Функции agent_bridge: heartbeat, атомарный захват, завершение, блокировки.

-- ─── Утилиты ────────────────────────────────────────────────────────────────
create or replace function agent_bridge.touch_updated_at()
returns trigger language plpgsql as $fn$
begin
  new.updated_at := now();
  return new;
end $fn$;

drop trigger if exists agents_touch on agent_bridge.agents;
create trigger agents_touch before update on agent_bridge.agents
  for each row execute function agent_bridge.touch_updated_at();

drop trigger if exists sessions_touch on agent_bridge.sessions;
create trigger sessions_touch before update on agent_bridge.sessions
  for each row execute function agent_bridge.touch_updated_at();

create or replace function agent_bridge.lock_key(
  p_project_key text, p_project_dir text, p_branch text, p_production_target text
) returns text language sql immutable as $fn$
  select concat_ws('|',
    coalesce(p_project_key, ''),
    coalesce(p_project_dir, ''),
    coalesce(p_branch, ''),
    coalesce(p_production_target, ''));
$fn$;

-- Захват блокировки. Учитывает проект, каталог, ветку и production target.
-- Если такая блокировка уже держится живым владельцем — не перехватываем.
create or replace function agent_bridge.acquire_lock(
  p_task_id uuid, p_agent_id text, p_project_key text, p_project_dir text,
  p_branch text, p_production_target text, p_ttl_sec integer default 3600
) returns boolean language plpgsql as $fn$
declare
  v_key text;
  v_ok boolean := false;
begin
  v_key := agent_bridge.lock_key(p_project_key, p_project_dir, p_branch, p_production_target);

  insert into agent_bridge.project_locks as l
    (lock_key, project_key, project_dir, branch, production_target, agent_id, task_id, acquired_at, expires_at, released_at)
  values
    (v_key, p_project_key, p_project_dir, p_branch, p_production_target, p_agent_id, p_task_id, now(), now() + make_interval(secs => p_ttl_sec), null)
  on conflict (lock_key) do update
    set agent_id = excluded.agent_id,
        task_id = excluded.task_id,
        acquired_at = now(),
        expires_at = excluded.expires_at,
        released_at = null
    where l.released_at is not null or l.expires_at <= now() or l.agent_id = excluded.agent_id
  returning true into v_ok;

  return coalesce(v_ok, false);
end $fn$;

create or replace function agent_bridge.release_lock(p_task_id uuid)
returns void language sql as $fn$
  update agent_bridge.project_locks
     set released_at = now()
   where task_id = p_task_id and released_at is null;
$fn$;

-- ─── Heartbeat ──────────────────────────────────────────────────────────────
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
         status = case when v_running > 0 then 'busy' else 'online' end,
         enabled = true
   where agent_id = p_agent_id;

  update agent_bridge.tasks
     set heartbeat_at = now()
   where agent_id = p_agent_id and status = 'running';

  return jsonb_build_object('agent_id', p_agent_id, 'running', v_running, 'at', now());
end $fn$;

-- ─── Зависшие задания: в needs_review, без автоповтора ──────────────────────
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
  -- p_grace_sec — это порог устаревания heartbeat, НЕ лимит длительности.
  -- Живой агент, который продолжает heartbeat, не должен reap'иться даже
  -- если задание идёт часами. Reap только когда молчат и задача, и агент.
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
    values (p_agent_id, v_id, 'needs_review', 'задание переведено в needs_review: нет heartbeat');

    v_count := v_count + 1;
  end loop;

  return v_count;
end $fn$;

-- ─── Атомарный захват ───────────────────────────────────────────────────────
-- Не более одного running на агента, сортировка по priority/created_at,
-- FOR UPDATE SKIP LOCKED против параллельного захвата,
-- resume без сохранённой сессии -> failed с явной причиной.
create or replace function agent_bridge.claim_task(p_agent_id text)
returns setof agent_bridge.tasks language plpgsql as $fn$
declare
  v_task agent_bridge.tasks;
  v_thread text;
  v_session text;
begin
  perform pg_advisory_xact_lock(hashtext('agent_bridge.claim:' || p_agent_id));

  if exists (
    select 1 from agent_bridge.tasks
     where agent_id = p_agent_id and status = 'running'
  ) then
    return;
  end if;

  loop
    select * into v_task
      from agent_bridge.tasks t
     where t.agent_id = p_agent_id
       and t.status = 'queued'
       and not exists (
         select 1 from agent_bridge.project_locks l
          where l.released_at is null
            and l.expires_at > now()
            and l.lock_key = agent_bridge.lock_key(t.project_key, t.project_dir, null, null)
            and l.agent_id is distinct from p_agent_id
       )
     order by t.priority asc, t.created_at asc
     for update skip locked
     limit 1;

    if not found then
      return;
    end if;

    if v_task.session_mode = 'resume' then
      select s.thread_id, s.session_id into v_thread, v_session
        from agent_bridge.sessions s
       where s.agent_id = p_agent_id and s.project_key = v_task.project_key
       order by s.updated_at desc
       limit 1;

      if v_thread is null then
        update agent_bridge.tasks t
           set status = 'failed',
               finished_at = now(),
               error_message = 'session_mode=resume, но сохранённой сессии для проекта нет'
         where t.id = v_task.id;

        insert into agent_bridge.agent_events(agent_id, task_id, event_type, message)
        values (p_agent_id, v_task.id, 'resume_missing',
                'нет сохранённой сессии для проекта ' || v_task.project_key);
        continue;
      end if;
    else
      v_thread := 'dsh:' || v_task.project_key || ':' || v_task.id::text;
      v_session := null;
    end if;

    update agent_bridge.tasks t
       set status = 'running',
           started_at = now(),
           heartbeat_at = now(),
           attempt_count = t.attempt_count + 1,
           thread_id = v_thread,
           resume_session_id = coalesce(v_session, t.resume_session_id),
           error_message = null
     where t.id = v_task.id
     returning * into v_task;

    perform agent_bridge.acquire_lock(v_task.id, p_agent_id, v_task.project_key, v_task.project_dir, null, null, 3600);

    insert into agent_bridge.agent_events(agent_id, task_id, event_type, message, metadata)
    values (p_agent_id, v_task.id, 'claimed', 'задание захвачено',
            jsonb_build_object('thread_id', v_task.thread_id, 'session_mode', v_task.session_mode));

    return next v_task;
    return;
  end loop;
end $fn$;

-- ─── Завершение задания ─────────────────────────────────────────────────────
create or replace function agent_bridge.finish_task(
  p_task_id uuid,
  p_status text,
  p_success boolean,
  p_result text,
  p_session_id text,
  p_exit_code integer default null,
  p_duration_ms bigint default null,
  p_error text default null,
  p_metadata jsonb default '{}'::jsonb
) returns jsonb language plpgsql as $fn$
declare
  v_task agent_bridge.tasks;
  v_status text := p_status;
  v_error text := p_error;
begin
  select * into v_task from agent_bridge.tasks where id = p_task_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'task not found');
  end if;

  -- resume: мост обязан вернуть ту же сессию, иначе не подменяем контекст молча
  if v_task.session_mode = 'resume'
     and v_task.resume_session_id is not null
     and p_session_id is not null
     and p_session_id <> v_task.resume_session_id then
    v_status := 'failed';
    p_success := false;
    v_error := concat('resume: мост вернул другую сессию (ожидалась ', v_task.resume_session_id,
                      ', получена ', p_session_id, '); контекст не подтверждён');
  end if;

  insert into agent_bridge.results
    (task_id, agent_id, success, final_result, session_id, exit_code, duration_ms, error_details, metadata)
  values
    (p_task_id, v_task.agent_id, coalesce(p_success, false), p_result, p_session_id,
     p_exit_code, p_duration_ms, v_error, coalesce(p_metadata, '{}'::jsonb));

  update agent_bridge.tasks
     set status = v_status,
         finished_at = now(),
         heartbeat_at = now(),
         error_message = v_error
   where id = p_task_id;

  if v_status = 'completed' and p_session_id is not null then
    insert into agent_bridge.sessions as s
      (agent_id, project_key, project_dir, thread_id, session_id, last_task_id)
    values
      (v_task.agent_id, v_task.project_key, v_task.project_dir, v_task.thread_id, p_session_id, p_task_id)
    on conflict (agent_id, project_key, thread_id) do update
      set session_id = excluded.session_id,
          last_task_id = excluded.last_task_id,
          updated_at = now();
  end if;

  perform agent_bridge.release_lock(p_task_id);

  update agent_bridge.agents
     set status = 'online'
   where agent_id = v_task.agent_id;

  insert into agent_bridge.agent_events(agent_id, task_id, event_type, message, metadata)
  values (v_task.agent_id, p_task_id, 'finished', v_status,
          jsonb_build_object('success', p_success, 'duration_ms', p_duration_ms, 'session_id', p_session_id));

  return jsonb_build_object('ok', true, 'status', v_status, 'session_id', p_session_id);
end $fn$;

-- ─── Представления для клиентов ─────────────────────────────────────────────
create or replace view agent_bridge.v_agents as
select a.agent_id, a.name, a.agent_type, a.hostname, a.enabled, a.status,
       a.last_heartbeat_at,
       (a.last_heartbeat_at is not null and a.last_heartbeat_at > now() - interval '90 seconds') as is_fresh,
       a.created_at, a.updated_at
  from agent_bridge.agents a;

create or replace view agent_bridge.v_tasks as
select t.id, t.agent_id, t.project_key, t.project_dir, t.status, t.priority,
       t.thread_id, t.session_mode, t.resume_session_id, t.attempt_count,
       t.created_at, t.started_at, t.finished_at, t.error_message,
       r.success, r.final_result, r.session_id, r.exit_code, r.duration_ms, r.error_details
  from agent_bridge.tasks t
  left join lateral (
    select * from agent_bridge.results r where r.task_id = t.id order by r.created_at desc limit 1
  ) r on true;
