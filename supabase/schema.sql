create extension if not exists pgcrypto;

create table if not exists public.attendance_sessions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  used_at timestamptz
);

create table if not exists public.attendance_records (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.attendance_sessions(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  attended_at timestamptz not null default now(),
  unique (session_id)
);

create table if not exists public.attendance_logs (
  id bigint generated always as identity primary key,
  session_id text,
  name text,
  status text not null check (status in ('success', 'failed')),
  reason text not null,
  created_at timestamptz not null default now()
);

-- Server runtime uses the public anon key only. Direct table access stays blocked by RLS;
-- the app talks to controlled SECURITY DEFINER RPC functions below.
alter table public.attendance_sessions enable row level security;
alter table public.attendance_records enable row level security;
alter table public.attendance_logs enable row level security;

revoke all on table public.attendance_sessions from anon, authenticated;
revoke all on table public.attendance_records from anon, authenticated;
revoke all on table public.attendance_logs from anon, authenticated;

create table if not exists public.app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.app_settings enable row level security;
revoke all on table public.app_settings from anon, authenticated;

-- WAJIB: ganti string di bawah agar SAMA PERSIS dengan SESSION_SECRET di Environment Variables.
-- Contoh:
-- insert into public.app_settings (key, value)
-- values ('admin_token_sha256', encode(digest('isi-session-secret-produksi-lo', 'sha256'), 'hex'))
-- on conflict (key) do update set value = excluded.value, updated_at = now();
-- GANTI 'jasdfasdfasdfeasdfjhuogasdoasdfmhuiaysdybyeiruyieurohgiufdhit' dengan nilai SESSION_SECRET dari .env Anda
insert into public.app_settings (key, value)
values ('admin_token_sha256', encode(sha256('jasdfasdfasdfeasdfjhuogasdoasdfmhuiaysdybyeiruyieurohgiufdhit'::text::bytea), 'hex'))
on conflict (key) do update set value = excluded.value, updated_at = now();

create or replace function public.is_valid_admin_token(p_admin_token text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_expected_hash text;
begin
  select value
  into v_expected_hash
  from public.app_settings
  where key = 'admin_token_sha256';

  if v_expected_hash is null or p_admin_token is null or length(p_admin_token) < 20 then
    return false;
  end if;

  return encode(sha256(p_admin_token::text::bytea), 'hex') = v_expected_hash;
end;
$$;

create or replace function public.attendance_health_check()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sessions_count bigint;
  v_records_count bigint;
  v_logs_count bigint;
begin
  select count(*) into v_sessions_count from public.attendance_sessions;
  select count(*) into v_records_count from public.attendance_records;
  select count(*) into v_logs_count from public.attendance_logs;

  return jsonb_build_object(
    'tablesReady', true,
    'sessionsCount', v_sessions_count,
    'recordsCount', v_records_count,
    'logsCount', v_logs_count
  );
end;
$$;

create or replace function public.create_attendance_session()
returns table(
  session_id uuid,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  insert into public.attendance_sessions default values
  returning id, attendance_sessions.created_at;
end;
$$;

create or replace function public.get_attendance_session_status(p_session_id uuid)
returns table(
  session_exists boolean,
  is_used boolean,
  used_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  select
    true as session_exists,
    s.used_at is not null as is_used,
    s.used_at
  from public.attendance_sessions s
  where s.id = p_session_id;

  if not found then
    return query select false, false, null::timestamptz;
  end if;
end;
$$;

create or replace function public.save_attendance_log(
  p_session_id text,
  p_name text,
  p_status text,
  p_reason text,
  p_created_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_status not in ('success', 'failed') then
    raise exception 'Invalid log status';
  end if;

  insert into public.attendance_logs (session_id, name, status, reason, created_at)
  values (
    nullif(btrim(coalesce(p_session_id, '')), ''),
    nullif(btrim(coalesce(p_name, '')), ''),
    p_status,
    coalesce(nullif(btrim(p_reason), ''), 'Tidak ada alasan'),
    coalesce(p_created_at, now())
  );
end;
$$;

create or replace function public.mark_attendance_once(
  p_session_id uuid,
  p_name text
)
returns table(
  success boolean,
  message text,
  attended_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attended_at timestamptz := now();
  v_session_id uuid;
  v_session_exists boolean;
begin
  if coalesce(btrim(p_name), '') = '' then
    return query select false, 'Absen belum berhasil', null::timestamptz;
    return;
  end if;

  if exists (
    select 1
    from public.attendance_records
    where session_id = p_session_id
  ) then
    return query select false, 'QR ini sudah digunakan untuk absen', null::timestamptz;
    return;
  end if;

  update public.attendance_sessions
  set used_at = v_attended_at
  where id = p_session_id
    and used_at is null
  returning id into v_session_id;

  if not found then
    select exists (
      select 1
      from public.attendance_sessions
      where id = p_session_id
    ) into v_session_exists;

    if v_session_exists then
      return query select false, 'QR ini sudah digunakan untuk absen', null::timestamptz;
    else
      return query select false, 'Absen belum berhasil', null::timestamptz;
    end if;

    return;
  end if;

  insert into public.attendance_records (session_id, name, attended_at)
  values (p_session_id, btrim(p_name), v_attended_at);

  return query select true, 'Absen berhasil', v_attended_at;
end;
$$;

create or replace function public.get_admin_monitoring(p_admin_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sessions jsonb;
  v_global_logs jsonb;
begin
  if not public.is_valid_admin_token(p_admin_token) then
    raise exception 'Unauthorized' using errcode = '28000';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'sessionId', s.id::text,
        'createdAt', s.created_at,
        'usedAt', s.used_at,
        'attendees', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'name', r.name,
              'time', r.attended_at
            )
            order by r.attended_at asc
          )
          from public.attendance_records r
          where r.session_id = s.id
        ), '[]'::jsonb),
        'logs', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'sessionId', l.session_id,
              'name', l.name,
              'status', l.status,
              'reason', l.reason,
              'time', l.created_at
            )
            order by l.created_at asc
          )
          from public.attendance_logs l
          where l.session_id = s.id::text
        ), '[]'::jsonb)
      )
      order by s.created_at desc
    ),
    '[]'::jsonb
  )
  into v_sessions
  from public.attendance_sessions s;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'sessionId', l.session_id,
        'name', l.name,
        'status', l.status,
        'reason', l.reason,
        'time', l.created_at
      )
      order by l.created_at asc
    ),
    '[]'::jsonb
  )
  into v_global_logs
  from public.attendance_logs l;

  return jsonb_build_object(
    'sessions', v_sessions,
    'globalLogs', v_global_logs
  );
