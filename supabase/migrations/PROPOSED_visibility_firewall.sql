-- =====================================================================
-- PROPOSED ONLY - StudyScore visibility firewall (student/agent split)
-- Prepared 23 Dec 2026. DO NOT APPLY without Pradeep approval, a backup,
-- row counts, and a staging test. No DB change has been made by this file.
--
-- Rules this design enforces in the backend, not only in frontend copy:
--   1. Anonymous to the agent and the public, verified by StudyScore.
--   2. Early score at 10 verified reviews: overall band (for example
--      70-79) and Strong/Mixed/Weak per parameter. No exact points.
--   3. Exact score /100 and parameter points only at 25+ verified.
--   4. Any slice (destination, branch, stage, intake) publishes only
--      when slice >= 10 AND agent total >= 25 AND the complementary
--      cell >= 10, so subtraction cannot reveal a small group.
--   5. Agents see the same public aggregate, in the same batch, at the
--      same time as everyone else. No preview, no individual review,
--      no verbatim feed, no timestamp, no identity, no early warning.
--   6. Agent themes: delayed, paraphrased, only at total >= 15 and
--      theme mentions >= 5. Never verbatim by default.
--   7. Stage check-ins are private to the student. Only end-of-journey
--      aggregates publish, in monthly batches, and a batch releases
--      only with >= 5 new verified reviews since the last batch,
--      otherwise it rolls forward.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Consent separation on surveys.
--    verify + aggregate are required to count a review. Verbatim use is
--    a separate opt-in, off by default, withdrawable. Consent version
--    and time are kept so wording changes stay auditable.
-- ---------------------------------------------------------------------
alter table public.surveys
  add column if not exists consent_verify boolean not null default false,
  add column if not exists consent_aggregate boolean not null default false,
  add column if not exists consent_verbatim boolean not null default false,
  add column if not exists consent_version text,
  add column if not exists consent_at timestamptz,
  add column if not exists consent_verbatim_withdrawn_at timestamptz;

comment on column public.surveys.consent_verify is
  'Required: StudyScore may verify identity privately. Never shared with agent.';
comment on column public.surveys.consent_aggregate is
  'Required: ratings may count in batched public aggregates at thresholds.';
comment on column public.surveys.consent_verbatim is
  'Optional opt-in, default false: redacted words may be shown after journey end, batched.';

-- A review must not become countable without the two required consents.
-- Sketch constraint: enable after backfilling legacy rows honestly.
-- alter table public.surveys add constraint surveys_countable_consent
--   check (status <> 'verified' or (consent_verify and consent_aggregate));

-- ---------------------------------------------------------------------
-- 2. Identity / review separation audit notes.
--    Current risk: identity columns (student_name, student_email,
--    student_whatsapp, verification_token, doc_path, secure_proof_url)
--    live on the same surveys row as ratings. Column grants protect
--    anon reads today, but one grant mistake exposes everything.
--    Target shape:
--      review_identity (private schema, service role only):
--        review_id, email hash, contact, proof flag, verified_at,
--        identity_delete_after (24 months after verification)
--      surveys (ratings only, no direct identifiers):
--        review_id, agent_id, parameter ratings, stage, batch_id
--    Audit before applying anything:
--      select grantee, privilege_type, column_name
--      from information_schema.column_privileges
--      where table_name = 'surveys' and grantee in ('anon','authenticated');
--      -- Expect: no identity or free-text column readable by anon.
--    Proof documents: keep flag/hash, delete the document after check.
--    Never collect passport or Aadhaar numbers for a review.
-- ---------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from anon, authenticated;

create table if not exists private.review_identity (
  review_id uuid primary key,
  email_hash text not null,
  contact_email text,
  contact_whatsapp text,
  proof_checked boolean not null default false,
  proof_hash text,
  verified_at timestamptz,
  identity_delete_after timestamptz,
  created_at timestamptz not null default now()
);
alter table private.review_identity enable row level security;
-- No anon/authenticated policies at all: service role and admin only.

-- ---------------------------------------------------------------------
-- 3. Batch publication.
--    Scores publish from a frozen batch snapshot, never live per review.
--    Public and agent read the same snapshot row at the same time.
-- ---------------------------------------------------------------------
create table if not exists public.score_batches (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  batch_month date not null,
  verified_count int not null check (verified_count >= 0),
  new_since_last int not null check (new_since_last >= 0),
  publication_state text not null default 'held'
    check (publication_state in ('held','published','rolled_forward')),
  -- Early (10-24): band only. Full (25+): exact fields may be filled.
  overall_band text,
  exact_score numeric(5,2),
  param_bands jsonb not null default '{}'::jsonb,
  param_points jsonb,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  unique (agent_id, batch_month),
  check (verified_count >= 25 or exact_score is null),
  check (verified_count >= 25 or param_points is null),
  check (publication_state <> 'published' or new_since_last >= 5
         or verified_count in (10, 25))
);
alter table public.score_batches enable row level security;
-- Sketch policy: public read of published batches only.
-- create policy "read published batches" on public.score_batches
--   for select to anon, authenticated
--   using (publication_state = 'published');

