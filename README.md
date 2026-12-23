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

The sidebar has four pages. 美国市场 opens 市场追踪. 市场数据 sparkline cards sit at the top (default tag 大盘, then 国债, 信用, 流动性, 市场, 新兴市场, 行业 ETF, 策略 ETF), and the multi-series chart stays underneath with the same four default series. 新兴市场 cards stay empty until those eight ids are ingested. 宏观数据 shows the 最新读数 (latest readings) panel, including rates, inflation, labor, Fed/liquidity and credit; rates and credit therefore appear on both 美国市场 and 宏观数据. 风险指数 renders the CQRI V1 core quantitative risk index across five dimensions and ten indicators (methodology below). 美国利率 renders the daily US Rates HTML reports from `us_rates_reports` with the same collapsible two-week list and download flow. The board catalog is 36 ETFs. Prices (SPY, RSP, QQQ, IWM, sector SPDRs XLK, XLF, XLI, XLE, XLV, XLP, XLU, XBI, XLY, XLC, XLB, XLRE, credit funds HYG, LQD, TLT, SGOV, and style/theme funds SCHD, MTUM, VLUE, QUAL, ARKK, VPU, VHT, VTV, VT, KBE, IGV, VGT, MAGS, DBMF, KMLM, DBC) sit in those 市场数据 tabs and as individual series toggles on the home chart. A ticker with no `etf_prices` close stays off its card; the other tickers in that tab still render. The status chip counts loaded prints over `ETF_TICKERS.length`. Prices are read from `etf_prices`. The legacy `etf_ratio_series` table and its five ratio series were removed. `node scripts/ingest-etf.mjs` upserts about ten years of daily bars (Yahoo adjusted close, Nasdaq OHLC if Yahoo fails); it no longer writes ratios. It does not delete rows that a source omits. `node scripts/ingest-etf.mjs --dry-run` fetches and prints counts without writing.

## Daily sync (automation + MCP)

Daily updates run as a scheduled Codex automation (`MacroEco 每日同步 ETF + 10Y`, cron, daily ~08:00 Asia/Shanghai). The stable way to run that job is one command, `node scripts/orchestrator.mjs --json`, so the FUTU credential is refreshed by the repo instead of by the interactive Codex connector (see "FUTU OAuth 续期" below). Each run an agent pulls the latest daily bars through the FUTU connector and upserts them to Supabase through the Supabase connector:

- `etf_prices` (36 tickers, forward-adjusted, source `futu`); no ETF ratio table
- `series_ohlc` / `series_1y` for market series: `sp500` (`US..SPX`), `nasdaq` (`US..IXIC`), `dji` (`US..DJI`), `vix` (`US..VIX`), `gold_comex` (`US.GCmain`), `wti` (`US.CLmain`), `brent` (`US.BZmain`), and the emerging-market series `usd_jpy`/`n225`/`usd_eur`/`usd_hkd`/`hsi`/`usd_cny`/`csi300`
- `series_1y` for rates, liquidity and credit via `scripts/sync/http.mjs` (`npm run sync:http`): U.S. Treasury par yields (`dgs3m`, `dgs1`, `dgs2`, `dgs10`, `dgs30`), Treasury real yields (`dfii5`, `dfii10`), NY Fed ACM (`acmtp10`), NY Fed SOFR/EFFR, FRED IORB, FRED `t10yie`/`t5yie`, FRED HY/IG OAS, the Fed balance-sheet block `walcl`/`wdtgal`/`rrpontsyd` plus derived `fed_net_liq`, FRED `usd_jpy` (`DEXJPUS`), and derived long-minus-short spreads `t1y3m`, `t2y1y`, `t10y2y`, `t30y10y`, `sofr_iorb`, `sofr_effr` and `hy_ig`
- Cboe/OKX series (`vixeq`, `skew`, `dspx`, `btc`) and `vixeq_vix_ratio`
- `observations` snapshots and the `indicators` metadata

