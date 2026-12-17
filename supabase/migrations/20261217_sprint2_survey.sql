-- =====================================================================
-- StudyScore Sprint 2 (SS-09..SS-12): rating-first survey columns,
-- email verification, duplicate/velocity guards, moderation, analytics.
-- Prepared 17 Dec 2026 for Pradeep to REVIEW and run in the Supabase
-- SQL editor. Idempotent where possible. No destructive changes:
-- nothing is dropped or renamed; legacy columns stay for old rows.
--
-- BEFORE RUNNING:
--   1. Back up / note current row counts:
--        select status, count(*) from surveys group by 1;
--   2. Check for existing duplicates that would block the unique indexes
--      in section 4 (resolve manually if any rows return):
--        select lower(student_email), agent_id, count(*) from surveys
--        where agent_id is not null and status in ('pending','verified')
--        group by 1,2 having count(*) > 1;
--   3. Run the whole file once. Re-running is safe (IF NOT EXISTS /
--      CREATE OR REPLACE / DROP POLICY IF EXISTS guards).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. New survey columns (locked weights: visa 25 / offer 25 / fee 20 /
--    counselling 15 / post-admit 15; N/A is stored as NULL and the
--    frontend reweights the remaining parameters).
-- ---------------------------------------------------------------------
alter table surveys add column if not exists counselling_quality smallint
  check (counselling_quality between 1 and 5);
alter table surveys add column if not exists offer_quality smallint
  check (offer_quality between 1 and 5);
alter table surveys add column if not exists post_admit_support smallint
  check (post_admit_support between 1 and 5);
alter table surveys add column if not exists branch_city text;
alter table surveys add column if not exists intake_year text;
alter table surveys add column if not exists journey_stage text
  check (journey_stage in ('applied','offer','visa_approved','visa_refused','withdrew'));
alter table surveys add column if not exists recommend_sibling text
  check (recommend_sibling in ('yes','not_sure','no'));
alter table surveys add column if not exists what_went_well text
  check (char_length(coalesce(what_went_well,'')) <= 280);
alter table surveys add column if not exists watch_out_for text
  check (char_length(coalesce(watch_out_for,'')) <= 280);
alter table surveys add column if not exists student_whatsapp text;
alter table surveys add column if not exists notify_on_publish boolean not null default false;
alter table surveys add column if not exists survey_version smallint not null default 1;

-- Verification + moderation state.
-- status stays the public gate: 'pending' -> 'verified' / 'rejected'.
-- Unverified reviews never count toward any score.
alter table surveys add column if not exists verification_token uuid;
alter table surveys add column if not exists email_verified_at timestamptz;
alter table surveys add column if not exists moderation_status text not null default 'pending'
  check (moderation_status in ('pending','approved','rejected'));
alter table surveys add column if not exists duplicate_flag boolean not null default false;
alter table surveys add column if not exists velocity_flag boolean not null default false;
-- Documents strengthen verification only; every verified review counts
-- equally (no extra weight). Set true during manual document checks.
alter table surveys add column if not exists document_verified boolean not null default false;

comment on column surveys.counselling_quality is 'Sprint 2 rating 1-5, 15% weight';
comment on column surveys.offer_quality is 'Sprint 2 rating 1-5, 25% weight';
comment on column surveys.post_admit_support is 'Sprint 2 rating 1-5, 15% weight; NULL = not applicable';
comment on column surveys.verification_token is 'Client-generated token echoed in Supabase Auth user metadata; matched by the verification trigger';

-- ---------------------------------------------------------------------
-- 2. Email verification: Supabase Auth magic link flips pending rows.
--    Frontend flow: insert survey (status='pending', verification_token)
--    -> sb.auth.signInWithOtp({ email, options: { data: { survey_id,
--    verification_token }, emailRedirectTo: 'https://studyscore.in/?verified=1#/survey' }})
--    When the student taps the link and the email is confirmed, this
--    trigger marks matching pending surveys verified. Token match is
--    preferred; email-only match is the fallback for rows inserted by
--    the legacy fallback payload (token packed in comment JSON).
--    Only rows from the last 14 days flip, so an old magic link can
--    never verify a stale submission.
-- ---------------------------------------------------------------------
create or replace function public.verify_surveys_on_email_confirm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text := coalesce(new.raw_user_meta_data->>'verification_token', '');
begin
  if new.email_confirmed_at is not null
     and (tg_op = 'INSERT' or old.email_confirmed_at is null) then
    update public.surveys
       set status = 'verified',
           email_verified_at = now()
     where status = 'pending'
       and lower(student_email) = lower(new.email)
       and created_at > now() - interval '14 days'
       and (v_token = '' or verification_token::text = v_token
            or comment like '%' || v_token || '%');
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_email_confirmed_verify_surveys on auth.users;
create trigger on_auth_email_confirmed_verify_surveys
  after insert or update of email_confirmed_at on auth.users
  for each row execute function public.verify_surveys_on_email_confirm();

-- 24h reminder (SS-10): NOT implementable frontend-only. Options:
--   a) Supabase Edge Function on a schedule (pg_cron + pg_net) that finds
--      status='pending' and email_verified_at is null and created_at
--      between 24h and 48h ago, then resends the OTP email once.
--      Track sends with: alter table surveys add column if not exists
--      reminder_sent_at timestamptz;  (add when building the function)
--   b) Manual: weekly query of pending >24h rows and resend from the
--      Supabase Auth dashboard. Fine at launch volumes.
-- Either way: one reminder maximum, then stop.

