-- Treasury par/real yields are single daily observations, not intraday OHLC.
-- Keep close for legacy row identity, but clear the synthetic/market OHLC fields
-- so the detail modal falls back to the series_1y line.
update public.series_ohlc
set open = null,
    high = null,
    low = null,
    volume = null
where indicator_id in ('dgs2', 'dgs10', 'dgs30', 't10y2y');