The rate curve is now sourced directly from U.S. Treasury: 3M/1Y/2Y/10Y/30Y par yields and 5Y/10Y par real yields. History starts 2008; daily mode refreshes the current and previous Treasury year, while `node scripts/sync/http.mjs --full` backfills from 2008. 10Y BEI is deliberately unchanged on FRED `T10YIE`. Spreads are always long end minus short end. SOFR/EFFR come from the NY Fed Markets API, ACMTP10 from the NY Fed term-premia workbook, and IORB from FRED's H.15 mirror. FRED currently exposes the ICE BofA HY/IG OAS series only from 2023-11-27 onward, so `hy_oas`/`ig_oas`/`hy_ig` are limited to that available window until an authorized longer-history source is selected. `stoxx50` (no Euro Stoxx 50 cash index) remains outside this pipeline. The FUTU path needs no service-role key, local OpenD, or Python; the `scripts/sync/http.mjs` path reads `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` from `.env`. For manual database administration use `scripts/db-admin.mjs` (`node scripts/db-admin.mjs list|upsert|delete`, with `delete` requiring a dry-run then `--yes`).

### One-shot sync (`npm run sync:all`)

`scripts/orchestrator.mjs` chains the four ingest stages in a fixed order, regardless of how `--only` is written:

```text
rates -> etf -> futu -> observations
```

```bash
npm run auth:futu                                 # one-time browser consent (OAuth 2.1 + PKCE)
npm run sync:all                                  # live write, refreshes the FUTU token itself
npm run sync:all:dry                              # fetch + compute only
node scripts/futu-auth.mjs --status               # token expiry, no secrets printed
node scripts/orchestrator.mjs --only=rates,etf --json
node scripts/orchestrator.mjs --futu-file=tmp/futu.json
```

- `rates` runs `scripts/sync/http.mjs`, `etf` runs `scripts/ingest-etf.mjs`, `futu` runs `scripts/sync/futu-json.mjs` (live mode pulls the 14 market series plus the 36 US ETFs with `autype=1`), and `observations` runs `scripts/sync/observations.mjs`.
- Stage order is fixed; `--only` only filters the set and never reorders it. Unknown stage names fail fast so a typo cannot silently skip a stage.
- `--full` backfills the rates stage from 2008; the other stages keep their normal window.
- `--futu-file=<path>` feeds an MCP-exported FUTU snapshot. Otherwise the `futu` stage pulls live from `FUTU_MCP_URL` (default `https://mcp.futunn.com/mcp`) using either `FUTU_MCP_TOKEN` (override) or the cached OAuth credential, writes `data/futu/latest.json`, and then uses the same normalizer and upserts. The FUTU MCP endpoint authenticates with OAuth 2.1 (authorization code + PKCE S256, dynamic client registration, refresh tokens) and does not issue a static API key: `npm run auth:futu` completes the one-time consent on `http://127.0.0.1:38765/callback` (if that port
  is busy or reserved by the OS, a free loopback port is chosen automatically) and stores `client_id` + refresh token in `data/futu/oauth.json` (git-ignored, mode 0600). Every sync run refreshes the access token when it is within two minutes of expiry, so no manual token maintenance is needed. With no snapshot and no credential the stage reports `skipped` (`no_futu_input`) and the rest of the pipeline still runs; a credential that exists but cannot be refreshed fails the stage instead of silently skipping.
- `--dry-run` fetches and computes but never calls Supabase; `etf`, `futu`, and `observations` also run without a service-role key in that mode.
- A single stage error is isolated: later stages still run, the summary records `error`/`partial`, and the process exits non-zero.
- `--json` prints only the final summary JSON on stdout; all progress logs go to stderr.

### FUTU OAuth 续期、并发保护与自动任务

FUTU 的 MCP 端点不发静态长期 key：access token 只有约 2 小时，refresh token 每次刷新都会轮换。仓库脚本的完整链路是「读缓存 → 快过期就 refresh → 原子写回轮换后的 refresh token → 401 时强制刷新并重试一次」，所以**每天抓取前都必须走刷新流程**，任何「只取一次 token 存起来」的做法第二天必然过期。

