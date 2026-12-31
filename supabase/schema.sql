-- 裏切りの多数決 ONLINE : Supabase の SQL Editor に全文を貼って Run（何度実行してもOK）
create table if not exists public.rooms (
  code text primary key,
  host_id uuid,
  phase text not null default 'lobby',
  round int not null default 0,
  deadline timestamptz,
  last_result jsonb,
  created_at timestamptz not null default now()
);
alter table public.rooms add column if not exists total_rounds int not null default 10;
alter table public.rooms add column if not exists powers boolean not null default true;
-- 権利ごとのオン・オフ（powers はどれか1つでもオンなら true）
alter table public.rooms add column if not exists allow_promise boolean not null default true;
alter table public.rooms add column if not exists allow_accuse boolean not null default true;
alter table public.rooms add column if not exists allow_ride boolean not null default true;
-- 全員が選択を確定してから締め切るまでのカウント中なら true
alter table public.rooms add column if not exists closing boolean not null default false;
create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  token uuid not null unique default gen_random_uuid(),
  room_code text not null references public.rooms(code) on delete cascade,
  name text not null,
  coins int not null default 300,
  declared text,
  vote text,
  bonus int,
  final int,
  rank int,
  last_seen timestamptz not null default now(),
  joined_at timestamptz not null default clock_timestamp(),
  unique (room_code, name)
);
alter table public.players alter column coins set default 300;
-- 約束（1人1ゲーム1回。成立したら全員に公開）
create table if not exists public.promises (
  id bigint generated always as identity primary key,
  room_code text not null references public.rooms(code) on delete cascade,
  round int not null,
  from_id uuid not null references public.players(id) on delete cascade,
  to_id uuid not null references public.players(id) on delete cascade,
  choice text not null,
  accepted boolean not null default false
);
-- 告発(accuse)と便乗(ride)（それぞれ1人1ゲーム1回。開票まで秘密）
create table if not exists public.items (
  room_code text not null references public.rooms(code) on delete cascade,
  round int not null,
  player_id uuid not null references public.players(id) on delete cascade,
  target_id uuid not null references public.players(id) on delete cascade,
  kind text not null,
  primary key (player_id, kind)
);
-- ゲームマスター（部屋を作った人）は、待合室でプレイするか観戦するかを選べる
alter table public.players add column if not exists is_gm boolean not null default false;
alter table public.players add column if not exists gm_plays boolean not null default false;
alter table public.players add column if not exists playing boolean generated always as (not is_gm or gm_plays) stored;
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  room_code text not null references public.rooms(code) on delete cascade,
  name text not null,
  body text not null,
  created_at timestamptz not null default now()
);

-- テーブルは直接さわらせない（投票を秘密にするため）。操作は下の関数だけ。
alter table public.rooms enable row level security;
alter table public.players enable row level security;
alter table public.messages enable row level security;
alter table public.promises enable row level security;
alter table public.items enable row level security;
revoke all on public.rooms, public.players, public.messages, public.promises, public.items from anon, authenticated;

-- 部屋をロックして、その人を返す（内部用）
create or replace function public._me(p_code text, p_token uuid) returns public.players
language plpgsql security definer set search_path = public as $$
declare p players;
begin
  perform 1 from rooms where code = p_code for update;
  select * into p from players where room_code = p_code and token = p_token;
  if p.id is null then raise exception '部屋が見つからないか、参加していません'; end if;
  update players set last_seen = now() where id = p.id;
  return p;
end $$;

