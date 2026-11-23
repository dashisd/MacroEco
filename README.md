# MacroEco

US macro short-term dashboard. A React + Vite + TypeScript + Tailwind + ECharts frontend that reads rates, volatility, and market series from Supabase.

There is no backend app in this repo. Data lives in Supabase. The browser uses the publishable anon key only.

## Quick start

```bash
cp .env.example .env
npm install
npm run dev
```

Open the URL Vite prints (default `http://localhost:5173`).

```bash
npm run build
npm run preview
```

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env`. Never put a `service_role` key in the frontend or in git.

## Data and scripts

`data/` holds CSV extracts and SQL batches used to load history. `scripts/` are local ingest helpers (`scripts/seed-demo.mjs`, `scripts/ingest-dgs10-tnx.mjs`, `scripts/ingest-etf.mjs`). They read `SUPABASE_URL` (or `VITE_SUPABASE_URL`) and `SUPABASE_SERVICE_ROLE_KEY` from the environment at runtime and exit if those are missing. Do not commit those keys.

The sidebar has three pages. 美国市场 opens 市场追踪. 市场数据 sparkline cards sit at the top (default tag 大盘, then 国债, 信用, 市场, 新兴市场, 行业 ETF, 策略 ETF), and the multi-series chart stays underneath with the same four default series. 新兴市场 cards stay empty until those eight ids are ingested. 宏观数据 keeps only the 最新读数 (latest readings) panel. 宏观报告 renders the daily FICC+C HTML reports from `macro_reports`, showing only the last 14 days and offering an HTML download for each report. The board catalog is 31 ETFs. Prices (SPY, RSP, QQQ, IWM, sector SPDRs XLK, XLF, XLI, XLE, XLV, XLP, XLU, XBI, XLY, XLC, XLB, credit funds HYG, LQD, TLT, SGOV, and style/theme funds SCHD, MTUM, QUAL, ARKK, VPU, VHT, VTV, VT, KBE, IGV, VGT, MAGS) sit in those 市场数据 tabs and as individual series toggles on the home chart. A ticker with no `etf_prices` close stays off its card; the other tickers in that tab still render. The status chip counts loaded prints over `ETF_TICKERS.length`. The chart does not plot the five total-return ratios. Prices are read from `etf_prices`. `etf_ratio_series` remains in the database for ingest, and the browser does not draw it. The schema is in `supabase/migrations/001_etf_phase1_prices_and_ratios.sql`. The browser never writes those tables. `node scripts/ingest-etf.mjs` upserts about five years of daily bars (Yahoo adjusted close, Nasdaq OHLC if Yahoo fails) and rebuilds the ratios. It does not delete rows that a source omits. `node scripts/ingest-etf.mjs --dry-run` fetches and prints counts without writing.

## Daily sync (automation + MCP)

Daily updates run as a scheduled Codex automation (`MacroEco 每日同步 ETF + 10Y`, cron, daily ~05:30 Asia/Shanghai). Each run an agent pulls the latest daily bars through the FUTU connector and upserts them to Supabase through the Supabase connector:

- `etf_prices` (31 tickers, forward-adjusted, source `futu`) and `etf_ratio_series` (5 total-return ratios)
- `series_ohlc` / `series_1y` for macro/market series: `dgs10` (`US..TNX` ÷10), `dgs30` (`US..TYX` ÷10), `sp500` (`US..SPX`), `nasdaq` (`US..IXIC`), `dji` (`US..DJI`), `vix` (`US..VIX`), `gold_comex` (`US.GCmain`), `wti` (`US.CLmain`), `brent` (`US.BZmain`), and the emerging-market series `usd_jpy`/`n225`/`usd_eur`/`usd_hkd`/`hsi`/`usd_cny`/`csi300`
- `series_ohlc` / `series_1y` for FRED/Cboe/OKX series via `scripts/sync/http.mjs` (`npm run sync:http`): `dgs2` (FRED `DGS2`, freshest day overridden by CNBC US2Y/Tradeweb previous close), `dfii10`, `t10yie`, `t5yie`, `hy_oas`, `ig_oas`, `vixeq`, `skew`, `dspx`, `btc` (OKX), plus derived `t10y2y` (`DGS10`-`DGS2`, latest day from FUTU `dgs10` minus CNBC `dgs2`) and `vixeq_vix_ratio` (`VIXEQ`/`VIX`)
- `observations` for `dgs10` and the `indicators` metadata

FUTU has no 2Y Treasury index, so `dgs2`/`t10y2y` history is sourced from FRED via `scripts/sync/http.mjs`; because FRED `DGS2` publishes a day behind, the script also fetches CNBC US2Y (Tradeweb) and fills the freshest `dgs2` close, then recomputes the latest `t10y2y` from FUTU `dgs10` when both share the same trade date. CNBC only supplies the latest/previous close, so it complements rather than replaces FRED history. `stoxx50` (no Euro Stoxx 50 cash index) and `acmtp10` (NY Fed ACM term premium) remain outside this pipeline. The FUTU path needs no service-role key, local OpenD, or Python; the `scripts/sync/http.mjs` path reads `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` from `.env`. For manual database administration use `scripts/db-admin.mjs` (`node scripts/db-admin.mjs list|upsert|delete`, with `delete` requiring a dry-run then `--yes`). The older `scripts/ingest-etf.mjs` and `scripts/ingest-dgs10-tnx.mjs` remain as service-role based fallback loaders.

Tests and CI: `npm test` runs `node --test` unit tests, and `.github/workflows/ci.yml` runs lint + test + build on every push and PR. `npm run ci` runs the same checks locally.

### FICC+C daily macro report

A second automation (`FICC+C 每日宏观策略报告`, id `macroeco-ficc-daily`, cron Tue–Sat 06:30 Asia/Shanghai, model `deepseek-flash`) reads the latest Supabase readings, generates a self-contained Chinese HTML report from the FICC+C 2.0 framework, upserts it into `macro_reports` (one row per `report_date`, raw HTML in the `html` column), and prunes reports older than 14 days. The 宏观报告 page reads only the last two weeks from `macro_reports`, renders the selected report in a sandboxed iframe, and downloads it as a standalone `.html` file. Schema: `supabase/migrations/003_ficc_daily_report.sql` (anon SELECT only; service/MCP writes).

## License

GPL-3.0. See [LICENSE](LICENSE).