- `npm run sync:all` 的 `futu` 阶段会自己续期，并且同时拉 36 只 ETF（`autype=1` 前复权）与 14 条股指/波动/商品/新兴市场序列，写入 `etf_prices`、`series_ohlc`、`series_1y`。因此每日任务只需要执行 `node scripts/orchestrator.mjs --json`（或 `npm run sync:all`），不需要 Codex 的 FUTU 连接器，也不需要粘贴 `FUTU_MCP_TOKEN`。
- 刷新是**单飞**的：`data/futu/oauth.json.lock` 保证同一时刻只有一个进程能兑换 refresh token。并发兑换会被 FUTU 判定为 token 复用并吊销整条 token family（表现为 `invalid_grant: sig is invalid`），锁会等待或复用对方刚刷新好的 token。
- 缓存写入是**原子**的（临时文件 + fsync + rename）。进程在写盘途中被杀不会再留下被截断的 refresh token。
- 若服务端返回 `refresh_token_expires_in`，会记录到 `refresh_token_expires_at`；`npm run auth:futu:status` 会显示 `refresh_token` 是否仍可用以及是否需要重新授权。
- 出现 `invalid_grant` 时脚本会明确提示：refresh token 已被拒绝，无法自动续期，只能重新授权一次 `npm run auth:futu`。这属于服务端状态，不是代码能绕过的。
- Codex 的 FUTU 连接器（`config.toml` 里的 `mcp_servers.futu`）用的是**另一套** token，存在 `~/.codex/secrets/mcp_oauth.age`。它报 `requires OAuth reauthentication` 时执行 `codex mcp login futu`，与 `data/futu/oauth.json` 互不影响。无人值守的每日任务不应依赖它。

排查顺序：

```bash
npm run auth:futu:status                          # 本地缓存状态（不打印密钥）
node scripts/orchestrator.mjs --only=futu --json   # 单跑 FUTU 阶段，看真实报错
npm run auth:futu                                  # 仅在 refresh token 失效时重新授权
codex mcp login futu                               # 仅在 Codex 连接器要求重新认证时
```

Tests and CI: `npm test` runs `node --test` unit tests, and `.github/workflows/ci.yml` runs lint + test + build on every push and PR. `npm run ci` runs the same checks locally.

### CQRI 风险指数 (V1)

The 风险指数 page is the Core Quantitative Risk Index (CQRI): five dimensions, ten indicators, one 0–100 score. Implementation lives in `src/lib/cqri.ts` (pure scoring) and `src/components/CqriPage.tsx` (UI); data loads through `src/hooks/useCqriData.ts` from `series_1y` and `etf_prices`.

Dimensions and weights: 宏观流动性 15% (`t10y2y`, `fed_net_liq`), 信用与融资 25% (`hy_oas`, `sofr_iorb`), 期权微观 25% (`vix_vix3m_ratio`, `vvix`, `skew`), 市场广度 10% (`breadth_200ma`), 量化拥挤 25% (`momentum_crash`, `cta_reversal`).

Scoring: each indicator scores 0–100 from a 5-year rolling window using 70% level percentile and 30% 5-day deterioration percentile (Fed net liquidity and breadth reverse direction). The ten scores weight into a Base Score, then calibrate to the 0–100 bands 0–35 / 36–60 / 61–80 / 81–100. Two nonlinear resonance penalties apply: microstructure (+10 when VIX/VIX3M > 1.05 and momentum or CTA is red) and macro-credit (+12 when HY OAS 10D expansion > 75bps and Fed net liquidity falls > 2.5% w/w). Final CQRI = min(100, calibrated Base + penalties).

UI details: each indicator card draws its own history sparkline with dashed quarter dividers; quarter labels (`25Q1` style, from `buildQuarterMarkers`) are printed under the line, and long series fall back to labelling only year starts. The score card carries a circled “!” at its bottom-left; hovering (or focusing) it reveals the method note covering dimensions, 70/30 weighting, calibration, resonance penalties, risk bands and the V1 proxies.

V1 data constraints, explicitly labelled in the UI:

- **SOFR-IORB proxy**: `sofr_iorb` = FRED SOFR (NY Fed) minus FRED IORB stands in for the 3M SOFR-OIS spread.
- **Breadth proxy**: `breadth_200ma` is the share of 11 sector ETFs above their own 200MA, with RSP/SPY 20D relative momentum as an auxiliary signal. It is not constituent-level S&P 500 breadth.
- **CTA**: cross-asset trend agreement over SPY/TLT/DBC/USDJPY at 20/60/120D plus DBMF drawdown and a 5D Sharpe z-score; KMLM is a DBMF cross-check.
- History below 1 year is dropped; 1–3 years halves the weight; overall completeness under 80% suppresses the score. `macro_reports` is retired (`supabase/migrations/008_drop_macro_reports.sql`); `us_rates_reports` is unaffected.

### CQRI 预计算（服务端结果表）

`computeCqri` 不再每次都在浏览器里重算：`scripts/cqri/compute.mjs` 用 service_role 读 10 年 `series_1y` + `etf_prices`，复用 `src/lib/cqri.ts` 的同一算法，把结果写进 `cqri_snapshots`（整包 `CqriResult` jsonb，按 `as_of` 一行，`payload` 去掉未渲染的 `riskHistory`）、`cqri_scores`（当日总分）和 `cqri_indicator_daily`（当日逐指标明细）；`cqri_latest` 视图给前端一条 SELECT。`src/hooks/useCqriData.ts` 先读快照，`engine_version` 不一致 / 表缺失时回退到原来的浏览器内计算（迁移：`supabase/migrations/011_cqri_scores.sql`）。

