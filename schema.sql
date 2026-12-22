-- QuRe V4.0: Hardened Sovereign Health Identity Schema
-- Zero-trust RLS, private security helpers, single-use expiring QR tokens,
-- server-enforced audit logs, and column-level privilege-escalation protection.

-- 1. EXTENSIONS & PRIVATE SCHEMA
create extension if not exists "pgcrypto" with schema extensions;

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- 2. TABLES

-- Internal admin bootstrap table (never exposed via PostgREST)
create table if not exists private.bootstrap_admins (
  email text primary key check (email = lower(email)),
  created_at timestamptz not null default now()
);

-- Seed initial governance admin (update to your own admin email before running)
insert into private.bootstrap_admins (email)
values ('botmale09o@gmail.com')
on conflict (email) do nothing;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique not null check (email = lower(email)),
  full_name text not null,
  role text not null check (role in ('PATIENT', 'HOSPITAL', 'ADMIN')),
  qr_identifier text unique not null,
  drive_folder_id text,
  is_verified boolean not null default false,
  created_at timestamptz not null default now()
);

-- Pre-authorized hospital registry
create table if not exists public.hospital_allowlist (
  email text primary key check (email = lower(email)),
  hospital_name text not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

-- Short-lived, single-use QR pairing tokens (stores SHA-256 hash only)
create table if not exists public.qr_tokens (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.profiles(id) on delete cascade,
  token_hash text unique not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  consumed_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

-- Medical record metadata ledger
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.profiles(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  category text not null check (category in ('Lab Result', 'Imaging', 'Prescription', 'Clinical Note', 'Vaccination')),
  drive_file_id text not null check (char_length(drive_file_id) between 1 and 512),
  file_extension text not null default 'pdf',
  mime_type text not null default 'application/pdf',
  summary text,
  storage_provider text not null default 'GOOGLE_DRIVE' check (storage_provider in ('GOOGLE_DRIVE', 'SUPABASE')),
  is_encrypted boolean not null default false,
  uploaded_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

-- Immutable-ish audit trail & active session ledger
create table if not exists public.access_logs (
  id uuid primary key default gen_random_uuid(),
  hospital_id uuid references public.profiles(id) on delete set null,
  patient_id uuid not null references public.profiles(id) on delete cascade,
  hospital_name text not null,
  grant_method text not null default 'QR_TOKEN' check (grant_method in ('QR_TOKEN', 'ADMIN')),
  accessed_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- 3. INDEXES
create index if not exists reports_patient_created_idx
  on public.reports (patient_id, created_at desc);

create index if not exists access_logs_hospital_patient_active_idx
  on public.access_logs (hospital_id, patient_id, accessed_at desc)
  where revoked_at is null;

create index if not exists access_logs_patient_accessed_idx
  on public.access_logs (patient_id, accessed_at desc);

create index if not exists qr_tokens_patient_expires_idx
  on public.qr_tokens (patient_id, expires_at desc);

create index if not exists qr_tokens_consumed_by_idx
  on public.qr_tokens (consumed_by);

create index if not exists hospital_allowlist_created_by_idx
  on public.hospital_allowlist (created_by);

create index if not exists reports_uploaded_by_idx
  on public.reports (uploaded_by);

-- 4. STORAGE BUCKET (private transit vault for encrypted clinical uploads)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'hospital_uploads',
  'hospital_uploads',
  false,
  26214400, -- 25 MB
  array['application/pdf', 'application/octet-stream']
)
on conflict (id) do update
set public = false,
    file_size_limit = 26214400,
    allowed_mime_types = array['application/pdf', 'application/octet-stream'];

-- 5. PRIVATE SECURITY HELPERS (non-exposed schema, pinned search_path)
create or replace function private.try_uuid(p_text text)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
begin
  return p_text::uuid;
exception when others then
  return null;
end;
$$;

create or replace function private.get_my_role()
returns text
language sql
security definer
stable
set search_path = ''
as $$
  select role from public.profiles where id = (select auth.uid());
$$;

create or replace function private.is_admin()
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and role = 'ADMIN'
      and is_verified = true
  );
$$;

create or replace function private.is_verified_hospital()
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and role = 'HOSPITAL'
      and is_verified = true
  );
$$;

create or replace function private.has_active_patient_session(p_patient_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select (select private.is_verified_hospital()) and exists (
    select 1 from public.access_logs
    where hospital_id = (select auth.uid())
      and patient_id = p_patient_id
      and revoked_at is null
      and accessed_at > now() - interval '24 hours'
  );
$$;

-- Restrict helper execution (authenticated needs these for RLS evaluation; anon gets none)
revoke execute on function private.try_uuid(text) from public, anon;
revoke execute on function private.get_my_role() from public, anon;
revoke execute on function private.is_admin() from public, anon;
revoke execute on function private.is_verified_hospital() from public, anon;
revoke execute on function private.has_active_patient_session(uuid) from public, anon;

grant execute on function private.try_uuid(text) to authenticated;
grant execute on function private.get_my_role() to authenticated;
grant execute on function private.is_admin() to authenticated;
grant execute on function private.is_verified_hospital() to authenticated;
grant execute on function private.has_active_patient_session(uuid) to authenticated;

-- 6. PRIVILEGE-ESCALATION PROTECTION TRIGGER
create or replace function private.prevent_profile_escalation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Allow privileged maintenance contexts without a user session (e.g. SQL editor / migrations)
  if (select auth.uid()) is null then
    return new;
  end if;

  if not (select private.is_admin()) then
    if new.id is distinct from old.id
      or new.email is distinct from old.email
      or new.role is distinct from old.role
      or new.is_verified is distinct from old.is_verified
      or new.qr_identifier is distinct from old.qr_identifier
      or new.created_at is distinct from old.created_at then
      raise exception 'Forbidden: protected profile attributes cannot be modified';
    end if;
  else
    -- Even admins cannot alter immutable identity keys or silently demote themselves
    if new.id is distinct from old.id
      or new.email is distinct from old.email
      or new.qr_identifier is distinct from old.qr_identifier
      or new.created_at is distinct from old.created_at then
      raise exception 'Forbidden: immutable profile fields cannot be modified';
    end if;
    if old.id = (select auth.uid()) and (new.role is distinct from old.role or new.is_verified is distinct from old.is_verified) then
      raise exception 'Forbidden: admins cannot modify their own role or verification status';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function private.prevent_profile_escalation() from public, anon, authenticated;

drop trigger if exists trg_prevent_profile_escalation on public.profiles;
create trigger trg_prevent_profile_escalation
  before update on public.profiles
  for each row execute function private.prevent_profile_escalation();

-- 7. EXPLICIT DATA API GRANTS (deny anon completely; enforce RLS for authenticated)
revoke all on table public.profiles from anon, public;
revoke all on table public.hospital_allowlist from anon, public;
revoke all on table public.qr_tokens from anon, public, authenticated;
revoke all on table public.reports from anon, public;
revoke all on table public.access_logs from anon, public;

grant select, update, delete on table public.profiles to authenticated;
grant select, insert, update, delete on table public.hospital_allowlist to authenticated;
grant select, insert, update, delete on table public.reports to authenticated;
grant select on table public.access_logs to authenticated;

-- 8. ROW LEVEL SECURITY
alter table public.profiles enable row level security;
alter table public.hospital_allowlist enable row level security;
alter table public.qr_tokens enable row level security;
alter table public.reports enable row level security;
alter table public.access_logs enable row level security;

-- HOSPITAL ALLOWLIST (Admin only)
drop policy if exists "Admin Allowlist Select" on public.hospital_allowlist;
drop policy if exists "Admin Allowlist Insert" on public.hospital_allowlist;
drop policy if exists "Admin Allowlist Update" on public.hospital_allowlist;
drop policy if exists "Admin Allowlist Delete" on public.hospital_allowlist;

create policy "Admin Allowlist Select" on public.hospital_allowlist
  for select to authenticated
  using ((select private.is_admin()));

create policy "Admin Allowlist Insert" on public.hospital_allowlist
  for insert to authenticated
  with check ((select private.is_admin()));

create policy "Admin Allowlist Update" on public.hospital_allowlist
  for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

create policy "Admin Allowlist Delete" on public.hospital_allowlist
  for delete to authenticated
  using ((select private.is_admin()));

-- PROFILES
drop policy if exists "Profiles Select" on public.profiles;
drop policy if exists "Profiles Update" on public.profiles;
drop policy if exists "Read Own Profile" on public.profiles;
drop policy if exists "Admin Read All Profiles" on public.profiles;
drop policy if exists "Update Own Profile" on public.profiles;
drop policy if exists "Admin Update Profiles" on public.profiles;
drop policy if exists "Admin Delete Profiles" on public.profiles;

create policy "Profiles Select" on public.profiles
  for select to authenticated
  using ((select auth.uid()) = id or (select private.is_admin()));

create policy "Profiles Update" on public.profiles
  for update to authenticated
  using ((select auth.uid()) = id or (select private.is_admin()))
  with check ((select auth.uid()) = id or (select private.is_admin()));

create policy "Admin Delete Profiles" on public.profiles
  for delete to authenticated
  using ((select private.is_admin()));

-- REPORTS
drop policy if exists "Reports Select" on public.reports;
drop policy if exists "Reports Insert" on public.reports;
drop policy if exists "Patient Read Own Reports" on public.reports;
drop policy if exists "Hospital Read Active Session Reports" on public.reports;
drop policy if exists "Admin Read All Reports" on public.reports;
drop policy if exists "Patient Create Own Report" on public.reports;
drop policy if exists "Hospital Create Report" on public.reports;
drop policy if exists "Patient Update Own Report" on public.reports;
drop policy if exists "Patient Delete Own Reports" on public.reports;

create policy "Reports Select" on public.reports
  for select to authenticated
  using (
    patient_id = (select auth.uid())
    or (select private.has_active_patient_session(patient_id))
    or (select private.is_admin())
  );

create policy "Reports Insert" on public.reports
  for insert to authenticated
  with check (
    (
      patient_id = (select auth.uid())
      and (select private.get_my_role()) = 'PATIENT'
      and storage_provider = 'GOOGLE_DRIVE'
    )
    or (
      storage_provider = 'SUPABASE'
      and (select private.has_active_patient_session(patient_id))
    )
  );

create policy "Patient Update Own Report" on public.reports
  for update to authenticated
  using (patient_id = (select auth.uid()))
  with check (patient_id = (select auth.uid()));

create policy "Patient Delete Own Reports" on public.reports
  for delete to authenticated
  using (patient_id = (select auth.uid()));

-- ACCESS LOGS (SELECT only; INSERT/UPDATE strictly via SECURITY DEFINER RPCs)
drop policy if exists "Access Logs Select" on public.access_logs;
drop policy if exists "Patient See Logs" on public.access_logs;
drop policy if exists "Hospital See Own Logs" on public.access_logs;
drop policy if exists "Admin See All Logs" on public.access_logs;

create policy "Access Logs Select" on public.access_logs
  for select to authenticated
  using (
    patient_id = (select auth.uid())
    or (hospital_id = (select auth.uid()) and (select private.is_verified_hospital()))
    or (select private.is_admin())
  );

-- STORAGE POLICIES (strict path-scoped access: {patient_id}/{filename})
drop policy if exists "Hospital Session Upload" on storage.objects;
drop policy if exists "Scoped Read Hospital Uploads" on storage.objects;
drop policy if exists "Patient Delete Synced Upload" on storage.objects;

create policy "Hospital Session Upload" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'hospital_uploads'
    and (select private.has_active_patient_session(private.try_uuid((storage.foldername(name))[1])))
  );

create policy "Scoped Read Hospital Uploads" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'hospital_uploads'
    and (
      private.try_uuid((storage.foldername(name))[1]) = (select auth.uid())
      or (select private.has_active_patient_session(private.try_uuid((storage.foldername(name))[1])))
      or (select private.is_admin())
    )
  );

