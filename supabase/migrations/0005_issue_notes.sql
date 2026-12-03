-- Personal notes on Redmine issues. Only a logged-in user (Supabase Auth)
-- sees and writes their own notes; there is no sign-up screen -- users are
-- created by hand in Dashboard -> Authentication -> Users.
create table sprintanalise.issue_notes (
  id bigint generated always as identity primary key,
  author_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  issue_id integer not null,
  body text not null check (length(btrim(body)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index issue_notes_author_issue on sprintanalise.issue_notes (author_id, issue_id, created_at desc);

alter table sprintanalise.issue_notes enable row level security;

create policy "own notes select" on sprintanalise.issue_notes
  for select to authenticated using (author_id = auth.uid());
create policy "own notes insert" on sprintanalise.issue_notes
  for insert to authenticated with check (author_id = auth.uid());
create policy "own notes update" on sprintanalise.issue_notes
  for update to authenticated using (author_id = auth.uid()) with check (author_id = auth.uid());
create policy "own notes delete" on sprintanalise.issue_notes
  for delete to authenticated using (author_id = auth.uid());

-- 0001 granted SELECT on every table to anon; this one is private.
revoke all on sprintanalise.issue_notes from anon;
grant select, insert, update, delete on sprintanalise.issue_notes to authenticated;
grant all privileges on sprintanalise.issue_notes to service_role;