end;
$$;

create or replace function public.get_admin_session_detail(
  p_admin_token text,
  p_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
begin
  if not public.is_valid_admin_token(p_admin_token) then
    raise exception 'Unauthorized' using errcode = '28000';
  end if;

  select jsonb_build_object(
    'session', jsonb_build_object(
      'sessionId', s.id::text,
      'createdAt', s.created_at,
      'usedAt', s.used_at,
      'attendees', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'name', r.name,
            'time', r.attended_at
          )
          order by r.attended_at asc
        )
        from public.attendance_records r
        where r.session_id = s.id
      ), '[]'::jsonb),
      'logs', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'sessionId', l.session_id,
            'name', l.name,
            'status', l.status,
            'reason', l.reason,
            'time', l.created_at
          )
          order by l.created_at asc
        )
        from public.attendance_logs l
        where l.session_id = s.id::text
      ), '[]'::jsonb)
    )
  )
  into v_result
  from public.attendance_sessions s
  where s.id = p_session_id;

  return coalesce(v_result, jsonb_build_object('session', null));
end;
$$;

revoke all on function public.is_valid_admin_token(text) from public, anon, authenticated;

grant execute on function public.attendance_health_check() to anon, authenticated;
grant execute on function public.create_attendance_session() to anon, authenticated;
grant execute on function public.get_attendance_session_status(uuid) to anon, authenticated;
grant execute on function public.save_attendance_log(text, text, text, text, timestamptz) to anon, authenticated;
grant execute on function public.mark_attendance_once(uuid, text) to anon, authenticated;
grant execute on function public.get_admin_monitoring(text) to anon, authenticated;
grant execute on function public.get_admin_session_detail(text, uuid) to anon, authenticated;

-- FIX ANON KEY ACCESS UNTUK SERVER RUNTIME
grant usage on schema public to anon, authenticated;

grant select, insert on table public.attendance_sessions to anon, authenticated;
grant select on table public.attendance_records to anon, authenticated;
grant select, insert on table public.attendance_logs to anon, authenticated;

grant usage, select on all sequences in schema public to anon, authenticated;

grant execute on function public.mark_attendance_once(uuid, text) to anon, authenticated;

drop policy if exists attendance_sessions_anon_select on public.attendance_sessions;
create policy attendance_sessions_anon_select
on public.attendance_sessions
for select
to anon, authenticated
using (true);

drop policy if exists attendance_sessions_anon_insert on public.attendance_sessions;
create policy attendance_sessions_anon_insert
on public.attendance_sessions
for insert
to anon, authenticated
with check (true);

drop policy if exists attendance_records_anon_select on public.attendance_records;
create policy attendance_records_anon_select
on public.attendance_records
for select
to anon, authenticated
using (true);

drop policy if exists attendance_logs_anon_select on public.attendance_logs;
create policy attendance_logs_anon_select
on public.attendance_logs
for select
to anon, authenticated
using (true);

drop policy if exists attendance_logs_anon_insert on public.attendance_logs;
create policy attendance_logs_anon_insert
on public.attendance_logs
for insert
to anon, authenticated
with check (true);

