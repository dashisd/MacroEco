-- Allow close-only ETF bars.
--
-- Nasdaq's historical table lags the last completed session. When the quote
-- endpoint confirms a newer settled close we insert a bar with a close price
-- but null OHLC. Those rows must be distinguishable from regular single-source
-- bars, so add 'close_only' to the etf_prices.quality_flag check.

do $$
declare
  con record;
begin
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.etf_prices'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%quality_flag%'
  loop
    execute format('alter table public.etf_prices drop constraint %I', con.conname);
  end loop;
end $$;

alter table public.etf_prices
  add constraint etf_prices_quality_flag_check
  check (quality_flag = any (array[
    'official_confirmed',
    'third_party_cross_checked',
    'single_source',
    'close_only',
    'delayed',
    'stale',
    'missing'
  ]));