-- 時間切れ・全員投票でフェーズを進める（内部用）
create or replace function public._advance(p_code text) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms; a int; b int; c int; t int; m int; res jsonb;
begin
  select * into r from rooms where code = p_code;
  m := case when r.total_rounds > 1 and r.round >= r.total_rounds then 2 else 1 end; -- 最終ラウンドは2倍
  -- 宣言フェーズは時間が過ぎても、全員が宣言するまで待つ
  if r.phase = 'talk' and now() >= r.deadline and not exists (
      select 1 from players where room_code = p_code and declared is null and playing) then
    delete from promises where room_code = p_code and not accepted;
    update rooms set phase = 'vote', closing = false, deadline = now() + make_interval(secs => case when r.powers then 62 else 32 end) where code = p_code; -- 権利ありは60秒
  -- 全員の選択が確定したら、10秒数えてから締め切る（カウント中に選択が変わったら choose で数え直す）
  elsif r.phase = 'vote' and not r.closing and not exists (
      select 1 from players where room_code = p_code and vote is null and playing
        and last_seen > now() - interval '15 seconds') then
    update rooms set closing = true, deadline = now() + interval '10 seconds' where code = p_code;
  elsif r.phase = 'vote' and now() >= r.deadline then
    -- 時間内に選ばなかった人は、宣言した答えを自動で選ぶ
    update players set vote = coalesce(declared, 'A') where room_code = p_code and vote is null and playing;
    select count(*) filter (where vote = 'A'), count(*) filter (where vote = 'B'),
           count(*) filter (where vote = 'C'), count(*) filter (where vote <> declared)
      into a, b, c, t from players where room_code = p_code;
    with v as (
      -- vp は投票そのものの点数（便乗で写し取る分）
      select id, name, declared, vote, coins, m *
        case
          -- A=協力 B=裏切り: 全員協力 +10 / 裏切りが半数以下なら裏切り +15・協力 -10 / 半数超は裏切り -25・協力 -10
          -- C=予言: 裏切りが1人でも出れば +5 / 出なければ -10。半数の判定は協力と裏切りの人数だけで行う
             when vote = 'C' then (case when b > 0 then 5 else -10 end)
             when b = 0 then 10
          -- 予言の人数が裏切りの人数以上なら「見破り」: 裏切りは +15 ではなく -10
             when b * 2 <= a + b then (case when c < b then (case when vote = 'B' then 15 else -10 end)
                                          when vote = 'B' then -10 else 0 end) -- 見破り: 協力は±0
             else (case when vote = 'B' then -25 else -10 end) end as vp
      from players where room_code = p_code and playing
    ), base as (
      select id, name, declared, vote, coins, vp as base_pts,
        m * case when vote = declared then 5 else 0 end as bonus_pts, -- 宣言と違っても増減なし
        vp + m * case when vote = declared then 5 else 0 end as delta
      from v
    ), used as (
      -- 告発・便乗
      select i.kind, me.id as me_id, me.name as me_name, tg.id as tg_id, tg.name as tg_name,
        tg.vote <> tg.declared as hit, tg.vp as tg_vp
      from items i join v me on me.id = i.player_id join v tg on tg.id = i.target_id
      where i.room_code = p_code and i.round = r.round and me.vote is not null and tg.vote is not null
        and (i.kind = 'ride' or tg.declared is not null)
    ), fx as (
      select me_id as id, m * (case when hit then 20 else -20 end) as pts,
        jsonb_build_object('type', 'accuse', 'who', tg_name, 'hit', hit) as note from used where kind = 'accuse'
      union all
      select tg_id, m * (case when hit then -20 else 20 end),
        jsonb_build_object('type', 'accused', 'who', me_name, 'hit', hit) from used where kind = 'accuse'
      union all
      select me_id, tg_vp, jsonb_build_object('type', 'ride', 'who', tg_name) from used where kind = 'ride'
    ), extra as (
      select id, sum(pts)::int as pts, jsonb_agg(note || jsonb_build_object('pts', pts)) as notes from fx group by id
    ), pr as (
      -- 約束した2人を1行ずつにする
      select me.id, other.name as partner, x.choice, me.vote = x.choice as kept,
        (case when me.vote = x.choice and other.vote = x.choice then 15
              when me.vote = x.choice then 0
              when other.vote = x.choice then 25
              else -30 end) * (case when r.total_rounds > 1 and r.round >= r.total_rounds then 2 else 1 end) as pts
      from promises x
      join players me on me.id in (x.from_id, x.to_id)
      join players other on other.id in (x.from_id, x.to_id) and other.id <> me.id
      where x.room_code = p_code and x.round = r.round and x.accepted
        and me.vote is not null and other.vote is not null
    ), d as (
      select base.id, name, declared, vote, coins, base_pts, bonus_pts, delta + coalesce(pr.pts, 0) + coalesce(extra.pts, 0) as delta, extra.notes as items,
        case when pr.id is not null then jsonb_build_object('partner', pr.partner, 'choice', pr.choice, 'kept', pr.kept, 'pts', pr.pts) end as promise
      from base left join pr on pr.id = base.id left join extra on extra.id = base.id
    ), u as (
      update players pl set coins = greatest(0, least(5000, d.coins + d.delta))
      from d where pl.id = d.id
    )
    select jsonb_build_object('a', a, 'b', b, 'c', c, 'betrayers', t, 'rows', jsonb_agg(
      jsonb_build_object('name', name, 'declared', declared, 'vote', vote, 'delta', delta, 'base', base_pts, 'bonus', bonus_pts, 'before', coins, 'promise', promise, 'items', items) order by random()),
      'duration', ceil(10 + 2 * count(*))::int)
      into res from d;
    update players set ready = false where room_code = p_code;
    -- 無効になった権利は返す
    delete from items i using players me, players tg
      where i.room_code = p_code and i.round = r.round and me.id = i.player_id and tg.id = i.target_id
        and (me.vote is null or tg.vote is null or (i.kind = 'accuse' and tg.declared is null));
    update rooms set phase = 'result', deadline = now() + make_interval(secs => (res->>'duration')::int), last_result = res where code = p_code;
  -- 開票のあとは、プレイヤー全員が「次に進む」を押すまで待つ
  elsif r.phase = 'result' and not exists (
      select 1 from players where room_code = p_code and not ready and playing) then
    if r.round < r.total_rounds then
      update players set declared = null, vote = null where room_code = p_code;
      update rooms set phase = 'talk', round = round + 1, deadline = now() + interval '62 seconds' where code = p_code;
    else
      with x as (select id, rank() over (order by coins desc) as rk from players where room_code = p_code and playing)
      update players pl set rank = x.rk,
        bonus = case x.rk when 1 then 300 when 2 then 200 when 3 then 100 else 0 end,
        final = least(5000, pl.coins + case x.rk when 1 then 300 when 2 then 200 when 3 then 100 else 0 end)
      from x where pl.id = x.id;
      update rooms set phase = 'finished', deadline = null where code = p_code;
    end if;
  end if;
