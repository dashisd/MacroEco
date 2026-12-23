-- US Rates daily strategy HTML reports (from the ChatGPT daily report task).
-- Raw self-contained HTML is stored as text (one row per report date).
-- Anon/authenticated are SELECT-only (frontend renders/downloads); writes go
-- through the service-role path. Keep last 14 days.

create table if not exists public.us_rates_reports (
  report_date date primary key,
  title text not null,
  html text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.us_rates_reports enable row level security;

drop policy if exists us_rates_reports_anon_select on public.us_rates_reports;
create policy us_rates_reports_anon_select on public.us_rates_reports
  for select to anon, authenticated using (true);

grant select on public.us_rates_reports to anon, authenticated;
revoke insert, update, delete on public.us_rates_reports from anon, authenticated;