create policy "Patient Delete Synced Upload" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'hospital_uploads'
    and private.try_uuid((storage.foldername(name))[1]) = (select auth.uid())
  );

-- 9. PUBLIC RPC FUNCTIONS (all pinned search_path, authenticated only, explicit checks)

-- Generate a short-lived, single-use pairing token for the patient's QR / manual code
create or replace function public.issue_qr_token(p_ttl_seconds integer default 60)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_ttl integer := greatest(30, least(coalesce(p_ttl_seconds, 60), 120));
  v_raw_token text;
  v_expires_at timestamptz;
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_i integer;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if (select private.get_my_role()) <> 'PATIENT' then
    raise exception 'Only patients can issue identity tokens';
  end if;

  -- Clean up expired or stale tokens for this patient
  delete from public.qr_tokens
  where patient_id = v_uid
    and (expires_at < now() or consumed_at is not null);

  -- Build a 12-character human-readable pairing code (60 bits entropy, single-use, 60s TTL)
  v_bytes := extensions.gen_random_bytes(12);
  v_raw_token := '';
  for v_i in 0..11 loop
    v_raw_token := v_raw_token || substr(v_alphabet, (get_byte(v_bytes, v_i) % 32) + 1, 1);
  end loop;

  v_expires_at := now() + make_interval(secs => v_ttl);

  insert into public.qr_tokens (patient_id, token_hash, expires_at)
  values (
    v_uid,
    encode(extensions.digest(convert_to(v_raw_token, 'UTF8'), 'sha256'), 'hex'),
    v_expires_at
  );

  return json_build_object(
    'token', v_raw_token,
    'expires_at', v_expires_at
  );