end $$;

create or replace function public.join_room(p_code text, p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r rooms; p players; n text := btrim(p_name);
begin
  if n is null or char_length(n) not between 1 and 12 then raise exception '名前は1〜12文字で入力してください'; end if;
  select * into r from rooms where code = upper(btrim(p_code)) for update;
  if r.code is null then raise exception '部屋が見つかりません'; end if;
  if r.phase <> 'lobby' then raise exception 'ゲームが始まっているため参加できません'; end if;
  if (select count(*) from players where room_code = r.code and playing) >= 20 then raise exception '満員です（最大20人）'; end if;
  if exists (select 1 from players where room_code = r.code and name = n) then raise exception 'その名前は使われています'; end if;
  insert into players (room_code, name) values (r.code, n) returning * into p;
  update rooms set host_id = p.id where code = r.code and host_id is null;
  return jsonb_build_object('code', r.code, 'token', p.token);
end $$;

-- 部屋コードは自分で決められる（空なら自動）
drop function if exists public.create_room(text);
create or replace function public.create_room(p_name text, p_code text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c text := nullif(upper(btrim(normalize(p_code, NFKC))), ''); res jsonb; chars text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
begin
  delete from rooms where created_at < now() - interval '1 day';
  if c is not null then
    if c !~ '^[A-Z0-9ぁ-ゖァ-ヺー々一-鿿]{2,10}$' then raise exception '部屋コードは2〜10文字（ひらがな・カタカナ・漢字・英数字）にしてください'; end if;
    -- 10分以上誰もいない部屋のコードは使い直せる
    delete from rooms where code = c and not exists (
      select 1 from players where room_code = c and last_seen > now() - interval '10 minutes');
    begin
      insert into rooms (code) values (c);
    exception when unique_violation then raise exception 'その部屋コードは使われています';
    end;
  else
    loop
      select string_agg(substr(chars, 1 + floor(random() * length(chars))::int, 1), '') into c from generate_series(1, 5);
      begin
        insert into rooms (code) values (c);
        exit;
      exception when unique_violation then null;
      end;
    end loop;
  end if;
  res := join_room(c, p_name);
  update players set is_gm = true where token = (res->>'token')::uuid;
  return res;
end $$;

drop function if exists public.start_game(text, uuid);
drop function if exists public.start_game(text, uuid, int);
drop function if exists public.start_game(text, uuid, int, boolean);
drop function if exists public.start_game(text, uuid, int, boolean, int);
alter table public.players add column if not exists ready boolean not null default false;
alter table public.rooms add column if not exists start_coins int not null default 300;
create or replace function public.start_game(p_code text, p_token uuid, p_rounds int, p_powers boolean default true, p_coins int default 300,
  p_promise boolean default null, p_accuse boolean default null, p_ride boolean default null) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
  -- 権利ごとの指定がなければ p_powers に合わせる
  v_promise boolean := coalesce(p_promise, p_powers, true);
  v_accuse boolean := coalesce(p_accuse, p_powers, true);
  v_ride boolean := coalesce(p_ride, p_powers, true);
begin
  if not exists (select 1 from rooms where code = p_code and host_id = p.id and phase = 'lobby') then raise exception 'ホストだけが開始できます'; end if;
  if (select count(*) from players where room_code = p_code and playing) < 2 then raise exception '2人以上必要です'; end if;
  if p_rounds is null or p_rounds not between 1 and 10 then raise exception 'ラウンド数は1〜10です'; end if;
  if p_coins is null or p_coins not between 0 and 5000 then raise exception '最初のコインは0〜5000で入力してください'; end if;
  update players set coins = p_coins where room_code = p_code;
  update rooms set start_coins = p_coins, phase = 'talk', round = 1, total_rounds = p_rounds, powers = v_promise or v_accuse or v_ride,
    allow_promise = v_promise, allow_accuse = v_accuse, allow_ride = v_ride, deadline = now() + interval '62 seconds' where code = p_code;
end $$;

-- GMの「プレイする／観戦する」の切り替え（選択が見えてしまうので、待合室だけ）
create or replace function public.set_gm_play(p_code text, p_token uuid, p_play boolean) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  if not p.is_gm then raise exception 'ゲームマスターだけが切り替えられます'; end if;
  if (select phase from rooms where code = p_code) <> 'lobby' then raise exception '切り替えはゲーム開始前だけです'; end if;
  if coalesce(p_play, false) and (select count(*) from players where room_code = p_code and not is_gm) >= 20 then raise exception '満員です（最大20人）'; end if;
  update players set gm_plays = coalesce(p_play, false) where id = p.id;
end $$;

create or replace function public.ready_next(p_code text, p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  if (select phase from rooms where code = p_code) <> 'result' then return; end if;
  update players set ready = true where id = p.id;
  perform _advance(p_code);
end $$;

create or replace function public.skip_talk(p_code text, p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  update rooms set deadline = now() where code = p_code and host_id = p.id and phase = 'talk';
  perform _advance(p_code);
end $$;

create or replace function public.choose(p_code text, p_token uuid, p_choice text) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); ph text;
begin
  if p_choice is null or p_choice not in ('A', 'B', 'C') then raise exception '協力・裏切り・予言から選んでください'; end if;
  if not p.playing then raise exception '観戦中は投票できません'; end if;
  perform _advance(p_code);
  select phase into ph from rooms where code = p_code;
  if ph = 'talk' then
    update players set declared = p_choice where id = p.id and declared is null;
    if not found then raise exception '宣言はもう確定しています'; end if;
    perform _advance(p_code);
  elsif ph = 'vote' then
    update players set vote = p_choice where id = p.id and vote is distinct from p_choice;
    -- カウント中に選択が変わったら、10秒を数え直す
    if found then update rooms set deadline = now() + interval '10 seconds' where code = p_code and closing; end if;
    perform _advance(p_code);
  end if;
end $$;

create or replace function public.propose_promise(p_code text, p_token uuid, p_to text, p_choice text) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); r rooms; other players;
begin
  perform _advance(p_code);
  select * into r from rooms where code = p_code;
  if not (r.powers and r.allow_promise) then raise exception 'このゲームは約束なしです'; end if;
  if r.phase <> 'talk' then raise exception '約束は宣言フェーズだけ申し込めます'; end if;
  if p_choice is null or p_choice not in ('A', 'B', 'C') then raise exception '約束の内容を選んでください'; end if;
  select * into other from players where room_code = p_code and name = p_to;
  if not p.playing or other.id is null or other.id = p.id or not other.playing then raise exception '相手を選んでください'; end if;
  if exists (select 1 from promises where room_code = p_code and accepted and from_id = p.id) then raise exception '約束に誘えるのは1ゲームに1回です'; end if;
  if exists (select 1 from promises where room_code = p_code and accepted and round = r.round and p.id in (from_id, to_id)) then raise exception 'このラウンドはもう約束しています'; end if;
  if exists (select 1 from promises where room_code = p_code and accepted and round = r.round and other.id in (from_id, to_id)) then raise exception 'その人はこのラウンドはもう約束しています'; end if;
  delete from promises where room_code = p_code and from_id = p.id and not accepted;
  insert into promises (room_code, round, from_id, to_id, choice) values (p_code, r.round, p.id, other.id, p_choice);
end $$;

create or replace function public.answer_promise(p_code text, p_token uuid, p_id bigint, p_accept boolean) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); x promises;
begin
  perform 1 from rooms where code = p_code for update; -- 同時に承諾されても二重にならないようにする
  perform _advance(p_code);
  select * into x from promises where id = p_id and room_code = p_code and to_id = p.id and not accepted;
  if x.id is null or (select phase from rooms where code = p_code) <> 'talk' then raise exception 'この申し込みはもう無効です'; end if;
  if not coalesce(p_accept, false) then delete from promises where id = x.id; return; end if;
  if exists (select 1 from promises where room_code = p_code and accepted
      and (from_id = x.from_id or (round = x.round and (p.id in (from_id, to_id) or x.from_id in (from_id, to_id)))))
    then raise exception 'この申し込みはもう無効です'; end if;
  update promises set accepted = true where id = x.id;
  delete from promises where room_code = p_code and not accepted
    and (from_id in (p.id, x.from_id) or to_id in (p.id, x.from_id));
  -- 約束が成立したら、2人の宣言は約束の内容で確定する
  update players set declared = x.choice where id in (p.id, x.from_id);
  perform _advance(p_code);
end $$;

create or replace function public.use_item(p_code text, p_token uuid, p_kind text, p_to text) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); r rooms; other players;
begin
  perform _advance(p_code);
  select * into r from rooms where code = p_code;
  if not r.powers then raise exception 'このゲームは権利なしです'; end if;
  if (p_kind = 'accuse' and not r.allow_accuse) or (p_kind = 'ride' and not r.allow_ride) then
    raise exception 'このゲームではその権利は使えません'; end if;
  if r.phase <> 'vote' then raise exception '選択フェーズだけ使えます'; end if;
  if p_kind is null or p_kind not in ('accuse', 'ride') then raise exception '不明な権利です'; end if;
  if exists (select 1 from items where player_id = p.id and kind = p_kind and round <> r.round) then raise exception 'この権利はもう使いました'; end if;
  delete from items where player_id = p.id and kind = p_kind;
  if p_to is null then return; end if; -- 取り消し
  if exists (select 1 from items where player_id = p.id and round = r.round)
     or exists (select 1 from promises where room_code = p_code and accepted and round = r.round and from_id = p.id)
    then raise exception '権利は1ラウンドに1つまでです'; end if;
  select * into other from players where room_code = p_code and name = p_to;
  if not p.playing or other.id is null or other.id = p.id or not other.playing then raise exception '相手を選んでください'; end if;
  if p_kind = 'accuse' and other.declared is null then raise exception '宣言していない人は告発できません'; end if;
  insert into items (room_code, round, player_id, target_id, kind) values (p_code, r.round, p.id, other.id, p_kind);
