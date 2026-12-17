-- Score notify-me ("Be the first to know your agent's score").
-- NOT applied live yet; frontend stages honestly until this runs.
create table if not exists public.score_notifications (
  id uuid primary key default gen_random_uuid(),
  agent_name text not null,
  contact text not null,
  source_page text,
  created_at timestamptz not null default now()
);
alter table public.score_notifications enable row level security;
drop policy if exists "public insert score notifications" on public.score_notifications;
create policy "public insert score notifications"
  on public.score_notifications for insert to anon, authenticated
  with check (char_length(agent_name) between 1 and 200
              and char_length(contact) between 5 and 200);
revoke select, update, delete on public.score_notifications from anon, authenticated;
grant insert on public.score_notifications to anon, authenticated;
notify pgrst, 'reload schema';