end;
$$;

-- Consume a single-use QR pairing token and establish an audited 24h clinical session
create or replace function public.resolve_patient_qr(p_token text)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hospital public.profiles%rowtype;
  v_normalized text;
  v_hash text;
  v_token_row public.qr_tokens%rowtype;
  v_patient public.profiles%rowtype;
  v_session public.access_logs%rowtype;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if not (select private.is_verified_hospital()) then
    raise exception 'Access denied: verified hospital account required';
  end if;

  v_normalized := upper(regexp_replace(coalesce(p_token, ''), '[^A-Za-z0-9]', '', 'g'));
  if char_length(v_normalized) <> 12 then
    raise exception 'Invalid pairing code format';
  end if;

  v_hash := encode(extensions.digest(convert_to(v_normalized, 'UTF8'), 'sha256'), 'hex');

  -- Atomically consume the token once (prevents replay and race conditions)
  update public.qr_tokens
  set consumed_at = now(),
      consumed_by = v_uid
  where token_hash = v_hash
    and consumed_at is null
    and expires_at > now()
  returning * into v_token_row;

  if not found then
    raise exception 'QR key expired or already used. Ask the patient to refresh.';
  end if;

  select * into v_patient from public.profiles where id = v_token_row.patient_id;
  if not found then
    raise exception 'Patient profile unavailable';
  end if;

  select * into v_hospital from public.profiles where id = v_uid;

  insert into public.access_logs (hospital_id, patient_id, hospital_name, grant_method)
  values (v_uid, v_patient.id, v_hospital.full_name, 'QR_TOKEN')
  returning * into v_session;

  return json_build_object(
    'session_id', v_session.id,
    'accessed_at', v_session.accessed_at,
    'patient', json_build_object(
      'id', v_patient.id,
      'full_name', v_patient.full_name,
      'qr_identifier', v_patient.qr_identifier
    )
  );
