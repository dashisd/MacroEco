-- Destructive by explicit product decision on 2026-11-25.
-- The dashboard never rendered these ratios; remove the legacy table and data.
drop table if exists public.etf_ratio_series;
