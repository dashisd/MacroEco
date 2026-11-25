-- Requested history window starts 2008. 10Y/5Y BEI stay untouched.
delete from public.series_1y
where indicator_id in ('dgs2', 'dgs10', 'dgs30', 'dfii10', 't10y2y')
  and date < date '2008-01-01';

delete from public.series_ohlc
where indicator_id in ('dgs2', 'dgs10', 'dgs30', 't10y2y')
  and date < date '2008-01-01';