end;
$$;

-- End / revoke an active clinical session (callable by owning hospital, patient, or admin)
create or replace function public.revoke_clinical_session(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  update public.access_logs
  set revoked_at = now()
  where id = p_session_id
    and revoked_at is null
    and (
      hospital_id = v_uid
      or patient_id = v_uid
      or (select private.is_admin())
    );
end;
$$;

-- Create clinical report (requires verified hospital AND active unrevoked session)
create or replace function public.create_clinical_report(
  p_patient_id uuid,
  p_title text,
  p_category text,
  p_drive_file_id text,
  p_file_extension text,
  p_mime_type text,
  p_is_encrypted boolean default false
)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_record json;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if not (select private.has_active_patient_session(p_patient_id)) then
    raise exception 'Active authorized session required to upload clinical reports';
  end if;

  -- Verify storage path stays scoped under the target patient folder
  if (storage.foldername(p_drive_file_id))[1] is distinct from p_patient_id::text then
    raise exception 'Invalid storage object path';
  end if;

  insert into public.reports (
    patient_id, title, category, drive_file_id, file_extension,
    mime_type, storage_provider, is_encrypted, uploaded_by
  ) values (
    p_patient_id,
    left(trim(p_title), 200),
    p_category,
    p_drive_file_id,
    coalesce(nullif(trim(p_file_extension), ''), 'pdf'),
    coalesce(nullif(trim(p_mime_type), ''), 'application/pdf'),
    'SUPABASE',
    coalesce(p_is_encrypted, false),
    v_uid
  )
  returning row_to_json(reports.*) into v_record;

  return v_record;
end;
$$;

-- Fetch reports for an active hospital session
create or replace function public.fetch_hospital_view_reports(p_patient_id uuid)
returns setof public.reports
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.has_active_patient_session(p_patient_id)) then
    raise exception 'No active clinical session for this patient';
  end if;

  return query
  select * from public.reports
  where patient_id = p_patient_id
  order by created_at desc;