alter table public.surveys
  add column if not exists batch_id uuid references public.score_batches(id),
  add column if not exists journey_complete boolean not null default false,
  add column if not exists publish_eligible_at timestamptz;

comment on column public.surveys.journey_complete is
  'Stage check-ins stay private until journey end; only then aggregate-eligible.';

-- ---------------------------------------------------------------------
-- 4. Band helpers. Single source of truth, mirrored in frontend logic.
-- ---------------------------------------------------------------------
create or replace function public.score_band(p_score numeric)
returns text language sql immutable as $$
  select case
    when p_score is null then null
    when p_score >= 90 then '90-100'
    when p_score >= 80 then '80-89'
    when p_score >= 70 then '70-79'
    when p_score >= 60 then '60-69'
    when p_score >= 50 then '50-59'
    else 'below 50' end
$$;

create or replace function public.param_band(p_avg_1_to_5 numeric)
returns text language sql immutable as $$
  select case
    when p_avg_1_to_5 is null then 'Unknown yet'
    when p_avg_1_to_5 >= 4.0 then 'Strong'
    when p_avg_1_to_5 >= 3.0 then 'Mixed'
    else 'Weak' end
$$;

-- ---------------------------------------------------------------------
-- 5. Slice suppression.
--    A slice is publishable only if slice >= 10, total >= 25 and the
--    rest of the agent (complementary cell) >= 10. This blocks
--    differencing attacks: total minus one slice must not expose a
--    small identifiable group.
-- ---------------------------------------------------------------------
create or replace function public.slice_publishable(
  p_slice_count int, p_total_count int)
returns boolean language sql immutable as $$
  select p_slice_count >= 10
     and p_total_count >= 25
     and (p_total_count - p_slice_count) >= 10
$$;

-- Sketch view: destination slices that pass suppression. Column names
-- for destination must be confirmed against the live surveys schema
-- before this view is created for real.
-- create view public.agent_destination_slices as
-- select agent_id, destination_country, count(*) as verified_count
-- from public.surveys
-- where status = 'verified' and journey_complete
-- group by agent_id, destination_country
-- having public.slice_publishable(count(*)::int,
--   (select count(*)::int from public.surveys s2
--     where s2.agent_id = surveys.agent_id and s2.status = 'verified'));

-- ---------------------------------------------------------------------
-- 6. Agent themes: delayed and paraphrased, never a verbatim feed.
--    Themes are written by StudyScore from grouped comments, released
--    to the agent only at total >= 15 and mentions >= 5, in the same
--    monthly batch rhythm. Agent reply is per batch, moderated, and
--    is a right of reply, never removal.
-- ---------------------------------------------------------------------
create table if not exists public.agent_themes (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  batch_id uuid references public.score_batches(id),
  theme_text text not null,
  mention_count int not null check (mention_count >= 5),
  agent_total_at_release int not null check (agent_total_at_release >= 15),
  released_at timestamptz,
  agent_reply text,
  agent_reply_moderation text not null default 'pending'
    check (agent_reply_moderation in ('pending','approved','rejected')),
  created_at timestamptz not null default now()
);
alter table public.agent_themes enable row level security;
-- Sketch policies: agent reads own released themes; public reads
-- released themes plus approved reply. Identity never joins here.

-- ---------------------------------------------------------------------
-- 7. Invite-all tool guardrails (agent side).
--    Neutral invitation to a full defined cohort, all or none.
--    The tool may show count sent, never who responded. No sentiment
--    pre-screening, no incentives tied to rating, no selective lists.
-- ---------------------------------------------------------------------
create table if not exists public.invite_cohorts (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null,
  cohort_definition text not null,
  invited_count int not null check (invited_count >= 0),
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
-- Deliberately no per-student response table visible to agents.
-- Response linkage, if kept for anti-gaming, lives in private schema.

-- ---------------------------------------------------------------------
-- 8. Pre-apply checklist (all must pass before this leaves PROPOSED):
--    [ ] Live surveys schema dumped and column names confirmed
--    [ ] Anon column grants audited, identity/free-text unreadable
--    [ ] Legacy rows: consent backfill decided honestly, not assumed
--    [ ] Batch job tested: held, published, rolled_forward paths
--    [ ] Slice suppression tested incl. complementary cell attack
--    [ ] Theme thresholds tested at 14/15 total and 4/5 mentions
--    [ ] Identity deletion job at 24 months or on request, tested
--    [ ] DPDP/IT wording checked by counsel (general info, not advice)
--    [ ] Frontend band logic matches score_band/param_band exactly
-- =====================================================================
