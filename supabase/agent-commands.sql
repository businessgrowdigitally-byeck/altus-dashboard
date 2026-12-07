-- ============================================================================
-- ALTUS — comandos da barra do agente (/api/command)
-- Cole este arquivo inteiro no SQL Editor do Supabase e clique em "Run".
-- Pode rodar mais de uma vez sem problema: tudo é idempotente.
-- Depende de supabase/schema.sql (rode aquele antes).
-- ============================================================================

-- Um registro por comando: a frase, o que o modelo propôs e quanto custou.
-- O servidor grava com o token do próprio usuário (nunca service role). As
-- ações NÃO são aplicadas aqui: o app as aplica pelo store; `undone_at` marca
-- um comando desfeito pelo usuário.
create table if not exists public.agent_commands (
  id                          uuid        primary key default gen_random_uuid(),
  user_id                     uuid        not null default auth.uid()
                                          references auth.users (id) on delete cascade,
  input_text                  text        not null check (char_length(input_text) between 1 and 500),
  input_mode                  text        not null check (input_mode in ('voice', 'text')),
  model                       text        not null,
  -- pending: recebido, ainda sem resultado (se ficar assim, a chamada caiu no meio).
  status                      text        not null default 'pending'
                                          check (status in ('pending', 'done', 'clarify', 'failed')),
  actions                     jsonb       not null default '[]'::jsonb,
  reply_text                  text,
  input_tokens                integer,
  output_tokens               integer,
  cache_read_input_tokens     integer,
  cache_creation_input_tokens integer,
  latency_ms                  integer,
  error                       text,
  undone_at                   timestamptz,
  created_at                  timestamptz not null default now()
);

create index if not exists agent_commands_user_created_idx
  on public.agent_commands (user_id, created_at desc);

-- ----------------------------------------------------------------------------
-- Row Level Security: cada pessoa só lê, cria e altera os próprios comandos.
-- Sem política de delete: o histórico fica (desfazer usa `undone_at`).
-- ----------------------------------------------------------------------------
alter table public.agent_commands enable row level security;

drop policy if exists agent_commands_select_own on public.agent_commands;
create policy agent_commands_select_own on public.agent_commands
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists agent_commands_insert_own on public.agent_commands;
create policy agent_commands_insert_own on public.agent_commands
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists agent_commands_update_own on public.agent_commands;
create policy agent_commands_update_own on public.agent_commands
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- ============================================================================
-- Limite de uso dos comandos (/api/command), separado do limite do chat.
-- Mesma lógica de consume_chat_quota (supabase/schema.sql): o usuário só LÊ a
-- própria linha; quem grava é a função, que usa auth.uid() — então ninguém
-- consegue zerar o próprio contador pela chave pública do app.
-- ============================================================================
create table if not exists public.command_usage (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  day          date        not null,
  day_count    integer     not null default 0,
  window_start timestamptz not null default now(),
  window_count integer     not null default 0,
  updated_at   timestamptz not null default now()
);

alter table public.command_usage enable row level security;

drop policy if exists command_usage_select_own on public.command_usage;
create policy command_usage_select_own on public.command_usage
  for select to authenticated
  using ((select auth.uid()) = user_id);
-- Sem políticas de insert/update/delete: só a função grava.

-- Registra um comando e diz se ele cabe nos limites. O dia vira à meia-noite
-- de Brasília. Os limites vêm do servidor; chamar a função direto com limites
-- maiores só aumenta o próprio contador, nunca o reduz.
create or replace function public.consume_command_quota(p_daily_limit integer, p_minute_limit integer)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  today date := (now() at time zone 'America/Sao_Paulo')::date;
  r public.command_usage;
  daily integer := greatest(1, coalesce(p_daily_limit, 1));
  per_minute integer := greatest(1, coalesce(p_minute_limit, 1));
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  insert into public.command_usage (user_id, day) values (uid, today)
  on conflict (user_id) do nothing;

  select * into r from public.command_usage where user_id = uid for update;

  if r.day <> today then
    r.day := today;
    r.day_count := 0;
  end if;
  if r.window_start < now() - interval '1 minute' then
    r.window_start := now();
    r.window_count := 0;
  end if;

  if r.day_count >= daily then
    update public.command_usage
      set day = r.day, day_count = r.day_count, window_start = r.window_start,
          window_count = r.window_count, updated_at = now()
      where user_id = uid;
    return json_build_object('allowed', false, 'reason', 'daily', 'used', r.day_count, 'limit', daily);
  end if;
  if r.window_count >= per_minute then
    update public.command_usage
      set day = r.day, day_count = r.day_count, window_start = r.window_start,
          window_count = r.window_count, updated_at = now()
      where user_id = uid;
    return json_build_object('allowed', false, 'reason', 'minute', 'used', r.day_count, 'limit', daily);
  end if;

  update public.command_usage
    set day = r.day, day_count = r.day_count + 1, window_start = r.window_start,
        window_count = r.window_count + 1, updated_at = now()
    where user_id = uid;
  return json_build_object('allowed', true, 'used', r.day_count + 1, 'limit', daily);
end;
$$;

revoke all on function public.consume_command_quota(integer, integer) from public, anon;
grant execute on function public.consume_command_quota(integer, integer) to authenticated;
