-- Морской бой: базовая схема данных Supabase, версия 1.0
-- ВАЖНО: это стартовая миграция структуры, а не полностью готовый backend.
-- Игровые изменения должны выполняться только через Edge Functions / доверенные
-- серверные транзакции. Не выдавайте клиентам service_role key.

begin;

create extension if not exists pgcrypto with schema extensions;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

-- Состояние этапа игры и роли.
create type public.game_phase as enum (
  'waiting_for_teams',
  'placement',
  'ready_to_start',
  'active',
  'pending_answer',
  'finished',
  'cancelled'
);

create type private.member_role as enum ('team', 'teacher');
create type private.attempt_result as enum (
  'miss',
  'pending',
  'confirmed_hit',
  'wrong_answer',
  'no_answer'
);
create type private.ship_orientation as enum ('horizontal', 'vertical');

-- Публичная часть игры: только информация, которую могут видеть обе команды.
create table public.games (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique check (room_code ~ '^[A-Z0-9]{6}$'),
  phase public.game_phase not null default 'waiting_for_teams',
  is_paused boolean not null default false,
  active_team_id uuid,
  pending_attempt_id uuid,
  created_by uuid not null references auth.users(id),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((phase = 'pending_answer') = (pending_attempt_id is not null))
);

create table public.game_teams (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  slot smallint not null check (slot in (1, 2)),
  name text not null check (char_length(trim(name)) between 1 and 40),
  score integer not null default 0 check (score >= 0),
  fleet_ready boolean not null default false,
  destroyed_ships smallint not null default 0 check (destroyed_ships between 0 and 10),
  created_at timestamptz not null default now(),
  unique (game_id, slot),
  unique (id, game_id)
);

alter table public.games
  add constraint games_active_team_fk
  foreign key (active_team_id, id) references public.game_teams(id, game_id)
  deferrable initially deferred;

-- Секреты приглашений и членство доступны только доверенной серверной части.
create table private.game_invites (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  role private.member_role not null,
  team_id uuid,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check ((role = 'teacher' and team_id is null) or (role = 'team' and team_id is not null)),
  foreign key (team_id, game_id) references public.game_teams(id, game_id) on delete cascade
);

create table private.game_memberships (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role private.member_role not null,
  team_id uuid,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz,
  check ((role = 'teacher' and team_id is null) or (role = 'team' and team_id is not null)),
  foreign key (team_id, game_id) references public.game_teams(id, game_id) on delete cascade,
  unique (game_id, user_id)
);

-- Первая версия: один браузер/учётная сессия на команду и один ведущий на игру.
create unique index one_team_session_per_game
  on private.game_memberships(game_id, team_id)
  where role = 'team';
create unique index one_teacher_session_per_game
  on private.game_memberships(game_id)
  where role = 'teacher';
create index game_memberships_user_idx on private.game_memberships(user_id, game_id);

