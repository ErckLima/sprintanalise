set search_path to sprintanalise;

-- Subtasks (Concepção, Especificação, Codificação, ...) of each sprint demand.
-- baseline_status_* is what the subtask looked like when it was first seen
-- this week (null = subtask created during the week); status_* is the latest
-- poll. Any difference means "work happened inside this demand" even when the
-- demand's own status didn't move.
create table if not exists sprintanalise.week_subtasks (
  id bigint generated always as identity primary key,
  week_id bigint not null references sprintanalise.weeks (id),
  parent_issue_id integer not null,
  subtask_id integer not null,
  subject text,
  tracker_name text,
  baseline_status_id integer,
  baseline_status_name text,
  status_id integer,
  status_name text,
  last_polled_at timestamptz not null default now(),
  unique (week_id, subtask_id)
);

create index if not exists week_subtasks_week_parent on sprintanalise.week_subtasks (week_id, parent_issue_id);

-- Set once the week's subtask baseline exists. Weeks started before this
-- feature get their baseline on the first sync (nothing flagged that time).
alter table sprintanalise.weeks add column if not exists subtasks_baseline_at timestamptz;

alter table sprintanalise.week_subtasks enable row level security;
create policy "public read" on sprintanalise.week_subtasks for select to anon, authenticated using (true);
grant select on sprintanalise.week_subtasks to anon, authenticated;
grant all privileges on sprintanalise.week_subtasks to service_role;

reset search_path;
