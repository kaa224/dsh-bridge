-- agent_bridge: очередь заданий для удалённых агентов (DSH, далее Codex/Cline).
-- Схема изолирована от публичной: наружу через Data API не выставляется.

create schema if not exists agent_bridge;

-- ─── Реестр исполнителей ────────────────────────────────────────────────────
create table if not exists agent_bridge.agents (
  agent_id          text primary key,
  name              text not null,
  agent_type        text not null,                     -- dsh | codex_hip | codex_rialsat | cline
  hostname          text,
  enabled           boolean not null default true,
  status            text not null default 'offline',   -- online | busy | offline | disabled
  capabilities      jsonb not null default '{}'::jsonb,
  last_heartbeat_at timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint agents_status_check check (status in ('online','busy','offline','disabled'))
);

-- ─── Очередь заданий ────────────────────────────────────────────────────────
create table if not exists agent_bridge.tasks (
  id              uuid primary key default gen_random_uuid(),
  agent_id        text not null references agent_bridge.agents(agent_id),
  project_key     text not null,
  project_dir     text,
  prompt          text not null,
  input_data      jsonb not null default '{}'::jsonb,
  priority        integer not null default 100,        -- меньше = раньше
  status          text not null default 'queued',
  thread_id       text not null,
  session_mode    text not null default 'new',         -- new | resume
  resume_session_id text,
  timeout_sec     integer default null,                 -- null/0 = без лимита длительности
  idempotency_key text,
  attempt_count   integer not null default 0,
  created_at      timestamptz not null default now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  heartbeat_at    timestamptz,
  error_message   text,
  constraint tasks_status_check check (status in
    ('queued','running','completed','failed','timed_out','cancelled','needs_review')),
  constraint tasks_session_mode_check check (session_mode in ('new','resume'))
);

create unique index if not exists tasks_idempotency_key_uidx
  on agent_bridge.tasks (idempotency_key) where idempotency_key is not null;

create index if not exists tasks_claim_idx
  on agent_bridge.tasks (agent_id, status, priority, created_at);

create index if not exists tasks_running_idx
  on agent_bridge.tasks (agent_id, heartbeat_at) where status = 'running';

-- ─── Результаты ─────────────────────────────────────────────────────────────
create table if not exists agent_bridge.results (
  id            uuid primary key default gen_random_uuid(),
  task_id       uuid not null references agent_bridge.tasks(id) on delete cascade,
  agent_id      text not null references agent_bridge.agents(agent_id),
  success       boolean not null,
  final_result  text,
  session_id    text,
  exit_code     integer,
  duration_ms   bigint,
  error_details text,
  metadata      jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);

create index if not exists results_task_idx on agent_bridge.results (task_id);

-- ─── Сессии (контекст разговора) ────────────────────────────────────────────
create table if not exists agent_bridge.sessions (
  id           uuid primary key default gen_random_uuid(),
  agent_id     text not null references agent_bridge.agents(agent_id),
  project_key  text not null,
  project_dir  text,
  thread_id    text not null,
  session_id   text not null,
  last_task_id uuid references agent_bridge.tasks(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (agent_id, project_key, thread_id)
);

create index if not exists sessions_lookup_idx
  on agent_bridge.sessions (agent_id, project_key, updated_at desc);

-- ─── Журнал событий ─────────────────────────────────────────────────────────
create table if not exists agent_bridge.agent_events (
  id         bigserial primary key,
  agent_id   text references agent_bridge.agents(agent_id),
  task_id    uuid references agent_bridge.tasks(id) on delete cascade,
  event_type text not null,
  message    text,
  metadata   jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists agent_events_task_idx on agent_bridge.agent_events (task_id, created_at desc);

-- ─── Блокировки (проект + каталог + ветка + production target) ──────────────
create table if not exists agent_bridge.project_locks (
  lock_key          text primary key,
  project_key       text not null,
  project_dir       text,
  branch            text,
  production_target text,
  agent_id          text references agent_bridge.agents(agent_id),
  task_id           uuid references agent_bridge.tasks(id) on delete set null,
  acquired_at       timestamptz not null default now(),
  expires_at        timestamptz not null default now() + interval '1 hour',
  released_at       timestamptz
);