```bash
npm run db:migrate        # 应用 011_cqri_scores.sql
npm run compute:cqri      # 计算并落库（--dry-run 只算不写）
npm run verify:cqri       # 表可读 / 快照与本地重算一致 / anon 只读不可写
```

`node scripts/orchestrator.mjs` 的每日同步新增 stage `cqri`（排在 `observations` 之后，`--only=cqri` 可单独跑）。

### US rates daily report (data layer)

The 美国利率 page reads `us_rates_reports` (schema `supabase/migrations/004_us_rates_reports.sql`, one row per `report_date`, anon SELECT only). It shows a collapsible two-week menu that can be hidden so the report takes the full width. Publish a self-contained HTML file with:

```bash
node scripts/publish-us-rates-report.mjs <html-file> <report-date> <title>
```

The script upserts by `report_date` and needs `SUPABASE_SERVICE_ROLE_KEY`. The ChatGPT report reader cron (Tue–Sat, 08:10 JST) is planned separately; until it lands, publish or seed reports through this script.

## A-RARI v2.0 (A 股风险量化指数)

Sidebar entry `#arari` renders the dual-track RAI / MFI dashboard with latest scores, coverage, module breakdown, historical chart, quadrant matrix and per-series coverage table.

Data sources are all free and token-less (中证指数官网、上交所、深交所、东方财富、腾讯行情、中国货币网). The Python collector uses only the standard library plus `pandas`/`numpy` (xlsx is parsed in-house; no `requests`/`openpyxl` needed). Full source notes: [docs/arari-data-sources.md](docs/arari-data-sources.md).

### Frontend

```bash
npm install
npm run dev      # page: #arari
npm run build
```

The page loads `public/data/arari-scores.json` as a baseline and prefers the Supabase `arari_scores` table when it is configured and migrated.

### Backend (collect + score)

```bash
cd scripts
python -m arari.scoring --self-test
# 首次/补历史：沪市 ETF 逐交易日全量回补（约 3400 次请求，较慢）
python -m arari.ingest --dry-run --only indices,dr007,margin,etf,turnover,industries,money --etf-sse-mode full --workers 6
# 日常增量：默认 sample 只抓月末 + 最近 20 个交易日
python -m arari.ingest --dry-run --only indices,dr007,margin,etf,turnover,industries,money --etf-sse-mode sample --workers 6
python -m arari.scoring --dry-run --source cache     # rebuild data/arari/scores + public/data/arari-scores.json
```

Write mode (needs migrated tables and `SUPABASE_SERVICE_ROLE_KEY`):

```bash
python -m arari.ingest --from-cache
python -m arari.scoring
```

### Supabase migration

PostgREST（anon / service_role key）只能读写数据，不能执行 DDL，所以迁移要走直连数据库（或 Supabase 连接器 / CLI）。仓库自带一个不需要安装 Supabase CLI 的执行器：

