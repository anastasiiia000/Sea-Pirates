-- Морской бой: транзакционные серверные RPC-функции v1.1
-- Применять ПОСЛЕ базовой миграции supabase_schema_v1.sql.
-- Все RPC ниже доступны только роли service_role. Клиенты вызывают их через Edge Function.

begin;

-- Дополнительные поля состояния партии.
alter table public.games
  add column if not exists deck_cycle integer not null default 1 check (deck_cycle >= 1),
  add column if not exists winner_team_id uuid,
  add column if not exists cancel_reason text;

alter table public.games
  add constraint games_winner_team_fk
  foreign key (winner_team_id, id)
  references public.game_teams(id, game_id)
  deferrable initially deferred;

alter table private.game_invites
  add column if not exists consumed_by uuid references auth.users(id) on delete set null;

alter table private.shot_attempts
  add column if not exists judged_by uuid references auth.users(id);

-- Единый журнал идемпотентности для всех изменяющих команд.
create table if not exists private.command_requests (
  actor_user_id uuid not null references auth.users(id) on delete cascade,
  idempotency_key uuid not null,
  action text not null,
  request_hash text not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (actor_user_id, idempotency_key)
);

create index if not exists command_requests_created_at_idx
  on private.command_requests(created_at);

-- Вставка ключа идемпотентности. Возвращает сохранённый ответ при безопасном повторе.
create or replace function private.begin_command(
  p_actor_id uuid,
  p_idempotency_key uuid,
  p_action text,
  p_request jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_inserted integer;
  v_action text;
  v_request_hash text;
  v_response jsonb;
begin
  if p_actor_id is null or p_idempotency_key is null or nullif(trim(p_action), '') is null then
    raise exception using message = 'INVALID_INPUT';
  end if;

  v_hash := encode(extensions.digest(convert_to(coalesce(p_request, 'null'::jsonb)::text, 'UTF8'), 'sha256'), 'hex');

  insert into private.command_requests(actor_user_id, idempotency_key, action, request_hash)
  values (p_actor_id, p_idempotency_key, p_action, v_hash)
  on conflict (actor_user_id, idempotency_key) do nothing;

  get diagnostics v_inserted = row_count;
  if v_inserted = 1 then
    return null;
  end if;

  select action, request_hash, response
    into v_action, v_request_hash, v_response
  from private.command_requests
  where actor_user_id = p_actor_id
    and idempotency_key = p_idempotency_key
  for update;

  if v_action is distinct from p_action or v_request_hash is distinct from v_hash then
    raise exception using message = 'IDEMPOTENCY_KEY_REUSED';
  end if;
  if v_response is null then
    raise exception using message = 'REQUEST_IN_PROGRESS';
  end if;
  return v_response;
end;
$$;

create or replace function private.complete_command(
  p_actor_id uuid,
  p_idempotency_key uuid,
  p_response jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.command_requests
  set response = p_response
  where actor_user_id = p_actor_id
    and idempotency_key = p_idempotency_key;
$$;

-- -----------------------------------------------------------------------------
-- Создание комнаты. Токены приглашений уже хешированы в Edge Function.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_create_game(
  p_actor_id uuid,
  p_team1_name text,
  p_team2_name text,
  p_room_code text,
  p_teacher_token_hash text,
  p_team1_token_hash text,
  p_team2_token_hash text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_game_id uuid;
  v_team1_id uuid;
  v_team2_id uuid;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'create-game',
    jsonb_build_object('team1Name', p_team1_name, 'team2Name', p_team2_name)
  );
  if v_replay is not null then return v_replay; end if;

  if nullif(trim(p_team1_name), '') is null or char_length(trim(p_team1_name)) > 40
     or nullif(trim(p_team2_name), '') is null or char_length(trim(p_team2_name)) > 40
     or p_room_code !~ '^[A-Z0-9]{6}$'
     or p_teacher_token_hash !~ '^[a-f0-9]{64}$'
     or p_team1_token_hash !~ '^[a-f0-9]{64}$'
     or p_team2_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception using message = 'INVALID_INPUT';
  end if;

  insert into public.games(room_code, phase, created_by)
  values (p_room_code, 'waiting_for_teams', p_actor_id)
  on conflict (room_code) do nothing
  returning id into v_game_id;
  if v_game_id is null then
    raise exception using message = 'ROOM_CODE_TAKEN';
  end if;

  insert into public.game_teams(game_id, slot, name)
  values (v_game_id, 1, trim(p_team1_name))
  returning id into v_team1_id;

  insert into public.game_teams(game_id, slot, name)
  values (v_game_id, 2, trim(p_team2_name))
  returning id into v_team2_id;

  insert into private.game_invites(game_id, role, team_id, token_hash, expires_at)
  values
    (v_game_id, 'teacher', null, p_teacher_token_hash, now() + interval '7 days'),
    (v_game_id, 'team', v_team1_id, p_team1_token_hash, now() + interval '7 days'),
    (v_game_id, 'team', v_team2_id, p_team2_token_hash, now() + interval '7 days');

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (v_game_id, p_actor_id, 'game_created', jsonb_build_object('roomCode', p_room_code));

  v_result := jsonb_build_object(
    'gameId', v_game_id,
    'roomCode', p_room_code,
    'phase', 'waiting_for_teams',
    'teams', jsonb_build_array(
      jsonb_build_object('id', v_team1_id, 'slot', 1, 'name', trim(p_team1_name)),
      jsonb_build_object('id', v_team2_id, 'slot', 2, 'name', trim(p_team2_name))
    )
  );
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Присоединение по SHA-256-хешу секретного токена приглашения.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_join_game(
  p_actor_id uuid,
  p_invite_hash text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_invite private.game_invites%rowtype;
  v_game public.games%rowtype;
  v_existing private.game_memberships%rowtype;
  v_membership_id uuid;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'join-game',
    jsonb_build_object('inviteHash', p_invite_hash)
  );
  if v_replay is not null then return v_replay; end if;

  if p_invite_hash !~ '^[a-f0-9]{64}$' then
    raise exception using message = 'INVALID_INVITE';
  end if;

  select * into v_invite
  from private.game_invites
  where token_hash = p_invite_hash
  for update;

  if not found or v_invite.revoked_at is not null or v_invite.expires_at <= now() then
    raise exception using message = 'INVITE_INVALID_OR_EXPIRED';
  end if;

  select * into v_game from public.games where id = v_invite.game_id for update;
  if not found or v_game.phase in ('finished', 'cancelled') then
    raise exception using message = 'GAME_NOT_JOINABLE';
  end if;

  select * into v_existing
  from private.game_memberships
  where game_id = v_invite.game_id and user_id = p_actor_id;

  if found then
    if v_existing.role <> v_invite.role or v_existing.team_id is distinct from v_invite.team_id then
      raise exception using message = 'INVITE_ROLE_MISMATCH';
    end if;
    v_membership_id := v_existing.id;
    update private.game_memberships set last_seen_at = now() where id = v_membership_id;
  else
    if v_game.phase not in ('waiting_for_teams', 'placement') then
      raise exception using message = 'GAME_ALREADY_STARTED';
    end if;
    if v_invite.consumed_by is not null and v_invite.consumed_by <> p_actor_id then
      raise exception using message = 'INVITE_ALREADY_USED';
    end if;

    insert into private.game_memberships(game_id, user_id, role, team_id, last_seen_at)
    values (v_invite.game_id, p_actor_id, v_invite.role, v_invite.team_id, now())
    returning id into v_membership_id;

    update private.game_invites
    set consumed_by = p_actor_id
    where id = v_invite.id;

    if v_invite.role = 'team' and (
      select count(*) from private.game_memberships
      where game_id = v_invite.game_id and role = 'team'
    ) = 2 then
      update public.games
      set phase = 'placement', updated_at = now()
      where id = v_invite.game_id and phase = 'waiting_for_teams';
    end if;
    select * into v_game from public.games where id = v_invite.game_id;
  end if;

  v_result := jsonb_build_object(
    'membershipId', v_membership_id,
    'gameId', v_invite.game_id,
    'role', v_invite.role::text,
    'teamId', v_invite.team_id,
    'roomCode', v_game.room_code,
    'phase', v_game.phase::text
  );
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
exception
  when unique_violation then
    raise exception using message = 'ROLE_SLOT_ALREADY_OCCUPIED';
end;
$$;

-- -----------------------------------------------------------------------------
-- Полная замена неподтверждённой расстановки флота.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_place_fleet(
  p_actor_id uuid,
  p_game_id uuid,
  p_ships jsonb,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_team_id uuid;
  v_game_phase public.game_phase;
  v_fleet_ready boolean;
  v_total integer;
  v_count_1 integer;
  v_count_2 integer;
  v_count_3 integer;
  v_count_4 integer;
  v_ship record;
  v_ship_id uuid;
  v_i integer;
  v_row integer;
  v_col integer;
  v_cells integer := 0;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'place-fleet',
    jsonb_build_object('gameId', p_game_id, 'ships', p_ships)
  );
  if v_replay is not null then return v_replay; end if;

  select m.team_id into v_team_id
  from private.game_memberships m
  where m.game_id = p_game_id and m.user_id = p_actor_id and m.role = 'team';
  if v_team_id is null then raise exception using message = 'FORBIDDEN'; end if;

  select g.phase, t.fleet_ready into v_game_phase, v_fleet_ready
  from public.games g
  join public.game_teams t on t.game_id = g.id and t.id = v_team_id
  where g.id = p_game_id
  for update of g, t;

  if v_game_phase <> 'placement' or v_fleet_ready then
    raise exception using message = 'PLACEMENT_LOCKED';
  end if;
  if jsonb_typeof(p_ships) is distinct from 'array' then
    raise exception using message = 'FLEET_INVALID';
  end if;
  if jsonb_array_length(p_ships) <> 10 then
    raise exception using message = 'FLEET_INVALID';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_ships) as x(ship)
    where jsonb_typeof(x.ship->'length') is distinct from 'number'
       or jsonb_typeof(x.ship->'startRow') is distinct from 'number'
       or jsonb_typeof(x.ship->'startCol') is distinct from 'number'
       or coalesce((x.ship->>'orientation') not in ('horizontal', 'vertical'), true)
       or coalesce((x.ship->>'length') !~ '^[1-4]$', true)
       or coalesce((x.ship->>'startRow') !~ '^(?:[1-9]|10)$', true)
       or coalesce((x.ship->>'startCol') !~ '^(?:[1-9]|10)$', true)
  ) then
    raise exception using message = 'FLEET_INVALID';
  end if;

  select count(*),
         count(*) filter (where (ship->>'length')::integer = 1),
         count(*) filter (where (ship->>'length')::integer = 2),
         count(*) filter (where (ship->>'length')::integer = 3),
         count(*) filter (where (ship->>'length')::integer = 4)
    into v_total, v_count_1, v_count_2, v_count_3, v_count_4
  from jsonb_array_elements(p_ships) as x(ship);

  if v_total <> 10 or v_count_1 <> 4 or v_count_2 <> 3 or v_count_3 <> 2 or v_count_4 <> 1 then
    raise exception using message = 'FLEET_INVALID';
  end if;

  -- Проверка выхода за границы поля.
  if exists (
    with ship_data as (
      select ordinality::integer as ship_no,
             (value->>'length')::integer as ship_length,
             value->>'orientation' as orientation,
             (value->>'startRow')::integer as start_row,
             (value->>'startCol')::integer as start_col
      from jsonb_array_elements(p_ships) with ordinality
    ), cells as (
      select ship_no,
             start_row + case when orientation = 'vertical' then n else 0 end as row_no,
             start_col + case when orientation = 'horizontal' then n else 0 end as col_no
      from ship_data
      cross join lateral generate_series(0, ship_length - 1) as offsets(n)
    )
    select 1 from cells where row_no not between 1 and 10 or col_no not between 1 and 10
  ) then
    raise exception using message = 'FLEET_OUT_OF_BOUNDS';
  end if;

  -- Запрет пересечения и соприкосновения разных кораблей, включая диагонали.
  if exists (
    with ship_data as (
      select ordinality::integer as ship_no,
             (value->>'length')::integer as ship_length,
             value->>'orientation' as orientation,
             (value->>'startRow')::integer as start_row,
             (value->>'startCol')::integer as start_col
      from jsonb_array_elements(p_ships) with ordinality
    ), cells as (
      select ship_no,
             start_row + case when orientation = 'vertical' then n else 0 end as row_no,
             start_col + case when orientation = 'horizontal' then n else 0 end as col_no
      from ship_data
      cross join lateral generate_series(0, ship_length - 1) as offsets(n)
    )
    select 1
    from cells a
    join cells b on a.ship_no < b.ship_no
      and abs(a.row_no - b.row_no) <= 1
      and abs(a.col_no - b.col_no) <= 1
  ) then
    raise exception using message = 'FLEET_SHIPS_TOUCH';
  end if;

  delete from private.fleet_ships where game_id = p_game_id and team_id = v_team_id;

  for v_ship in
    select value
    from jsonb_array_elements(p_ships) with ordinality as x(value, ordinality)
    order by ordinality
  loop
    insert into private.fleet_ships(game_id, team_id, length, orientation, start_row, start_col)
    values (
      p_game_id,
      v_team_id,
      (v_ship.value->>'length')::smallint,
      (v_ship.value->>'orientation')::private.ship_orientation,
      (v_ship.value->>'startRow')::smallint,
      (v_ship.value->>'startCol')::smallint
    )
    returning id into v_ship_id;

    for v_i in 0..((v_ship.value->>'length')::integer - 1) loop
      v_row := (v_ship.value->>'startRow')::integer
        + case when v_ship.value->>'orientation' = 'vertical' then v_i else 0 end;
      v_col := (v_ship.value->>'startCol')::integer
        + case when v_ship.value->>'orientation' = 'horizontal' then v_i else 0 end;
      insert into private.fleet_cells(game_id, team_id, ship_id, row_no, col_no)
      values (p_game_id, v_team_id, v_ship_id, v_row, v_col);
      v_cells := v_cells + 1;
    end loop;
  end loop;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'fleet_placed', jsonb_build_object('ships', 10, 'cells', v_cells));

  v_result := jsonb_build_object('fleetSaved', true, 'fleetReady', false, 'shipsPlaced', 10, 'cellsPlaced', v_cells);
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Подтверждение флота и готовность обеих команд.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_confirm_fleet(
  p_actor_id uuid,
  p_game_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_team_id uuid;
  v_phase public.game_phase;
  v_ship_count integer;
  v_cell_count integer;
  v_ready_count integer;
  v_result jsonb;
begin
  v_replay := private.begin_command(p_actor_id, p_idempotency_key, 'confirm-fleet', jsonb_build_object('gameId', p_game_id));
  if v_replay is not null then return v_replay; end if;

  select team_id into v_team_id
  from private.game_memberships
  where game_id = p_game_id and user_id = p_actor_id and role = 'team';
  if v_team_id is null then raise exception using message = 'FORBIDDEN'; end if;

  select phase into v_phase from public.games where id = p_game_id for update;
  if v_phase <> 'placement' then raise exception using message = 'PLACEMENT_LOCKED'; end if;

  select count(*) into v_ship_count from private.fleet_ships where game_id = p_game_id and team_id = v_team_id;
  select count(*) into v_cell_count from private.fleet_cells where game_id = p_game_id and team_id = v_team_id;
  if v_ship_count <> 10 or v_cell_count <> 20 then raise exception using message = 'FLEET_INVALID'; end if;

  update public.game_teams set fleet_ready = true where id = v_team_id and game_id = p_game_id;
  select count(*) into v_ready_count from public.game_teams where game_id = p_game_id and fleet_ready;
  if v_ready_count = 2 then
    update public.games set phase = 'ready_to_start', updated_at = now() where id = p_game_id;
  end if;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'fleet_confirmed', jsonb_build_object('teamId', v_team_id, 'bothTeamsReady', v_ready_count = 2));

  v_result := jsonb_build_object('fleetReady', true, 'gamePhase', case when v_ready_count = 2 then 'ready_to_start' else 'placement' end, 'bothTeamsReady', v_ready_count = 2);
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Запуск игры ведущим.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_start_game(
  p_actor_id uuid,
  p_game_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_phase public.game_phase;
  v_team_id uuid;
  v_result jsonb;
begin
  v_replay := private.begin_command(p_actor_id, p_idempotency_key, 'start-game', jsonb_build_object('gameId', p_game_id));
  if v_replay is not null then return v_replay; end if;

  if not exists (select 1 from private.game_memberships where game_id = p_game_id and user_id = p_actor_id and role = 'teacher') then
    raise exception using message = 'FORBIDDEN';
  end if;

  select phase into v_phase from public.games where id = p_game_id for update;
  if v_phase <> 'ready_to_start' then raise exception using message = 'GAME_NOT_READY'; end if;

  if (select count(*) from public.game_teams where game_id = p_game_id and fleet_ready) <> 2
     or (select count(*) from private.game_memberships where game_id = p_game_id and role = 'team') <> 2 then
    raise exception using message = 'GAME_NOT_READY';
  end if;

  select id into v_team_id
  from public.game_teams
  where game_id = p_game_id
  order by random()
  limit 1;

  update public.games
  set phase = 'active', active_team_id = v_team_id, started_at = now(), updated_at = now()
  where id = p_game_id;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'game_started', jsonb_build_object('activeTeamId', v_team_id));

  v_result := jsonb_build_object('phase', 'active', 'activeTeamId', v_team_id, 'startedAt', now());
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Выстрел: промах передаёт ход; попадание создаёт ожидание вопроса.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_fire_shot(
  p_actor_id uuid,
  p_game_id uuid,
  p_row_no integer,
  p_col_no integer,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_game public.games%rowtype;
  v_attacker_id uuid;
  v_defender_id uuid;
  v_ship_id uuid;
  v_attempt_id uuid;
  v_question_id smallint;
  v_prompt text;
  v_answer_key text;
  v_explanation text;
  v_cycle integer;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'fire-shot',
    jsonb_build_object('gameId', p_game_id, 'rowNo', p_row_no, 'colNo', p_col_no)
  );
  if v_replay is not null then return v_replay; end if;

  select * into v_game from public.games where id = p_game_id for update;
  if not found then raise exception using message = 'GAME_NOT_FOUND'; end if;
  if v_game.is_paused then raise exception using message = 'GAME_PAUSED'; end if;
  if v_game.phase <> 'active' then raise exception using message = 'GAME_NOT_ACTIVE'; end if;
  if p_row_no not between 1 and 10 or p_col_no not between 1 and 10 then
    raise exception using message = 'INVALID_COORDINATE';
  end if;

  select team_id into v_attacker_id
  from private.game_memberships
  where game_id = p_game_id and user_id = p_actor_id and role = 'team';
  if v_attacker_id is null then raise exception using message = 'FORBIDDEN'; end if;
  if v_game.active_team_id <> v_attacker_id then raise exception using message = 'NOT_YOUR_TURN'; end if;

  select id into v_defender_id from public.game_teams where game_id = p_game_id and id <> v_attacker_id;
  if v_defender_id is null then raise exception using message = 'INVALID_TEAMS'; end if;

  if exists (
    select 1 from private.shot_attempts
    where game_id = p_game_id
      and attacking_team_id = v_attacker_id
      and defending_team_id = v_defender_id
      and row_no = p_row_no and col_no = p_col_no
      and result in ('miss', 'pending', 'confirmed_hit')
  ) then
    raise exception using message = 'COORDINATE_ALREADY_USED';
  end if;

  select ship_id into v_ship_id
  from private.fleet_cells
  where game_id = p_game_id and team_id = v_defender_id
    and row_no = p_row_no and col_no = p_col_no;

  v_attempt_id := gen_random_uuid();

  if v_ship_id is null then
    insert into private.shot_attempts(
      id, game_id, attacking_team_id, defending_team_id, row_no, col_no,
      result, idempotency_key, created_by, created_at, resolved_at
    ) values (
      v_attempt_id, p_game_id, v_attacker_id, v_defender_id, p_row_no, p_col_no,
      'miss', p_idempotency_key, p_actor_id, now(), now()
    );

    update public.games set active_team_id = v_defender_id, updated_at = now() where id = p_game_id;
    insert into private.game_events(game_id, actor_user_id, event_type, event_data)
    values (p_game_id, p_actor_id, 'shot_missed', jsonb_build_object('attemptId', v_attempt_id, 'attackingTeamId', v_attacker_id, 'defendingTeamId', v_defender_id, 'rowNo', p_row_no, 'colNo', p_col_no));

    v_result := jsonb_build_object('outcome', 'miss', 'attemptId', v_attempt_id, 'rowNo', p_row_no, 'colNo', p_col_no, 'attackingTeamId', v_attacker_id, 'defendingTeamId', v_defender_id, 'nextActiveTeamId', v_defender_id, 'phase', 'active');
    perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
    return v_result;
  end if;

  v_cycle := v_game.deck_cycle;
  select question_id, prompt, answer_key, explanation
    into v_question_id, v_prompt, v_answer_key, v_explanation
  from private.question_bank q
  where q.is_active
    and not exists (
      select 1 from private.question_draws d
      where d.game_id = p_game_id and d.deck_cycle = v_cycle and d.question_id = q.question_id
    )
  order by random()
  limit 1;

  if v_question_id is null then
    update public.games set deck_cycle = deck_cycle + 1, updated_at = now()
    where id = p_game_id returning deck_cycle into v_cycle;

    select question_id, prompt, answer_key, explanation
      into v_question_id, v_prompt, v_answer_key, v_explanation
    from private.question_bank
    where is_active
    order by random()
    limit 1;
  end if;

  if v_question_id is null then raise exception using message = 'QUESTION_BANK_EMPTY'; end if;

  insert into private.shot_attempts(
    id, game_id, attacking_team_id, defending_team_id, row_no, col_no,
    result, question_id, idempotency_key, created_by, created_at
  ) values (
    v_attempt_id, p_game_id, v_attacker_id, v_defender_id, p_row_no, p_col_no,
    'pending', v_question_id, p_idempotency_key, p_actor_id, now()
  );

  insert into private.question_draws(game_id, deck_cycle, question_id, attempt_id)
  values (p_game_id, v_cycle, v_question_id, v_attempt_id);

  update public.games
  set phase = 'pending_answer', pending_attempt_id = v_attempt_id, updated_at = now()
  where id = p_game_id;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'question_issued', jsonb_build_object('attemptId', v_attempt_id, 'attackingTeamId', v_attacker_id, 'rowNo', p_row_no, 'colNo', p_col_no, 'questionId', v_question_id, 'deckCycle', v_cycle));

  v_result := jsonb_build_object(
    'outcome', 'question_required',
    'attemptId', v_attempt_id,
    'attackingTeamId', v_attacker_id,
    'defendingTeamId', v_defender_id,
    'rowNo', p_row_no,
    'colNo', p_col_no,
    'phase', 'pending_answer',
    'question', jsonb_build_object('id', v_question_id, 'number', v_question_id, 'prompt', v_prompt),
    'answerKey', v_answer_key,
    'explanation', v_explanation
  );
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Проверка ответа ведущим.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_judge_answer(
  p_actor_id uuid,
  p_game_id uuid,
  p_attempt_id uuid,
  p_verdict text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_game public.games%rowtype;
  v_attempt private.shot_attempts%rowtype;
  v_ship_id uuid;
  v_ship_destroyed boolean := false;
  v_fleet_destroyed boolean := false;
  v_score integer;
  v_destroyed_ships integer;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'judge-answer',
    jsonb_build_object('gameId', p_game_id, 'attemptId', p_attempt_id, 'verdict', p_verdict)
  );
  if v_replay is not null then return v_replay; end if;

  if p_verdict not in ('correct', 'incorrect', 'no_answer') then
    raise exception using message = 'INVALID_VERDICT';
  end if;
  if not exists (select 1 from private.game_memberships where game_id = p_game_id and user_id = p_actor_id and role = 'teacher') then
    raise exception using message = 'FORBIDDEN';
  end if;

  select * into v_game from public.games where id = p_game_id for update;
  if not found then raise exception using message = 'GAME_NOT_FOUND'; end if;
  if v_game.is_paused then raise exception using message = 'GAME_PAUSED'; end if;
  if v_game.phase <> 'pending_answer' or v_game.pending_attempt_id <> p_attempt_id then
    raise exception using message = 'NO_PENDING_ANSWER';
  end if;

  select * into v_attempt from private.shot_attempts
  where id = p_attempt_id and game_id = p_game_id for update;
  if not found or v_attempt.result <> 'pending' then raise exception using message = 'ATTEMPT_ALREADY_RESOLVED'; end if;

  if p_verdict = 'correct' then
    update private.shot_attempts
    set result = 'confirmed_hit', resolved_at = now(), judged_by = p_actor_id
    where id = p_attempt_id;

    select ship_id into v_ship_id from private.fleet_cells
    where game_id = p_game_id and team_id = v_attempt.defending_team_id
      and row_no = v_attempt.row_no and col_no = v_attempt.col_no
    for update;
    if v_ship_id is null then raise exception using message = 'FLEET_STATE_INVALID'; end if;

    update private.fleet_cells
    set is_confirmed_hit = true
    where game_id = p_game_id and team_id = v_attempt.defending_team_id
      and row_no = v_attempt.row_no and col_no = v_attempt.col_no;

    select not exists (
      select 1 from private.fleet_cells
      where game_id = p_game_id and team_id = v_attempt.defending_team_id
        and ship_id = v_ship_id and not is_confirmed_hit
    ) into v_ship_destroyed;

    if v_ship_destroyed then
      update public.game_teams set destroyed_ships = destroyed_ships + 1
      where id = v_attempt.defending_team_id and game_id = p_game_id;
    end if;

    update public.game_teams set score = score + 1
    where id = v_attempt.attacking_team_id and game_id = p_game_id
    returning score into v_score;

    select not exists (
      select 1 from private.fleet_cells
      where game_id = p_game_id and team_id = v_attempt.defending_team_id
        and not is_confirmed_hit
    ) into v_fleet_destroyed;

    if v_fleet_destroyed then
      update public.games
      set phase = 'finished', pending_attempt_id = null,
          winner_team_id = v_attempt.attacking_team_id,
          finished_at = now(), updated_at = now()
      where id = p_game_id;
    else
      update public.games
      set phase = 'active', pending_attempt_id = null,
          active_team_id = v_attempt.attacking_team_id, updated_at = now()
      where id = p_game_id;
    end if;

    select destroyed_ships into v_destroyed_ships
    from public.game_teams where id = v_attempt.defending_team_id;

    v_result := jsonb_build_object(
      'attemptResult', 'confirmed_hit', 'scoreDelta', 1, 'score', v_score,
      'shipDestroyed', v_ship_destroyed, 'destroyedShips', v_destroyed_ships,
      'fleetDestroyed', v_fleet_destroyed,
      'phase', case when v_fleet_destroyed then 'finished' else 'active' end,
      'activeTeamId', case when v_fleet_destroyed then null else v_attempt.attacking_team_id end,
      'winnerTeamId', case when v_fleet_destroyed then v_attempt.attacking_team_id else null end,
      'rowNo', v_attempt.row_no, 'colNo', v_attempt.col_no,
      'attackingTeamId', v_attempt.attacking_team_id,
      'defendingTeamId', v_attempt.defending_team_id
    );
  else
    update private.shot_attempts
    set result = case when p_verdict = 'incorrect' then 'wrong_answer'::private.attempt_result else 'no_answer'::private.attempt_result end,
        resolved_at = now(), judged_by = p_actor_id
    where id = p_attempt_id;

    update public.games
    set phase = 'active', pending_attempt_id = null,
        active_team_id = v_attempt.defending_team_id, updated_at = now()
    where id = p_game_id;

    select score into v_score from public.game_teams where id = v_attempt.attacking_team_id;
    v_result := jsonb_build_object(
      'attemptResult', case when p_verdict = 'incorrect' then 'wrong_answer' else 'no_answer' end,
      'scoreDelta', 0, 'score', v_score,
      'shipDestroyed', false, 'fleetDestroyed', false,
      'phase', 'active', 'activeTeamId', v_attempt.defending_team_id,
      'rowNo', v_attempt.row_no, 'colNo', v_attempt.col_no,
      'attackingTeamId', v_attempt.attacking_team_id,
      'defendingTeamId', v_attempt.defending_team_id
    );
  end if;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'answer_judged', jsonb_build_object('attemptId', p_attempt_id, 'verdict', p_verdict, 'result', v_result));

  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Пауза / продолжение. Исходная игровая фаза не меняется.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_set_game_paused(
  p_actor_id uuid,
  p_game_id uuid,
  p_paused boolean,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_phase public.game_phase;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key,
    case when p_paused then 'pause-game' else 'resume-game' end,
    jsonb_build_object('gameId', p_game_id, 'paused', p_paused)
  );
  if v_replay is not null then return v_replay; end if;

  if not exists (select 1 from private.game_memberships where game_id = p_game_id and user_id = p_actor_id and role = 'teacher') then
    raise exception using message = 'FORBIDDEN';
  end if;
  select phase into v_phase from public.games where id = p_game_id for update;
  if v_phase not in ('active', 'pending_answer') then raise exception using message = 'GAME_NOT_PAUSABLE'; end if;

  update public.games set is_paused = p_paused, updated_at = now() where id = p_game_id;
  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, case when p_paused then 'game_paused' else 'game_resumed' end, '{}'::jsonb);

  v_result := jsonb_build_object('gameId', p_game_id, 'isPaused', p_paused, 'phase', v_phase::text);
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Отмена последней проверки до следующего игрового действия.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_undo_last_judgment(
  p_actor_id uuid,
  p_game_id uuid,
  p_attempt_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_game public.games%rowtype;
  v_attempt private.shot_attempts%rowtype;
  v_latest_event private.game_events%rowtype;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'undo-last-judgment',
    jsonb_build_object('gameId', p_game_id, 'attemptId', p_attempt_id)
  );
  if v_replay is not null then return v_replay; end if;

  if not exists (select 1 from private.game_memberships where game_id = p_game_id and user_id = p_actor_id and role = 'teacher') then
    raise exception using message = 'FORBIDDEN';
  end if;
  select * into v_game from public.games where id = p_game_id for update;
  if not found or v_game.is_paused or v_game.phase = 'cancelled' then
    raise exception using message = 'UNDO_NOT_ALLOWED';
  end if;

  select * into v_latest_event from private.game_events
  where game_id = p_game_id order by id desc limit 1;
  if v_latest_event.event_type <> 'answer_judged'
     or v_latest_event.event_data->>'attemptId' <> p_attempt_id::text then
    raise exception using message = 'UNDO_NOT_ALLOWED';
  end if;

  select * into v_attempt from private.shot_attempts
  where id = p_attempt_id and game_id = p_game_id for update;
  if not found or v_attempt.result not in ('confirmed_hit', 'wrong_answer', 'no_answer') then
    raise exception using message = 'UNDO_NOT_ALLOWED';
  end if;

  if v_attempt.result = 'confirmed_hit' then
    update private.fleet_cells
    set is_confirmed_hit = false
    where game_id = p_game_id and team_id = v_attempt.defending_team_id
      and row_no = v_attempt.row_no and col_no = v_attempt.col_no;

    update public.game_teams
    set score = greatest(0, score - 1)
    where id = v_attempt.attacking_team_id and game_id = p_game_id;

    update public.game_teams t
    set destroyed_ships = (
      select count(*)::smallint
      from private.fleet_ships s
      where s.game_id = p_game_id and s.team_id = t.id
        and not exists (
          select 1 from private.fleet_cells c
          where c.ship_id = s.id and not c.is_confirmed_hit
        )
    )
    where t.id = v_attempt.defending_team_id and t.game_id = p_game_id;
  end if;

  update private.shot_attempts
  set result = 'pending', resolved_at = null, judged_by = null
  where id = p_attempt_id;

  update public.games
  set phase = 'pending_answer', pending_attempt_id = p_attempt_id,
      active_team_id = v_attempt.attacking_team_id,
      winner_team_id = null, finished_at = null, updated_at = now()
  where id = p_game_id;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'judgment_undone', jsonb_build_object('attemptId', p_attempt_id, 'previousResult', v_attempt.result));

  v_result := jsonb_build_object('undone', true, 'attemptId', p_attempt_id, 'phase', 'pending_answer', 'activeTeamId', v_attempt.attacking_team_id);
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Досрочное завершение без присвоения победы.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_finish_game(
  p_actor_id uuid,
  p_game_id uuid,
  p_reason text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_replay jsonb;
  v_game public.games%rowtype;
  v_result jsonb;
begin
  v_replay := private.begin_command(
    p_actor_id, p_idempotency_key, 'finish-game',
    jsonb_build_object('gameId', p_game_id, 'reason', p_reason)
  );
  if v_replay is not null then return v_replay; end if;

  if not exists (select 1 from private.game_memberships where game_id = p_game_id and user_id = p_actor_id and role = 'teacher') then
    raise exception using message = 'FORBIDDEN';
  end if;
  if nullif(trim(p_reason), '') is null or char_length(trim(p_reason)) > 300 then
    raise exception using message = 'FINISH_REASON_REQUIRED';
  end if;

  select * into v_game from public.games where id = p_game_id for update;
  if not found then raise exception using message = 'GAME_NOT_FOUND'; end if;
  if v_game.phase in ('finished', 'cancelled') then
    raise exception using message = 'GAME_ALREADY_FINISHED';
  end if;

  -- If the teacher ends a party while a question is open, close the pending
  -- attempt as unanswered so the audit trail has no orphaned pending record.
  update private.shot_attempts
  set result = 'no_answer', resolved_at = now(), judged_by = p_actor_id
  where id = v_game.pending_attempt_id and result = 'pending';

  update public.games
  set phase = 'cancelled', is_paused = false, pending_attempt_id = null,
      cancel_reason = trim(p_reason), updated_at = now()
  where id = p_game_id;

  insert into private.game_events(game_id, actor_user_id, event_type, event_data)
  values (p_game_id, p_actor_id, 'game_cancelled', jsonb_build_object('reason', trim(p_reason)));

  v_result := jsonb_build_object('gameId', p_game_id, 'phase', 'cancelled', 'reason', trim(p_reason));
  perform private.complete_command(p_actor_id, p_idempotency_key, v_result);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Heartbeat для статуса подключения. Клиент вызывает раз в 20 секунд.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_touch_session(
  p_actor_id uuid,
  p_game_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member private.game_memberships%rowtype;
begin
  update private.game_memberships
  set last_seen_at = now()
  where game_id = p_game_id and user_id = p_actor_id
  returning * into v_member;
  if not found then raise exception using message = 'FORBIDDEN'; end if;
  return jsonb_build_object('gameId', p_game_id, 'role', v_member.role::text, 'teamId', v_member.team_id, 'lastSeenAt', v_member.last_seen_at);
end;
$$;

-- -----------------------------------------------------------------------------
-- Snapshot с фильтрацией по роли. Полный флот никогда не возвращается участнику.
-- -----------------------------------------------------------------------------
create or replace function public.rpc_get_game_state(
  p_actor_id uuid,
  p_game_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member private.game_memberships%rowtype;
  v_game public.games%rowtype;
  v_opponent_id uuid;
  v_result jsonb;
  v_pending jsonb;
begin
  select * into v_member
  from private.game_memberships
  where game_id = p_game_id and user_id = p_actor_id;
  if not found then raise exception using message = 'FORBIDDEN'; end if;

  select * into v_game from public.games where id = p_game_id;
  if not found then raise exception using message = 'GAME_NOT_FOUND'; end if;

  if v_member.role = 'teacher' then
    select jsonb_build_object(
      'attemptId', a.id,
      'attackingTeamId', a.attacking_team_id,
      'defendingTeamId', a.defending_team_id,
      'rowNo', a.row_no,
      'colNo', a.col_no,
      'questionId', q.question_id,
      'questionNumber', q.question_id,
      'prompt', q.prompt,
      'answerKey', q.answer_key,
      'explanation', q.explanation
    ) into v_pending
    from private.shot_attempts a
    join private.question_bank q on q.question_id = a.question_id
    where a.id = v_game.pending_attempt_id and a.result = 'pending';

    select jsonb_build_object(
      'role', 'teacher',
      'game', jsonb_build_object(
        'id', v_game.id, 'roomCode', v_game.room_code, 'phase', v_game.phase::text,
        'isPaused', v_game.is_paused, 'activeTeamId', v_game.active_team_id,
        'pendingAttemptId', v_game.pending_attempt_id,
        'winnerTeamId', v_game.winner_team_id, 'cancelReason', v_game.cancel_reason
      ),
      'teams', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', t.id, 'name', t.name, 'slot', t.slot, 'score', t.score,
          'destroyedShips', t.destroyed_ships, 'fleetReady', t.fleet_ready,
          'connected', exists(select 1 from private.game_memberships m where m.game_id = p_game_id and m.team_id = t.id and m.last_seen_at > now() - interval '45 seconds')
        ) order by t.slot)
        from public.game_teams t where t.game_id = p_game_id
      ), '[]'::jsonb),
      'pendingAttempt', v_pending,
      'attempts', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', a.id, 'attackingTeamId', a.attacking_team_id,
          'defendingTeamId', a.defending_team_id, 'rowNo', a.row_no, 'colNo', a.col_no,
          'result', a.result::text, 'questionId', a.question_id,
          'prompt', q.prompt, 'answerKey', q.answer_key,
          'createdAt', a.created_at, 'resolvedAt', a.resolved_at, 'judgedBy', a.judged_by
        ) order by a.created_at)
        from private.shot_attempts a
        left join private.question_bank q on q.question_id = a.question_id
        where a.game_id = p_game_id
      ), '[]'::jsonb)
    ) into v_result;
    return v_result;
  end if;

  v_opponent_id := (select id from public.game_teams where game_id = p_game_id and id <> v_member.team_id limit 1);
  if v_opponent_id is null then raise exception using message = 'INVALID_TEAMS'; end if;

  select jsonb_build_object(
    'attemptId', a.id,
    'rowNo', a.row_no,
    'colNo', a.col_no,
    'questionId', q.question_id,
    'questionNumber', q.question_id,
    'prompt', q.prompt
  ) into v_pending
  from private.shot_attempts a
  join private.question_bank q on q.question_id = a.question_id
  where a.id = v_game.pending_attempt_id
    and a.result = 'pending'
    and a.attacking_team_id = v_member.team_id;

  select jsonb_build_object(
    'role', 'team',
    'teamId', v_member.team_id,
    'game', jsonb_build_object(
      'id', v_game.id, 'roomCode', v_game.room_code, 'phase', v_game.phase::text,
      'isPaused', v_game.is_paused, 'activeTeamId', v_game.active_team_id,
      'winnerTeamId', v_game.winner_team_id
    ),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'name', t.name, 'slot', t.slot, 'score', t.score,
        'destroyedShips', t.destroyed_ships, 'fleetReady', t.fleet_ready,
        'connected', exists(select 1 from private.game_memberships m where m.game_id = p_game_id and m.team_id = t.id and m.last_seen_at > now() - interval '45 seconds')
      ) order by t.slot)
      from public.game_teams t where t.game_id = p_game_id
    ), '[]'::jsonb),
    'ownFleet', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', s.id, 'length', s.length, 'orientation', s.orientation::text,
        'startRow', s.start_row, 'startCol', s.start_col,
        'cells', (
          select jsonb_agg(jsonb_build_object('rowNo', c.row_no, 'colNo', c.col_no, 'hit', c.is_confirmed_hit) order by c.row_no, c.col_no)
          from private.fleet_cells c where c.ship_id = s.id
        )
      ) order by s.length desc, s.created_at)
      from private.fleet_ships s where s.game_id = p_game_id and s.team_id = v_member.team_id
    ), '[]'::jsonb),
    'incomingShots', coalesce((
      select jsonb_agg(jsonb_build_object('rowNo', a.row_no, 'colNo', a.col_no, 'result', a.result::text) order by a.created_at)
      from private.shot_attempts a
      where a.game_id = p_game_id and a.attacking_team_id = v_opponent_id
        and a.defending_team_id = v_member.team_id and a.result in ('miss', 'confirmed_hit')
    ), '[]'::jsonb),
    'ownShots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'attemptId', a.id, 'rowNo', a.row_no, 'colNo', a.col_no,
        'result', a.result::text, 'questionId', a.question_id
      ) order by a.created_at)
      from private.shot_attempts a
      where a.game_id = p_game_id and a.attacking_team_id = v_member.team_id
    ), '[]'::jsonb),
    'pendingQuestion', v_pending
  ) into v_result;
  return v_result;