-- Секретный банк вопросов. Не размещать в открытой схеме public.
create table private.question_bank (
  question_id smallint primary key check (question_id between 1 and 79),
  prompt text not null,
  answer_key text not null,
  explanation text,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Скрытый флот команд.
create table private.fleet_ships (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  team_id uuid not null,
  length smallint not null check (length between 1 and 4),
  orientation private.ship_orientation not null,
  start_row smallint not null check (start_row between 1 and 10),
  start_col smallint not null check (start_col between 1 and 10),
  created_at timestamptz not null default now(),
  foreign key (team_id, game_id) references public.game_teams(id, game_id) on delete cascade,
  unique (id, team_id, game_id)
);

create table private.fleet_cells (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  team_id uuid not null,
  ship_id uuid not null,
  row_no smallint not null check (row_no between 1 and 10),
  col_no smallint not null check (col_no between 1 and 10),
  is_confirmed_hit boolean not null default false,
  foreign key (team_id, game_id) references public.game_teams(id, game_id) on delete cascade,
  foreign key (ship_id, team_id, game_id) references private.fleet_ships(id, team_id, game_id) on delete cascade,
  unique (game_id, team_id, row_no, col_no)
);

-- Все попытки сохраняются. wrong_answer/no_answer не повреждают клетку;
-- такая координата может быть выбрана повторно позднее.
create table private.shot_attempts (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  attacking_team_id uuid not null,
  defending_team_id uuid not null,
  row_no smallint not null check (row_no between 1 and 10),
  col_no smallint not null check (col_no between 1 and 10),
  result private.attempt_result not null,
  question_id smallint references private.question_bank(question_id),
  idempotency_key uuid not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  foreign key (attacking_team_id, game_id) references public.game_teams(id, game_id),
  foreign key (defending_team_id, game_id) references public.game_teams(id, game_id),
  check (attacking_team_id <> defending_team_id),
  check (
    (result = 'pending' and question_id is not null and resolved_at is null)
    or (result = 'miss' and question_id is null and resolved_at is not null)
    or (result in ('confirmed_hit', 'wrong_answer', 'no_answer')
        and question_id is not null and resolved_at is not null)
  )
);

create unique index shot_attempts_idempotency_idx
  on private.shot_attempts(game_id, idempotency_key);
create index shot_attempts_game_time_idx
  on private.shot_attempts(game_id, created_at);
-- At most one unresolved answer per game.
create unique index one_pending_attempt_per_game
  on private.shot_attempts(game_id) where result = 'pending';
-- A miss, pending hit, or confirmed hit reserves the coordinate. Failed answers do not.
create unique index one_reserved_coordinate_per_attacker
  on private.shot_attempts(game_id, attacking_team_id, defending_team_id, row_no, col_no)
  where result in ('miss', 'pending', 'confirmed_hit');
create index shot_attempts_coordinate_idx
  on private.shot_attempts(game_id, attacking_team_id, row_no, col_no);

-- Учёт вопросов: в одном цикле каждая карточка выдаётся не более одного раза.
create table private.question_draws (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games(id) on delete cascade,
  deck_cycle integer not null check (deck_cycle >= 1),
  question_id smallint not null references private.question_bank(question_id),
  attempt_id uuid not null unique references private.shot_attempts(id) on delete cascade,
  drawn_at timestamptz not null default now(),
  unique (game_id, deck_cycle, question_id)
);

-- Полный внутренний журнал. Не отдавать напрямую клиентам.
create table private.game_events (
  id bigint generated always as identity primary key,
  game_id uuid not null references public.games(id) on delete cascade,
  actor_user_id uuid references auth.users(id),
  event_type text not null,
  event_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index game_events_game_id_idx on private.game_events(game_id, id);

-- Помощники для RLS и авторизации приватных Realtime-каналов.
create or replace function public.is_game_member(p_game_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.game_memberships m
    where m.game_id = p_game_id
      and m.user_id = auth.uid()
  );
$$;

create or replace function public.can_receive_game_topic(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.game_memberships m
    where m.user_id = auth.uid()
      and (
        p_topic = 'game:' || m.game_id::text
        or (m.role = 'teacher' and p_topic = 'game:' || m.game_id::text || ':teacher')
        or (m.role = 'team' and p_topic = 'game:' || m.game_id::text || ':team:' || m.team_id::text)
      )
  );
$$;

revoke all on function public.is_game_member(uuid) from public, anon;
revoke all on function public.can_receive_game_topic(text) from public, anon;
grant execute on function public.is_game_member(uuid) to authenticated;
grant execute on function public.can_receive_game_topic(text) to authenticated;

-- RLS включён на всех таблицах открытой схемы.
alter table public.games enable row level security;
alter table public.game_teams enable row level security;

revoke all on public.games from anon, authenticated;
revoke all on public.game_teams from anon, authenticated;
grant select on public.games to authenticated;
grant select on public.game_teams to authenticated;

create policy "Members can read their game"
  on public.games for select to authenticated
  using (public.is_game_member(id));

create policy "Members can read team names and public scores"
  on public.game_teams for select to authenticated
  using (public.is_game_member(game_id));

-- Участники могут только получать приватные Broadcast-сообщения.
-- Клиентская публикация игровых команд запрещена: мутации выполняются сервером.
create policy "Only authorized game members receive private broadcasts"
  on realtime.messages for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and public.can_receive_game_topic((select realtime.topic()))
  );

commit;

-- Ручные настройки в Supabase Dashboard перед запуском:
-- 1) Включить Anonymous Sign-Ins в Auth.
-- 2) В Realtime Settings отключить Allow public access (только private channels).
-- 3) Убедиться, что схема private не добавлена в Exposed schemas.
-- 4) Загрузить банк вопросов в private.question_bank только доверенной серверной процедурой.
-- 5) Создать Edge Functions для создания/входа в игру, расстановки, хода,
--    проверки ответа, паузы/продолжения, отмены решения и выдачи role-filtered snapshot.
-- 6) Все Edge Functions должны проверять JWT, членство, роль, фазу игры,
--    активную команду и idempotency_key. Service role key хранить только в secrets.
