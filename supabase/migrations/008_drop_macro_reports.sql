-- Retire the FICC daily macro report page + storage. The CQRI risk page
-- replaces it in V1. us_rates_reports is intentionally untouched.
drop table if exists public.macro_reports;