> 现状： 09_arari 已应用到项目 skmicrenvtejngqbyoqs，版本号 20261217011019（表 rari_series_catalog / rari_series / rari_scores / rari_events 已建好，RLS + anon 只读已生效）。没有直连凭据时，可以直接用 Supabase 连接器（pply_migration）执行 supabase/migrations/*.sql，效果等同，同样会登记到 supabase_migrations.schema_migrations。

```bash
# .env 里先补一行（二者取其一）
# SUPABASE_DB_URL=postgresql://...        # Dashboard -> Project Settings -> Database -> Connection string
# SUPABASE_DB_PASSWORD=<数据库密码>        # 只给密码时按 db.<ref>.supabase.co:5432 直连

npm run db:migrations   # 列出全部迁移及已应用状态
npm run db:migrate      # 应用未执行的迁移（逐个包在事务里）
```

已应用版本记录在 `supabase_migrations.schema_migrations`（与 Supabase CLI 同一张表），所以以后也能直接 `npx supabase db push`，不会重复执行。

迁移后灌数据并校验：

```bash
cd scripts
python -m arari.ingest --from-cache
python -m arari.scoring
cd ..
node scripts/arari-verify.mjs   # 四张表可读 / catalog 条数 / 最新评分 / anon 只读且不可写
```

在迁移之前，页面会回退到静态 JSON 快照并显示迁移提示。

### Objective coverage starts (no back-fill, no synthetic data)

| Series | Actual start |
| --- | --- |
| Indices / CSI industries / M1-M2 | 2010-01-04 / 2010-01-31 |
| SSE ETF shares | 2012-01-04 为最早可用日，单只 ETF 以实际成立/上市日为准（图例逐只标注） |
| SZSE ETF shares | 2026-12-16 (self-built forward) |
| All-A turnover | 2026-12-16 (self-built forward) |
| DR007 (FDR007) | 2017-05-31 |

## A股 ERP 指数（沪深300 / 中证500）

The Equity Risk Premium dashboard for CSI 300 and CSI 500 is embedded inside the existing A-RARI `#arari` page, under the **策略风格与风险赔率** module card. It is a risk-odds observation panel and does not add a new sidebar unit or change the current RAI score weights. Data is built into `public/data/erp-index.json`; the panel reads that static snapshot.

- **沪深300**: `EY_smooth = median(last 12 reported quarterly implied ROE) / daily PB`, `ERP = EY_smooth − China 10Y CGB yield`. Recommended context window: 5 years (1,250 sessions).
- **中证500**: `EY_cycle = mean(last 750 sessions of aggregate earnings) / current total market cap`, `ERP = EY_cycle − China 10Y CGB yield`. Recommended context window: 3 years (750 sessions).
- **Trigger (both)**: `ERP_ZScore = (ERP − EMA500(ERP)) / Std500(ERP)`. `Z > +1.5` is the high-odds observation pool; `Z < −1.5` is the low-odds warning pool.

Build and verify:

```bash
python -m scripts.erp.build_erp --refresh   # fetch official CSI / Legulegu / CGB 10Y extracts and rebuild
python -m scripts.erp.build_erp             # rebuild from data/erp/cache without network
python -m scripts.erp.verify                # formula / trigger / coverage sanity checks
```

Upstream extracts are cached under `data/erp/cache/`: CSI official index closes and daily PE-TTM (`csindex.com.cn`), weekly cap-weighted PE/PB and total market cap (`legulegu.com`), and China 10Y government bond yield (Eastmoney via AkShare). Daily PB and total market cap use the weekly level scaled by daily index price between weekly points; the CSI 300 ROE median uses a 120-day reporting lag to avoid look-ahead. The panel also shows the recommended-window rolling percentile and historical forward-return statistics after trigger episodes.

## “国家队”与托底指纹 · 四只沪深300ETF 净申购观察

A-RARI 的 **“国家队”与托底指纹** 模块卡片内嵌一个独立的观察面板（不改 RAI / MFI 权重与评分），跟踪 510300 / 510330 / 159919 / 510310 四只沪深300ETF 的净申购规模与相对沪深300流通市值的占比：

```text
净申购规模_t        = Σ_i (份额_i,t − 份额_i,t−1) × 收盘价_i,t              （亿元）
占沪深300流通市值_t = 净申购规模_t ÷ 沪深300流通市值_t × 100                （%，图中折为 bp）
四只规模占流通市值_t = Σ_i 份额_i,t × 收盘价_i,t ÷ 沪深300流通市值_t × 100   （%）
```

- 份额：上交所 ETF 规模报表（逐日 STAT_DATE，2012 起）；深交所基金规模日报（区间 xlsx，159919 实际最早 2016-12-20）。
- 收盘：腾讯日线不复权（与东财 fqt=0 一致）；沪深300 用 `sh000300`。
- 沪深300流通市值：东方财富指数快照 `f117` 给出最新成分股流通市值合计；历史以乐咕乐股周度成分股总市值 × 最新流通市值/总市值占比并按沪深300收盘点位折算到日频（估算口径已在面板内标注）。
- 份额折算日（如 510310 于 2024-09-20 份额合并）按折算比例对历史份额复权，避免误算为净申购/赎回。
- 四只 ETF 份额全部有值的交易日才合成合计；缺数据记 NA，不倒填、不插值。数据起点 2016-12-21。

构建（写入 `public/data/national-team-flow.json`）：

```bash
cd scripts
python -m arari.team_flow --refresh   # 抓取/补齐缓存并重建
python -m arari.team_flow --build     # 仅从本地缓存重建
```

## License

GPL-3.0. See [LICENSE](LICENSE).


