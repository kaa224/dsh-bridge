-- Обёртка для вызова из n8n: один base64-параметр вместо набора параметров.
create or replace function agent_bridge.finish_task_json(p jsonb)
returns jsonb language plpgsql as $fn$
begin
  return agent_bridge.finish_task(
    (p->>'task_id')::uuid,
    coalesce(p->>'status', 'failed'),
    coalesce((p->>'success')::boolean, false),
    p->>'final_result',
    p->>'session_id',
    nullif(p->>'exit_code', '')::integer,
    nullif(p->>'duration_ms', '')::bigint,
    p->>'error_message',
    coalesce(p->'metadata', '{}'::jsonb)
  );
end $fn$;

-- Реестр: DSH как первый агент.
insert into agent_bridge.agents (agent_id, name, agent_type, hostname, enabled, status, capabilities)
values ('dsh', 'DeepSeek Harness', 'dsh', 'uzvps', true, 'offline',
        '{"tools":["bash","files","web"],"bridge":"https://dsh.6863083.ru/hooks/sheet","workdir":"/var/lib/sheet-agent/work"}'::jsonb)
on conflict (agent_id) do update
  set name = excluded.name,
      agent_type = excluded.agent_type,
      capabilities = excluded.capabilities,
      enabled = true;

-- Изоляция от публичного Data API.
revoke all on schema agent_bridge from anon, authenticated;
revoke all on all tables in schema agent_bridge from anon, authenticated;
revoke all on all sequences in schema agent_bridge from anon, authenticated;
