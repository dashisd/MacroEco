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

`data/` holds CSV extracts and SQL batches used to load history. `scripts/` are local ingest helpers (`scripts/seed-demo.mjs`, `scripts/ingest-etf.mjs`, `scripts/sync/http.mjs`). They read `SUPABASE_URL` (or `VITE_SUPABASE_URL`) and `SUPABASE_SERVICE_ROLE_KEY` from the environment at runtime and exit if those are missing. Do not commit those keys. The old `scripts/ingest-dgs10-tnx.mjs` is a deprecation stub that refuses to write.

The sidebar has three pages. 美国市场 opens 市场追踪. 市场数据 sparkline cards sit at the top (default tag 大盘, then 国债, 信用, 流动性, 市场, 新兴市场, 行业 ETF, 策略 ETF), and the multi-series chart stays underneath with the same four default series. 新兴市场 cards stay empty until those eight ids are ingested. 宏观数据 shows the 最新读数 (latest readings) panel, including rates, inflation, labor, Fed/liquidity and credit; rates and credit therefore appear on both 美国市场 and 宏观数据. 宏观报告 renders the daily FICC+C HTML reports from `macro_reports`, showing only the last 14 days and offering an HTML download for each report. The board catalog is 31 ETFs. Prices (SPY, RSP, QQQ, IWM, sector SPDRs XLK, XLF, XLI, XLE, XLV, XLP, XLU, XBI, XLY, XLC, XLB, credit funds HYG, LQD, TLT, SGOV, and style/theme funds SCHD, MTUM, QUAL, ARKK, VPU, VHT, VTV, VT, KBE, IGV, VGT, MAGS) sit in those 市场数据 tabs and as individual series toggles on the home chart. A ticker with no `etf_prices` close stays off its card; the other tickers in that tab still render. The status chip counts loaded prints over `ETF_TICKERS.length`. Prices are read from `etf_prices`. The legacy `etf_ratio_series` table and its five ratio series were removed. `node scripts/ingest-etf.mjs` upserts about five years of daily bars (Yahoo adjusted close, Nasdaq OHLC if Yahoo fails); it no longer writes ratios. It does not delete rows that a source omits. `node scripts/ingest-etf.mjs --dry-run` fetches and prints counts without writing.

## Daily sync (automation + MCP)

Daily updates run as a scheduled Codex automation (`MacroEco 每日同步 ETF + 10Y`, cron, daily ~08:00 Asia/Shanghai). Each run an agent pulls the latest daily bars through the FUTU connector and upserts them to Supabase through the Supabase connector:

- `etf_prices` (31 tickers, forward-adjusted, source `futu`); no ETF ratio table
- `series_ohlc` / `series_1y` for market series: `sp500` (`US..SPX`), `nasdaq` (`US..IXIC`), `dji` (`US..DJI`), `vix` (`US..VIX`), `gold_comex` (`US.GCmain`), `wti` (`US.CLmain`), `brent` (`US.BZmain`), and the emerging-market series `usd_jpy`/`n225`/`usd_eur`/`usd_hkd`/`hsi`/`usd_cny`/`csi300`
- `series_1y` for rates, liquidity and credit via `scripts/sync/http.mjs` (`npm run sync:http`): U.S. Treasury par yields (`dgs3m`, `dgs1`, `dgs2`, `dgs10`, `dgs30`), Treasury real yields (`dfii5`, `dfii10`), NY Fed ACM (`acmtp10`), NY Fed SOFR/EFFR, FRED IORB, FRED `t10yie`/`t5yie`, FRED HY/IG OAS, plus derived long-minus-short spreads `t1y3m`, `t2y1y`, `t10y2y`, `t30y10y`, `sofr_iorb`, `sofr_effr` and `hy_ig`
- Cboe/OKX series (`vixeq`, `skew`, `dspx`, `btc`) and `vixeq_vix_ratio`
- `observations` snapshots and the `indicators` metadata

The rate curve is now sourced directly from U.S. Treasury: 3M/1Y/2Y/10Y/30Y par yields and 5Y/10Y par real yields. History starts 2008; daily mode refreshes the current and previous Treasury year, while `node scripts/sync/http.mjs --full` backfills from 2008. 10Y BEI is deliberately unchanged on FRED `T10YIE`. Spreads are always long end minus short end. SOFR/EFFR come from the NY Fed Markets API, ACMTP10 from the NY Fed term-premia workbook, and IORB from FRED's H.15 mirror. FRED currently exposes the ICE BofA HY/IG OAS series only from 2023-11-27 onward, so `hy_oas`/`ig_oas`/`hy_ig` are limited to that available window until an authorized longer-history source is selected. `stoxx50` (no Euro Stoxx 50 cash index) remains outside this pipeline. The FUTU path needs no service-role key, local OpenD, or Python; the `scripts/sync/http.mjs` path reads `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` from `.env`. For manual database administration use `scripts/db-admin.mjs` (`node scripts/db-admin.mjs list|upsert|delete`, with `delete` requiring a dry-run then `--yes`).

Tests and CI: `npm test` runs `node --test` unit tests, and `.github/workflows/ci.yml` runs lint + test + build on every push and PR. `npm run ci` runs the same checks locally.

### FICC+C daily macro report

A second automation (`FICC+C 每日宏观策略报告`, id `macroeco-ficc-daily`, cron Tue–Sat 06:30 Asia/Shanghai, model `deepseek-flash`) reads the latest Supabase readings, generates a self-contained Chinese HTML report from the FICC+C 2.0 framework, upserts it into `macro_reports` (one row per `report_date`, raw HTML in the `html` column), and prunes reports older than 14 days. The 宏观报告 page reads only the last two weeks from `macro_reports`, renders the selected report in a sandboxed iframe, and downloads it as a standalone `.html` file. Schema: `supabase/migrations/003_ficc_daily_report.sql` (anon SELECT only; service/MCP writes).

## License

GPL-3.0. See [LICENSE](LICENSE).