end $$;

create or replace function public.send_message(p_code text, p_token uuid, p_body text) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); m text := btrim(p_body);
begin
  if m is null or char_length(m) not between 1 and 100 then raise exception 'メッセージは1〜100文字です'; end if;
  insert into messages (room_code, name, body) values (p_code, p.name, m);
end $$;

create or replace function public.play_again(p_code text, p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  if not exists (select 1 from rooms where code = p_code and host_id = p.id and phase = 'finished') then return; end if;
  delete from promises where room_code = p_code;
  delete from items where room_code = p_code;
  update players set coins = (select start_coins from rooms where code = p_code), declared = null, vote = null, bonus = null, final = null, rank = null where room_code = p_code;
  update rooms set phase = 'lobby', round = 0, last_result = null where code = p_code;
end $$;

create or replace function public.leave_room(p_code text, p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  delete from players where id = p.id and exists (select 1 from rooms where code = p_code and phase = 'lobby');
end $$;

create or replace function public.kick_player(p_code text, p_token uuid, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token);
begin
  if not p.is_gm then raise exception 'ゲームマスターだけが退出させられます'; end if;
  delete from players where room_code = p_code and name = p_name and not is_gm;
  perform _advance(p_code);
end $$;

create or replace function public.get_state(p_code text, p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare p players := _me(p_code, p_token); r rooms;
begin
  -- ホストが30秒以上いなければ交代
  update rooms set host_id = p.id where code = p_code and (p.is_gm or not exists (
    select 1 from players where id = rooms.host_id and last_seen > now() - interval '30 seconds'));
  perform _advance(p_code);
  select * into r from rooms where code = p_code;
  select * into p from players where id = p.id;
  return jsonb_build_object(
    'phase', r.phase, 'round', r.round, 'total', r.total_rounds, 'powers', r.powers, 'closing', r.phase = 'vote' and r.closing,
    'rights', jsonb_build_object('promise', r.powers and r.allow_promise, 'accuse', r.powers and r.allow_accuse, 'ride', r.powers and r.allow_ride),
    'seconds_left', greatest(0, extract(epoch from r.deadline - now())),
    'me', jsonb_build_object('name', p.name, 'declared', p.declared, 'vote', p.vote, 'is_host', r.host_id = p.id, 'is_gm', p.is_gm, 'playing', p.playing),
    -- 観戦中のGMにだけ、いまの選択と権利の使用を見せる
    'watch', case when p.is_gm and not p.playing and r.phase in ('talk', 'vote') then (
      select coalesce(jsonb_agg(jsonb_build_object('name', pl.name, 'declared', pl.declared, 'vote', pl.vote,
        'accuse', (select tg.name from items i join players tg on tg.id = i.target_id
          where i.player_id = pl.id and i.round = r.round and i.kind = 'accuse'),
        'ride', (select tg.name from items i join players tg on tg.id = i.target_id
          where i.player_id = pl.id and i.round = r.round and i.kind = 'ride')) order by pl.joined_at), '[]'::jsonb)
      from players pl where pl.room_code = p_code and pl.playing) end,
    'gm', (select name from players where room_code = p_code and is_gm),
    'players', (select coalesce(jsonb_agg(jsonb_build_object(
        'name', name, 'coins', coins, 'voted', vote is not null, 'ready', ready, 'decided', declared is not null,
        'declared', case when r.phase <> 'talk' or id = p.id or (p.is_gm and not p.playing)
          or not exists (select 1 from players q where q.room_code = p_code and q.playing and q.declared is null) then declared end,
        'online', last_seen > now() - interval '15 seconds', 'is_host', id = r.host_id,
        'bonus', bonus, 'final', final, 'rank', rank) order by rank, joined_at), '[]'::jsonb)
      from players where room_code = p_code and playing),
    'promise', jsonb_build_object(
      'used', exists (select 1 from promises where room_code = p_code and accepted and from_id = p.id),
      'list', coalesce((select jsonb_agg(jsonb_build_object('from', f.name, 'to', t.name, 'choice', x.choice) order by x.id)
        from promises x join players f on f.id = x.from_id join players t on t.id = x.to_id
        where x.room_code = p_code and x.accepted and x.round = r.round), '[]'::jsonb),
      'incoming', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'from', f.name, 'choice', x.choice) order by x.id)
        from promises x join players f on f.id = x.from_id
        where x.room_code = p_code and x.to_id = p.id and not x.accepted), '[]'::jsonb),
      'outgoing', (select jsonb_build_object('to', t.name, 'choice', x.choice) from promises x join players t on t.id = x.to_id
        where x.room_code = p_code and x.from_id = p.id and not x.accepted),
      'taken', coalesce((select jsonb_agg(pl.name) from players pl where pl.room_code = p_code and exists (
        select 1 from promises x where x.room_code = p_code and x.accepted and x.round = r.round and pl.id in (x.from_id, x.to_id))), '[]'::jsonb)),
    'items', (select jsonb_object_agg(k, jsonb_build_object(
        'target', (select tg.name from items i join players tg on tg.id = i.target_id
          where i.player_id = p.id and i.kind = k and i.round = r.round and r.phase = 'vote'),
        'used', exists (select 1 from items i where i.player_id = p.id and i.kind = k
          and not (i.round = r.round and r.phase = 'vote'))))
      from unnest(array['accuse', 'ride']) k),
    'result', case when r.phase in ('result', 'finished') then r.last_result end,
    'messages', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'body', body) order by id)
      from (select * from messages where room_code = p_code order by id desc limit 30) m), '[]'::jsonb));
end $$;

revoke execute on function public._me(text, uuid), public._advance(text) from public, anon, authenticated;
grant execute on function
  public.create_room(text, text), public.join_room(text, text), public.start_game(text, uuid, int, boolean, int, boolean, boolean, boolean),
  public.skip_talk(text, uuid), public.set_gm_play(text, uuid, boolean), public.ready_next(text, uuid), public.choose(text, uuid, text), public.send_message(text, uuid, text),
  public.play_again(text, uuid), public.leave_room(text, uuid),
  public.propose_promise(text, uuid, text, text), public.answer_promise(text, uuid, bigint, boolean),
  public.use_item(text, uuid, text, text),
  public.kick_player(text, uuid, text), public.get_state(text, uuid)
to anon, authenticated;

notify pgrst, 'reload schema';