-- ---------------------------------------------------------------------
-- 3. Velocity flag: >3 submissions from one email in 24h get flagged
--    for moderation (still pending; a human decides). IP-based checks
--    need an Edge Function in front of inserts — anon RLS inserts do
--    not expose client IP to triggers.
-- ---------------------------------------------------------------------
create or replace function public.flag_survey_velocity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent int;
begin
  select count(*) into recent
    from public.surveys
   where lower(student_email) = lower(new.student_email)
     and created_at > now() - interval '24 hours';
  if recent >= 3 then
    new.velocity_flag := true;
  end if;
  return new;
end;
$$;

drop trigger if exists surveys_velocity_flag on surveys;
create trigger surveys_velocity_flag
  before insert on surveys
  for each row execute function public.flag_survey_velocity();

-- ---------------------------------------------------------------------
-- 4. Duplicate guard: one live review per student per agency.
--    Partial unique indexes (pending/verified only, so a rejected row
--    never blocks a genuine resubmission). If creation fails with
--    existing duplicates, resolve them first (query at top of file).
-- ---------------------------------------------------------------------
create unique index if not exists surveys_one_per_email_agent
  on surveys (lower(student_email), agent_id)
  where agent_id is not null and status in ('pending','verified');

create unique index if not exists surveys_one_per_email_unlisted
  on surveys (lower(student_email), lower(unlisted_agent_name))
  where agent_id is null and unlisted_agent_name is not null
    and status in ('pending','verified');

create index if not exists surveys_moderation_idx
  on surveys (moderation_status, status, created_at);

-- ---------------------------------------------------------------------
-- 5. Analytics events (SS-12). Anonymous funnel counts only: no email,
--    no free text, random per-page-load session id from the client.
--    Anon can INSERT; nobody public can SELECT (read in dashboard /
--    service role). Funnel queries:
--      select event_name, count(*) from review_events group by 1;
--      completion   = submit / survey_start          (target 60%+)
--      verification = email_verified / submit        (target 70%+)
-- ---------------------------------------------------------------------
create table if not exists review_events (
  id uuid primary key default gen_random_uuid(),
  event_name text not null check (event_name in
    ('survey_start','step1_complete','step2_complete','submit','email_verified','share_click')),
  session_id text,
  agent_slug text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table review_events enable row level security;
drop policy if exists "public insert review events" on review_events;
create policy "public insert review events" on review_events
  for insert with check (true);
-- Deliberately NO public select policy.

-- ---------------------------------------------------------------------
-- 6. RLS reminders (verify in dashboard; do not loosen):
--    - surveys: anon INSERT only with status='pending';
--      anon SELECT only status='verified', and identity columns
--      (student_name, student_email, student_whatsapp,
--      verification_token, doc_path, secure_proof_url) must NOT be
--      readable by anon — keep the column-level grants from
--      safe_harbor_patch.sql and extend them to the new identity
--      columns above. Free-text columns (what_went_well,
--      watch_out_for, comment) stay unreadable publicly until
--      moderation_status='approved' excerpts are deliberately shown.
--    - The frontend public select list never requests identity or
--      free-text columns.
--    - verification-vault storage bucket stays PRIVATE, anon INSERT only.
--
-- SUPABASE DASHBOARD STEPS (Pradeep, ~10 minutes):
--   1. SQL editor: run this file.
--   2. Authentication > Providers > Email: enable Email provider and
--      "Confirm email" / magic-link sign-in.
--   3. Authentication > URL Configuration: Site URL
--      https://studyscore.in and add redirect URL
--      https://studyscore.in/?verified=1 (plus http://localhost:8765/?verified=1
--      if you want to test the email flow locally — note localhost
--      sandbox mode never sends real submissions).
--   4. Authentication > Email Templates > Magic Link: subject like
--      "Verify your StudyScore review" and body explaining one tap
--      verifies the review, no account/password, agent never sees who
--      rated them. Keep {{ .ConfirmationURL }} as the link.
--   5. Check email sending limits / custom SMTP before the collection
--      push — default Supabase email is rate-limited and can land in
--      spam; a custom SMTP sender on studyscore.in is recommended.
--   6. Test end-to-end with your own email on the live site after
--      deploy: submit -> email arrives -> tap -> surveys row flips to
--      status='verified' with email_verified_at set.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 7. Applied live 17 Dec 2026 via Management API (with section 2 fix):
--    returning reviewers (already-confirmed email) must also verify on
--    magic-link sign-in, so the trigger fires on last_sign_in_at too
--    and matches email + pending + 14-day window (token not required).
--    Public SELECT granted only on the non-identity rating columns the
--    frontend reads; identity/free-text columns stay unreadable.
-- ---------------------------------------------------------------------
create or replace function public.verify_surveys_on_email_confirm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email_confirmed_at is not null
     and (tg_op = 'INSERT'
          or old.email_confirmed_at is null
          or new.last_sign_in_at is distinct from old.last_sign_in_at) then
    update public.surveys
       set status = 'verified',
           email_verified_at = now()
     where status = 'pending'
       and lower(student_email) = lower(new.email)
       and created_at > now() - interval '14 days';
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_email_confirmed_verify_surveys on auth.users;
create trigger on_auth_email_confirmed_verify_surveys
  after insert or update of email_confirmed_at, last_sign_in_at on auth.users
  for each row execute function public.verify_surveys_on_email_confirm();

grant select (counselling_quality, offer_quality, post_admit_support,
              recommend_sibling)
  on public.surveys to anon, authenticated;
revoke select on public.review_events from anon, authenticated;

notify pgrst, 'reload schema';
