-- FICC+C daily macro strategy HTML reports.
-- Raw self-contained HTML is stored as text (one row per report date).
-- Anon/authenticated are SELECT-only (frontend renders/downloads); the daily
-- automation writes through the Supabase MCP service path. Keep last 14 days.

create table if not exists public.macro_reports (
  report_date date primary key,
  title text not null,
  html text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.macro_reports enable row level security;

drop policy if exists macro_reports_anon_select on public.macro_reports;
create policy macro_reports_anon_select on public.macro_reports
  for select to anon, authenticated using (true);

grant select on public.macro_reports to anon, authenticated;
revoke insert, update, delete on public.macro_reports from anon, authenticated;