end;
$$;

-- Accurate admin dashboard aggregate statistics (no 100-row cap)
create or replace function public.get_admin_stats()
returns json
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.is_admin()) then
    raise exception 'Unauthorized';
  end if;

  return json_build_object(
    'active_hospitals', (select count(*) from public.profiles where role = 'HOSPITAL' and is_verified = true),
    'pending_hospitals', (select count(*) from public.profiles where role = 'HOSPITAL' and is_verified = false),
    'patients', (select count(*) from public.profiles where role = 'PATIENT'),
    'unclaimed', (
      select count(*) from public.hospital_allowlist a
      where not exists (select 1 from public.profiles p where lower(p.email) = lower(a.email))
    ),
    'logs', (select count(*) from public.access_logs),
    'reports', (select count(*) from public.reports)
  );
end;
$$;

-- Admin delete user (cascades cleanly, prevents self-deletion)
create or replace function public.admin_delete_user(target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if not (select private.is_admin()) then
    raise exception 'Unauthorized';
  end if;

  if target_user_id = v_uid then
    raise exception 'Admins cannot delete their own account';
  end if;

  delete from auth.users where id = target_user_id;
end;
$$;

-- Profile recovery RPC (safe, never promotes to ADMIN or auto-verifies via metadata)
create or replace function public.sync_my_profile()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_email text;
  v_meta jsonb;
  v_is_bootstrap_admin boolean;
  v_allowlist public.hospital_allowlist%rowtype;
  v_role text;
  v_verified boolean;
  v_name text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select email, raw_user_meta_data into v_email, v_meta
  from auth.users where id = v_uid;

  if v_email is null then return; end if;

  select exists (select 1 from private.bootstrap_admins where lower(email) = lower(v_email))
    into v_is_bootstrap_admin;

  select * into v_allowlist
  from public.hospital_allowlist where lower(email) = lower(v_email);

  if v_is_bootstrap_admin then
    v_role := 'ADMIN';
    v_verified := true;
    v_name := coalesce(nullif(v_meta->>'full_name', ''), 'QuRe Administrator');
  elsif v_allowlist.email is not null then
    v_role := 'HOSPITAL';
    v_verified := true;
    v_name := v_allowlist.hospital_name;
  elsif v_meta->>'role_request' = 'HOSPITAL' then
    v_role := 'HOSPITAL';
    v_verified := false;
    v_name := coalesce(nullif(v_meta->>'full_name', ''), 'Hospital Node');
  else
    v_role := 'PATIENT';
    v_verified := true;
    v_name := coalesce(nullif(v_meta->>'full_name', ''), split_part(v_email, '@', 1));
  end if;

  insert into public.profiles (id, email, full_name, role, qr_identifier, is_verified)
  values (
    v_uid,
    lower(v_email),
    v_name,
    v_role,
    case when v_is_bootstrap_admin
      then 'sys-admin-' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8)
      else 'qure-' || substr(encode(extensions.gen_random_bytes(6), 'hex'), 1, 12)
    end,
    v_verified
  )
  on conflict (id) do nothing;