end;
$$;

-- RPC-поверхность: только service_role. Функции SECURITY DEFINER работают с private.*.
revoke all on function private.begin_command(uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function private.complete_command(uuid, uuid, jsonb) from public, anon, authenticated;

revoke all on function public.rpc_create_game(uuid, text, text, text, text, text, text, uuid) from public, anon, authenticated;
revoke all on function public.rpc_join_game(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.rpc_place_fleet(uuid, uuid, jsonb, uuid) from public, anon, authenticated;
revoke all on function public.rpc_confirm_fleet(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.rpc_start_game(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.rpc_fire_shot(uuid, uuid, integer, integer, uuid) from public, anon, authenticated;
revoke all on function public.rpc_judge_answer(uuid, uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.rpc_set_game_paused(uuid, uuid, boolean, uuid) from public, anon, authenticated;
revoke all on function public.rpc_undo_last_judgment(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.rpc_finish_game(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.rpc_get_game_state(uuid, uuid) from public, anon, authenticated;
revoke all on function public.rpc_touch_session(uuid, uuid) from public, anon, authenticated;

grant execute on function public.rpc_create_game(uuid, text, text, text, text, text, text, uuid) to service_role;
grant execute on function public.rpc_join_game(uuid, text, uuid) to service_role;
grant execute on function public.rpc_place_fleet(uuid, uuid, jsonb, uuid) to service_role;
grant execute on function public.rpc_confirm_fleet(uuid, uuid, uuid) to service_role;
grant execute on function public.rpc_start_game(uuid, uuid, uuid) to service_role;
grant execute on function public.rpc_fire_shot(uuid, uuid, integer, integer, uuid) to service_role;
grant execute on function public.rpc_judge_answer(uuid, uuid, uuid, text, uuid) to service_role;
grant execute on function public.rpc_set_game_paused(uuid, uuid, boolean, uuid) to service_role;
grant execute on function public.rpc_undo_last_judgment(uuid, uuid, uuid, uuid) to service_role;
grant execute on function public.rpc_finish_game(uuid, uuid, text, uuid) to service_role;
grant execute on function public.rpc_get_game_state(uuid, uuid) to service_role;
grant execute on function public.rpc_touch_session(uuid, uuid) to service_role;

-- Не выдаём клиентам широкое чтение всех колонок games. Только безопасные поля.
revoke select on public.games from authenticated;
grant select (id, room_code, phase, is_paused, active_team_id, winner_team_id, created_at, started_at, finished_at, updated_at)
  on public.games to authenticated;


-- Начальная загрузка согласованного банка из 79 карточек.
insert into private.question_bank(question_id, prompt, answer_key, explanation, is_active)
values
  (1, 'Дайте определение параллелограмма.', 'Параллелограмм — это четырёхугольник, у которого противоположные стороны попарно параллельны.', null, true),
  (2, 'Какой четырёхугольник называется трапецией?', 'Трапеция — это четырёхугольник, у которого две стороны параллельны, а две другие стороны не параллельны. Параллельные стороны называются основаниями, непараллельные — боковыми сторонами.', null, true),
  (3, 'Перечислите виды трапеций.', 'Прямоугольная и равнобедренная трапеции. В зависимости от формы также рассматривают произвольную трапецию.', null, true),
  (4, 'Всегда ли квадрат является ромбом?', 'Да. Квадрат — частный случай ромба: у него все стороны равны, а все углы прямые.', null, true),
  (5, 'Является ли прямоугольник параллелограммом?', 'Да. Прямоугольник — частный случай параллелограмма, у которого все углы прямые.', null, true),
  (6, 'У каких из изучаемых четырёхугольников диагонали равны?', 'У прямоугольника, квадрата и равнобедренной трапеции.', null, true),
  (7, 'Что такое средняя линия трапеции?', 'Средняя линия трапеции — отрезок, соединяющий середины её боковых сторон. Она параллельна основаниям и равна их полусумме.', null, true),
  (8, 'У каких из изучаемых четырёхугольников диагонали перпендикулярны?', 'У ромба и квадрата. Квадрат является частным случаем ромба.', null, true),
  (9, 'Могут ли диагонали трапеции быть равны?', 'Да. Диагонали равны у равнобедренной трапеции.', null, true),
  (10, 'Что такое периметр четырёхугольника?', 'Периметр четырёхугольника — сумма длин всех его сторон.', null, true),
  (11, 'Сформулируйте свойство диагоналей прямоугольника.', 'Диагонали прямоугольника равны и точкой пересечения делятся пополам.', null, true),
  (12, 'Каковы свойства противоположных сторон параллелограмма?', 'Противоположные стороны параллелограмма попарно параллельны и равны.', null, true),
  (13, 'Чему равна сумма углов любого выпуклого четырёхугольника?', '360°.', null, true),
  (14, 'Один из углов параллелограмма равен 55°. Чему равны остальные его углы?', 'Противоположный угол равен 55°, а два соседних — по 125°. Все углы: 55°, 125°, 55°, 125° (в соответствующем порядке).', null, true),
  (15, 'Какое свойство имеет биссектриса угла параллелограмма?', 'Биссектриса угла параллелограмма отсекает от него равнобедренный треугольник.', null, true),
  (16, 'Диагонали ромба равны 6 см и 8 см. Чему равна его сторона?', '5 см. Половины диагоналей равны 3 см и 4 см; сторона ромба является гипотенузой прямоугольного треугольника: √(3² + 4²) = 5 см.', null, true),
  (17, 'Верно ли, что если в четырёхугольнике одна пара противоположных сторон параллельна, а другая пара равна, то этот четырёхугольник обязательно является параллелограммом?', 'Нет. Контрпример — равнобедренная трапеция: её боковые стороны равны, но не параллельны.', null, true),
  (18, 'Как связана диагональ квадрата с его стороной?', 'Диагональ квадрата d = a√2, где a — сторона квадрата.', null, true),
  (19, 'Чему равен угол между высотами, проведёнными из вершины тупого угла ромба?', 'Он равен острому углу ромба.', null, true),
  (20, 'Сформулируйте три признака параллелограмма.', 'Четырёхугольник является параллелограммом, если: 1) одна пара его противоположных сторон равна и параллельна; 2) противоположные стороны попарно равны; 3) диагонали точкой пересечения делятся пополам.', null, true),
  (21, 'Сформулируйте признак прямоугольника через диагонали.', 'Если диагонали параллелограмма равны, то этот параллелограмм является прямоугольником.', null, true),
  (22, 'Можно ли вписать окружность в любой параллелограмм?', 'Нет. В параллелограмм можно вписать окружность тогда и только тогда, когда он является ромбом (включая квадрат).', null, true),
  (23, 'Верно ли, что если в четырёхугольнике обе пары противоположных углов попарно равны, то он является параллелограммом?', 'Да. Это один из признаков параллелограмма.', null, true),
  (24, 'Основания трапеции равны 5 см и 11 см. Чему равна её средняя линия?', '8 см: (5 + 11) / 2 = 8 см.', null, true),
  (25, 'Верно ли, что любой параллелограмм является выпуклым четырёхугольником?', 'Да. По школьному определению параллелограмм — выпуклый четырёхугольник.', null, true),
  (26, 'Как называется отрезок, соединяющий середины боковых сторон трапеции?', 'Средняя линия трапеции.', null, true),
  (27, 'Верно ли, что если в трапеции диагонали равны, то она равнобедренная?', 'Да. Если диагонали трапеции равны, то трапеция равнобедренная.', null, true),
  (28, 'Угол между высотами ромба, проведёнными из одной вершины, равен 30°. Чему равен тупой угол ромба?', '150°. Угол между высотами равен острому углу ромба, поэтому тупой угол равен 180° − 30° = 150°.', null, true),
  (29, 'Может ли существовать трапеция, у которой две противоположные стороны равны, но она не является параллелограммом?', 'Да. Например, равнобедренная трапеция: её боковые стороны равны, но не параллельны.', null, true),
  (30, 'У какого из изучаемых четырёхугольников диагонали перпендикулярны, но не обязательно равны?', 'У ромба, который не является квадратом.', null, true),
  (31, 'Сколько осей симметрии имеет прямоугольник, не являющийся квадратом?', 'Две оси симметрии: прямые, проходящие через середины противоположных сторон и параллельные сторонам прямоугольника.', null, true),
  (32, 'Верно ли, что если в четырёхугольнике все стороны равны, то он является ромбом?', 'Да. Четырёхугольник с равными сторонами является ромбом; квадрат — частный случай ромба.', null, true),
  (33, 'Середины сторон какого четырёхугольника всегда являются вершинами прямоугольника?', 'Ромба (в том числе квадрата).', null, true),
  (34, 'Как называется четырёхугольник, у которого две стороны параллельны, а две другие не параллельны?', 'Трапеция. Параллельные стороны — основания, непараллельные — боковые стороны.', null, true),
  (35, 'Верно ли, что если у четырёхугольника три угла прямые, то он является прямоугольником?', 'Да. Сумма углов четырёхугольника равна 360°, поэтому четвёртый угол тоже прямой.', null, true),
  (36, 'Диагонали какого четырёхугольника делят его на четыре равных между собой прямоугольных треугольника?', 'Ромба (в том числе квадрата): его диагонали перпендикулярны и делятся точкой пересечения пополам.', null, true),
  (37, 'Если в параллелограмме один из углов прямой, то что это за фигура?', 'Прямоугольник.', null, true),
  (38, 'Точка пересечения диагоналей какой фигуры является одновременно центром вписанной и описанной окружностей?', 'Квадрата.', null, true),
  (39, 'Могут ли диагонали параллелограмма быть разными по длине?', 'Да. У параллелограмма общего вида диагонали, как правило, не равны; равны они у прямоугольника (в том числе квадрата).', null, true),
  (40, 'Является ли квадрат частным случаем ромба?', 'Да. Квадрат — ромб, у которого все углы прямые.', null, true),
  (41, 'Могут ли обе боковые стороны трапеции быть перпендикулярны её основаниям?', 'Нет. Если обе боковые стороны перпендикулярны основаниям, то они параллельны друг другу, и четырёхугольник становится параллелограммом (прямоугольником), а не трапецией по принятому определению.', null, true),
  (42, 'Верно ли, что у любого прямоугольника диагонали являются биссектрисами его углов?', 'Нет. Это верно для квадрата, но не для произвольного прямоугольника.', null, true),
  (43, 'Как называется четырёхугольник, у которого все углы прямые, но не все стороны равны?', 'Прямоугольник, не являющийся квадратом.', null, true),
  (44, 'Если один из углов параллелограмма острый, то какой из оставшихся углов обязательно будет тупым?', 'Оба соседних с ним угла будут тупыми; каждый из них в сумме с острым углом равен 180°.', null, true),
  (45, 'Сколько пар параллельных сторон имеет трапеция?', 'Одну пару — её основания. Две другие стороны не параллельны.', null, true),
  (46, 'Верно ли, что если диагонали четырёхугольника равны, то этот четырёхугольник — прямоугольник?', 'Нет. Контрпример — равнобедренная трапеция: её диагонали равны, но она не является прямоугольником.', null, true),
  (47, 'Какой четырёхугольник имеет центр симметрии, но не всегда имеет оси симметрии?', 'Параллелограмм общего вида.', null, true),
  (48, 'Всегда ли диагональ делит параллелограмм на два равных треугольника?', 'Да. Каждая диагональ параллелограмма делит его на два равных треугольника.', null, true),
  (49, 'Может ли ромб, не являющийся квадратом, быть вписан в окружность?', 'Нет. Ромб можно вписать в окружность только в том случае, если он является квадратом.', null, true),
  (50, 'Верно ли, что если в выпуклом четырёхугольнике суммы длин противоположных сторон равны, то в него можно вписать окружность?', 'Да. Для выпуклого четырёхугольника равенство сумм длин противоположных сторон является признаком существования вписанной окружности.', null, true),
  (51, 'Чему равен угол между биссектрисами двух соседних углов прямоугольника?', '90°. Соседние углы прямоугольника равны 90°, а их биссектрисы образуют прямой угол.', null, true),
  (52, 'Если в параллелограмме диагонали делят его углы пополам, то что это за фигура?', 'Ромб (в том числе квадрат).', null, true),
  (53, 'Может ли высота трапеции быть больше её боковой стороны?', 'Нет. Высота равна расстоянию между параллельными основаниями, а каждая боковая сторона соединяет эти основания и не может быть короче этого расстояния.', null, true),
  (54, 'Верно ли, что если в четырёхугольнике три стороны равны, то он обязательно является ромбом или трапецией?', 'Нет. Равенство трёх сторон само по себе не гарантирует, что четырёхугольник является ромбом или трапецией.', null, true),
  (55, 'Диагонали какого четырёхугольника делят его на четыре равных между собой треугольника?', 'Ромба (в том числе квадрата): диагонали перпендикулярны и делятся пополам.', null, true),
  (56, 'Если соединить середины сторон прямоугольника, какая фигура получится?', 'Ромб. Если исходный прямоугольник является квадратом, получится квадрат — частный случай ромба.', null, true),
  (57, 'Верно ли, что середины сторон любого ромба являются вершинами прямоугольника?', 'Да. Четырёхугольник, образованный серединами сторон ромба, является прямоугольником.', null, true),
  (58, 'Если у параллелограмма все высоты равны, то что это за фигура?', 'Ромб (в том числе квадрат).', null, true),
  (59, 'Может ли существовать трапеция, у которой одна пара противоположных сторон одновременно параллельна и равна?', 'Нет. Если одна пара противоположных сторон четырёхугольника одновременно равна и параллельна, то четырёхугольник является параллелограммом, а не трапецией по принятому определению.', null, true),
  (60, 'В параллелограмме один угол равен 73°. Найдите противоположный ему угол.', '73°. Противоположные углы параллелограмма равны.', null, true),
  (61, 'В прямоугольной трапеции один из непрямых углов равен 40°. Найдите больший угол этой трапеции.', '140°. Соседние углы при боковой стороне трапеции в сумме равны 180°: 180° − 40° = 140°.', null, true),
  (62, 'Один из углов ромба равен 120°. Чему равен другой угол, прилежащий к той же стороне?', '60°. Соседние углы ромба в сумме равны 180°: 180° − 120° = 60°.', null, true),
  (63, 'В прямоугольнике один из углов, образованных диагоналями, равен 110°. Найдите углы между диагоналями и сторонами прямоугольника.', '35° и 55°. Острый угол между диагоналями равен 70°; диагонали прямоугольника симметричны относительно его сторон, поэтому искомые углы равны половинам 70° и 110° соответственно.', null, true),
  (64, 'Сумма двух противоположных углов параллелограмма равна 150°. Найдите один из двух других его углов.', '105°. Противоположные углы равны, поэтому каждый из данных углов равен 75°. Соседний угол равен 180° − 75° = 105°.', null, true),
  (65, 'Периметр квадрата равен 36 см. Найдите его сторону.', '9 см: 36 / 4 = 9 см.', null, true),
  (66, 'Периметр параллелограмма равен 50 см. Одна его сторона равна 12 см. Найдите соседнюю сторону.', '13 см: 2(a + b) = 50, значит a + b = 25; 25 − 12 = 13 см.', null, true),
  (67, 'Боковая сторона равнобедренной трапеции равна 7 см. Чему равна вторая боковая сторона?', '7 см. Боковые стороны равнобедренной трапеции равны.', null, true),
  (68, 'Меньшее основание трапеции равно 8 см, а средняя линия — 11 см. Найдите большее основание.', '14 см: (8 + b) / 2 = 11, поэтому b = 14 см.', null, true),
  (69, 'Сторона ромба равна 15 см. Чему равен его периметр?', '60 см: 4 · 15 = 60 см.', null, true),
  (70, 'Смежные стороны прямоугольника равны 4 см и 7 см. Чему равен его периметр?', '22 см: 2 · (4 + 7) = 22 см.', null, true),
  (71, 'Найдите периметр параллелограмма, если его стороны равны 5 дм и 40 см.', '18 дм (или 180 см): 5 дм = 50 см; P = 2 · (50 + 40) = 180 см = 18 дм.', null, true),
  (72, 'Диагональ квадрата равна 10 см. Чему равна другая его диагональ?', '10 см. Диагонали квадрата равны.', null, true),
  (73, 'Диагонали прямоугольника точкой пересечения делятся пополам. Одна из половинок диагонали равна 6 см. Чему равна вся диагональ?', '12 см: диагонали прямоугольника точкой пересечения делятся пополам, поэтому 2 · 6 = 12 см.', null, true),
  (74, 'Диагонали ромба равны 12 см и 16 см. Чему равна каждая из его сторон?', '10 см. Половины диагоналей равны 6 см и 8 см; сторона ромба равна √(6² + 8²) = 10 см.', null, true),
  (75, 'Основания трапеции равны 5 м и 7 м. Чему равна её средняя линия?', '6 м: (5 + 7) / 2 = 6 м.', null, true),
  (76, 'Два угла трапеции равны 30° и 150°. Могут ли они быть углами при одном основании?', 'Да, могут. Углы при одном основании трапеции не обязаны быть дополнительными. Обязательное равенство суммы 180° относится к двум углам, прилежащим к одной боковой стороне.', null, true),
  (77, 'Острый угол параллелограмма равен 35°. Чему равна сумма его тупых углов?', '290°. Каждый тупой угол равен 180° − 35° = 145°; сумма двух тупых углов равна 290°.', null, true),
  (78, 'В выпуклом четырёхугольнике три угла равны 80°, 100° и 120°. Найдите четвёртый угол.', '60°: 360° − 80° − 100° − 120° = 60°.', null, true),
  (79, 'Сумма трёх углов выпуклого четырёхугольника равна 300°. Чему равен четвёртый угол?', '60°: 360° − 300° = 60°.', null, true)
on conflict (question_id) do update
set prompt = excluded.prompt, answer_key = excluded.answer_key, explanation = excluded.explanation, is_active = excluded.is_active;

commit;