end;
$$;

-- Restrict RPC execute permissions explicitly
revoke execute on function public.issue_qr_token(integer) from public, anon;
revoke execute on function public.resolve_patient_qr(text) from public, anon;
revoke execute on function public.revoke_clinical_session(uuid) from public, anon;
revoke execute on function public.create_clinical_report(uuid, text, text, text, text, text, boolean) from public, anon;
revoke execute on function public.fetch_hospital_view_reports(uuid) from public, anon;
revoke execute on function public.get_admin_stats() from public, anon;
revoke execute on function public.admin_delete_user(uuid) from public, anon;
revoke execute on function public.sync_my_profile() from public, anon;

grant execute on function public.issue_qr_token(integer) to authenticated;
grant execute on function public.resolve_patient_qr(text) to authenticated;
grant execute on function public.revoke_clinical_session(uuid) to authenticated;
grant execute on function public.create_clinical_report(uuid, text, text, text, text, text, boolean) to authenticated;
grant execute on function public.fetch_hospital_view_reports(uuid) to authenticated;
grant execute on function public.get_admin_stats() to authenticated;
grant execute on function public.admin_delete_user(uuid) to authenticated;
grant execute on function public.sync_my_profile() to authenticated;

-- 10. AUTH USER CREATION TRIGGER
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_bootstrap_admin boolean;
  v_allowlist public.hospital_allowlist%rowtype;
  v_role text;
  v_verified boolean;
  v_name text;
begin
  select exists (select 1 from private.bootstrap_admins where lower(email) = lower(new.email))
    into v_is_bootstrap_admin;

  select * into v_allowlist
  from public.hospital_allowlist where lower(email) = lower(new.email);

  if v_is_bootstrap_admin then
    v_role := 'ADMIN';
    v_verified := true;
    v_name := coalesce(nullif(new.raw_user_meta_data->>'full_name', ''), 'QuRe Administrator');
  elsif v_allowlist.email is not null then
    v_role := 'HOSPITAL';
    v_verified := true;
    v_name := v_allowlist.hospital_name;
  elsif new.raw_user_meta_data->>'role_request' = 'HOSPITAL' then
    v_role := 'HOSPITAL';
    v_verified := false;
    v_name := coalesce(nullif(new.raw_user_meta_data->>'full_name', ''), 'Hospital Node');
  else
    v_role := 'PATIENT';
    v_verified := true;
    v_name := coalesce(nullif(new.raw_user_meta_data->>'full_name', ''), split_part(new.email, '@', 1));
  end if;

  insert into public.profiles (id, email, full_name, role, qr_identifier, is_verified)
  values (
    new.id,
    lower(new.email),
    v_name,
    v_role,
    case when v_is_bootstrap_admin
      then 'sys-admin-' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8)
      else 'qure-' || substr(encode(extensions.gen_random_bytes(6), 'hex'), 1, 12)
    end,
    v_verified
  )
  on conflict (id) do update
    set email = excluded.email;

  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 11. REALTIME PUBLICATION
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'reports'
  ) then
    alter publication supabase_realtime add table public.reports;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'access_logs'
  ) then
    alter publication supabase_realtime add table public.access_logs;
  end if;
end $$;
