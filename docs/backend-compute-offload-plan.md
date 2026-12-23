# 前端计算后端化方案
> 状态：**阶段 1 已实现** — `supabase/migrations/011_cqri_scores.sql`、`scripts/cqri/compute.mjs`、`scripts/cqri-verify.mjs`、`useCqriData` 快照路径、orchestrator `cqri` stage、`tests/cqri-compute.test.mjs`。

> 目标：把现在「浏览器每次打开页面都要重算」的派生指标 / 评分搬到 Supabase Postgres 侧（预计算结果表）或服务端完成，前端只读结果、只做展示。
>
> 约束（现状，不要破坏）：仓库没有后端应用；浏览器只用 publishable / anon key（只读 RLS）；写入走 service_role 的本地脚本 / 自动化；DDL 走 `supabase/migrations/*.sql` + `npm run db:migrate`；每天由 `scripts/orchestrator.mjs` 做一次同步。

---

## 1. 现状盘点：前端到底在算什么

| # | 计算任务 | 代码位置 | 每次打开该页的输入量 | 评价 |
|---|---|---|---|---|
| 1 | **CQRI V1 风险指数**：10 指标 → 5 维度 → 5 年分位校准 → 共振加罚 → 5 年历史 | `src/lib/cqri.ts:1103 computeCqri`（1262 行）<br>`src/hooks/useCqriData.ts` | 8 条 `series_1y` × 10 年（≈20k 行）+ 20 只 ETF 的 `etf_prices` × 10 年（≈50k 行）<br>≈ **70k 行 / ≈84 次 PostgREST 分页请求**（`SERIES_PAGE=1000`） | 每次进页都在主线程重算；`tests/cqri` 实测单次 `computeCqri` ≈ 0.5 s（测试机） |
| 2 | 市场追踪 36 个 id 的窗口切片 / 最新值 / 1 年涨跌幅 | `src/hooks/useDashboardData.ts` `fetchSeriesForIds`、`SparklineCard.tsx` | 36 个 id：1 年 ≈9k 行 / 36 次请求；**10 年 ≈90k 行 / ≈108 次请求** | 每次切时间范围全量重拉 |
| 3 | ETF 市场数据：36 只 × 5 年 → `pricesToSeries` / `pricesToOhlc` / `latestObservation` | `src/hooks/useEtfData.ts`、`src/lib/etf.ts` | ≈45k 行 / ≈72 次请求 | 同上 |
| 4 | 期权结构 10 条序列 × 10 年 + `buildChecklists` 阈值判断 | `src/hooks/useOptionSeries.ts`、`src/lib/options-structure.ts` | ≈25k 行 / ≈30 次请求 | 同上 |
| 5 | A-RARI：`arari_scores` 全史 4,120 行 + `arari_indicator_series`（430 天）合并静态快照 | `src/hooks/useArariData.ts` `mergeIndicatorSeries` | scores 4,120 行（5 页）+ indicator 行 | 评分本身已是 Python 预计算（`scripts/arari/scoring.py`），前端只做 merge / slice |
| 6 | ERP 触发统计 `buildTriggerStats` | `src/lib/erp.ts:95`、`ErpModulePanel.tsx` | 静态 1.4 MB JSON（2 个指数 × ~4.4k 点），进页面即 fetch + 重算 | 已在 `scripts/erp/build_erp.py` 预计算，但触发统计仍在浏览器算 |
| 7 | 国家队净申购 | `public/data/national-team-flow.json` 437 KB | 纯读取 | 已预计算（`scripts/arari/team_flow.py`） |

### 共同问题

1. **传输放大**：逐 id 查 `series_1y` / `etf_prices`，且被 PostgREST 的 1000 行上限逼着分页 → 一次页面打开几十次请求、几万行。
2. **重复计算**：每个访客、每次打开都重算同一结果；设备越弱越慢。
3. **口径漂移**：同一类指标有两套实现（A-RARI 在 Python 算、CQRI 只在 TS 算），没有"结果快照"可审计。
4. **不可回溯**：评分历史没有被持久化，无法做 as-of 回看 / 审计。

---

## 2. 目标与边界：什么该搬，什么不该搬

**该搬到服务端 / 数据库：**

- 重派生指标：CQRI 评分（广度 200MA、动量崩溃、CTA 拥挤、5 年分位校准、加罚）
- 聚合类：最新读数（latest reading）、区间涨跌、滚动分位、触发统计
- 需要「跨端一致 + 可审计」的结果快照

**应留在前端（不要搬）：**

- ECharts 几何：`chartAxes.ts` 双轴拆分、显示用下采样、tooltip / 格式化、`buildQuarterMarkers`、颜色
- 交互状态：`enabledSeries`、`rangeDays`、toggle、展开/收起
- 纯 UI 派生：Sparkline 的切片、格式化（O(n) 且与用户交互绑定）

> 判断标准：**输入是原始时间序列、结果可被所有用户共享 → 服务端；输入是「当前选择的范围/交互」、只影响本机 → 前端。**

---

## 3. 备选方案对比

### 方案 A｜预计算落库（推荐）

服务端任务（Node 脚本，复用 `src/lib/cqri.ts`）→ 把结果写进结果表 → 前端一条 SELECT / RPC 读 JSON。

- ✅ 复用现有 TS 实现与 19 个单测，**单一实现**，无 SQL 重写
- ✅ 一次算、所有人读；前端 payload 从「几万行」降到「1 行 jsonb」
- ✅ 结果可审计、可回溯（保留 `engine_version` / `computed_at` / `as_of`）
- ⚠️ 需要新表 + 一个计算 stage；新鲜度取决于刷新时机

### 方案 B｜数据库内计算（SQL 视图 / 物化视图 / RPC 函数）

用 PG 窗口函数算 `percent_rank()`、滚动均值、ratio、latest；`MATERIALIZED VIEW` 存结果；PostgREST 暴露 `rpc/xxx`。

- ✅ 不引入新进程；与数据同源，SQL 可审计
- ⚠️ CQRI 的状态机（`curveRiskSeries`、`curveLamp`）、分段校准（`calibrateScore`）、加罚条件用 SQL 写非常痛苦，等于**双实现**，现有单测全部作废
- ⚠️ 每次查询都扫 10 年数据；量大时要配物化视图
- ✅ **适合轻量聚合**：latest、窗口切片、分位数、涨跌幅

### 方案 C｜Supabase Edge Function（Deno）

把重计算部署成 Edge Function，cron 或按需触发，结果写缓存表。

- ✅ 无需本地脚本；可做成 HTTP API
- ⚠️ 新增运行环境 / 部署 / 日志面（仓库目前无 Supabase CLI 工作流）；Deno 冷启动
- ⚠️ 与本地 orchestrator 的职责重叠

### 方案 D｜构建期 / 定时静态快照（现成先例）

`arari-scores.json` / `erp-index.json` / `national-team-flow.json` 已经是这种模式：Python 算完写 `public/data/*.json`。

- ✅ 零数据库改动；CDN 可缓存
- ⚠️ 更新要重新构建/部署；不适合每日多次刷新；数据来源仍是静态文件

### 方案 E｜不搬计算，只做传输优化 + 缓存（过渡 / 兜底）

RPC 一次返回压缩数组 / jsonb（绕开 1000 行分页）、服务端下采样、IndexedDB/localStorage 缓存 + Web Worker。

- ✅ 改动最小、最快见效
- ⚠️ 计算仍在客户端，移动端仍重；只是"少传一点"

### 结论

| | A 预计算落库 | B DB 内计算 | C Edge Function | D 静态快照 | E 传输优化 |
|---|---|---|---|---|---|
| 复用现有 TS 代码 | ✅ | ❌ | ✅ | 部分 | ✅ |
| 前端零计算 | ✅ | ✅ | ✅ | ✅ | ❌ |
| 改动/风险 | 中 | 高（双实现） | 中 | 低 | 低 |
| 查询成本 | 1 行 | 每次现算/需物化 | 1 行 | 1 文件 | 仍大 |
| 适用 | 重派生指标 | 轻量聚合 | 需要随时可算 API | 低频快照 | 过渡 |

**推荐：A 为主 + B 做轻量聚合 + D 继续用于低频快照 + E 作为降级路径。**

---

## 4. 推荐架构

```
每日同步 (scripts/orchestrator.mjs: rates → etf → futu → options → observations)
        │  service_role 写
        ▼
[CQRI compute stage]  node scripts/cqri/compute.mjs
    读 series_1y / etf_prices（service_role）
    import { computeCqri } from '../../src/lib/cqri.ts'   ← 唯一实现，复用现有单测
        │
        ▼
Postgres 结果层
    cqri_snapshots(as_of, engine_version, payload jsonb)   ← 前端一条 SELECT
    cqri_scores(trade_date, cqri, raw_base, calibrated_base, ...)
    cqri_indicator_daily(trade_date, indicator_id, raw_value, score, lamp, ...)
    view cqri_latest
        │  anon 只读（RLS）
        ▼
前端 useCqriData：先读 snapshot；没有 / 过期 → 回退旧 computeCqri（页面仍可用）
```

另加「读侧聚合」：`api_series_window(p_ids text[], p_since date) returns jsonb` 一条 RPC 替代逐 id 分页。

---

## 5. 分阶段实施

### Phase 1 — CQRI 预计算落库（先做，收益最大）

**1) 迁移 `supabase/migrations/011_cqri_scores.sql`**

```sql
-- CQRI V1 结果快照（前端一条 SELECT 拿整包 CqriResult）
create table if not exists public.cqri_snapshots (
  as_of date primary key,
  engine_version text not null,
  payload jsonb not null,
  computed_at timestamptz not null default now()
);

-- 每日总分（审计 / 回看；每日运行累积一行）
create table if not exists public.cqri_scores (
  trade_date date primary key,
  cqri numeric,
  raw_base numeric,
  calibrated_base numeric,
  base_percentile numeric,
  completeness numeric,
  insufficient boolean not null default false,
  penalty_micro boolean not null default false,
  penalty_macro_credit boolean not null default false,
  penalty_total numeric not null default 0,
  band text,
  engine_version text not null default 'cqri-v1',
  computed_at timestamptz not null default now()
);

-- 每日逐指标明细
create table if not exists public.cqri_indicator_daily (
  trade_date date not null,
  indicator_id text not null,
  dimension text,
  raw_value numeric,
  display_delta numeric,
  level_percentile numeric,
  velocity_percentile numeric,
  score numeric,
  applied_weight numeric,
  normalized_weight numeric,
  lamp text,
  observations integer,
  note text,
  primary key (trade_date, indicator_id)
);

create or replace view public.cqri_latest as
  select as_of, engine_version, payload, computed_at
  from public.cqri_snapshots
  order by as_of desc
  limit 1;

-- 权限：与 010 相同模式（anon 只读，service_role 写）
alter table public.cqri_snapshots enable row level security;
alter table public.cqri_scores enable row level security;
alter table public.cqri_indicator_daily enable row level security;

create policy cqri_snapshots_anon_select on public.cqri_snapshots
  for select to anon, authenticated using (true);
-- （cqri_scores / cqri_indicator_daily 同）

grant select on public.cqri_snapshots, public.cqri_scores, public.cqri_indicator_daily, public.cqri_latest
  to anon, authenticated;
revoke insert, update, delete on public.cqri_snapshots, public.cqri_scores, public.cqri_indicator_daily
  from anon, authenticated;
```

**2) 计算脚本 `scripts/cqri/compute.mjs`**

```js
import { createClient } from '@supabase/supabase-js'
import { computeCqri, CQRI_SERIES_IDS, CQRI_ETF_TICKERS } from '../../src/lib/cqri.ts'
// service_role 读 series_1y（7 条 + usd_jpy，10 年）与 etf_prices（20 只，10 年）
// → 组装 SeriesMap / EtfBarMap → computeCqri → upsert cqri_snapshots + cqri_scores
```

- Node ≥22.18 原生剥离 TS 类型，`import ... from '../../src/lib/cqri.ts'` 直接可用（`tests/cqri.test.mjs` 已这样跑）。
- `--dry-run` / `--date` 支持；upsert 幂等。
- `package.json`: `"compute:cqri": "node scripts/cqri/compute.mjs"`。
- `scripts/orchestrator.mjs` 增加 stage `cqri`（放在 observations 之后，`--only cqri` 可单独跑）。

**3) 前端 `useCqriData`：先读快照，再回退**

```ts
const { data } = await supabase
  .from('cqri_snapshots')
  .select('as_of,engine_version,payload')
  .order('as_of', { ascending: false })
  .limit(1)
  .maybeSingle()
if (data?.payload && data.engine_version === CQRI_ENGINE_VERSION) {
  setResult(data.payload as CqriResult)   // 0 计算
} else {
  // 旧路径：fetchSeriesForId + fetchEtfPricesFor + computeCqri（保留为降级）
}
```

**4) 校验 `scripts/cqri-verify.mjs`**（仿 `scripts/arari-verify.mjs`）

- anon 可读 `cqri_latest`；anon 不可写（403）
- `as_of` == 输入序列最新日期
- 本地 `computeCqri` 重算 vs 库内 snapshot 的 `cqri` 一致（容差 1e-6）

**工作量**：≈1–2 人日（含迁移、脚本、hook、verify、测试）。

### Phase 2 — 读侧聚合（SQL RPC，砍掉分页放大）

```sql
create or replace function public.api_series_window(p_ids text[], p_since date)
returns table (indicator_id text, points jsonb)
language sql stable as $$
  select indicator_id,
         jsonb_agg(jsonb_build_array(date, value) order by date)
  from public.series_1y
  where indicator_id = any(p_ids) and date >= p_since
  group by indicator_id;
$$;
revoke all on function public.api_series_window(text[], date) from public;
grant execute on function public.api_series_window(text[], date) to anon, authenticated;
```

- 前端 `fetchSeriesForIds` 的 for 循环分页 → 一次 `supabase.rpc('api_series_window', { p_ids, p_since })`。
- 可选 `api_series_sampled(p_ids, p_since, p_max_points int)`：`row_number() over (partition by indicator_id order by date)` 等距抽样，10 年只回 ~1k 点。
- 顺带：`v_latest_observations`（`distinct on (indicator_id) ... order by as_of desc`）替代 `observations … limit 500`。

**工作量**：1–2 人日。**收益**：36 个 id → 1 次请求；10 年 90k 行 → 服务端抽样。

### Phase 3 — 其他面板

- **ERP**：`buildTriggerStats` 前移到 `scripts/erp/build_erp.py`，写进 `erp-index.json` 的 `triggerStats` 字段（或 `erp_trigger_stats` 表）；前端删掉 `buildTriggerStats`。≈0.5 人日
- **A-RARI**：已预计算；`mergeIndicatorSeries` 可选换成视图（`arari_indicator_series` 近 430 天，已够用）
- **期权结构**：留前端，或搭 Phase 2 的 RPC 车
- **TeamFlow**：已是静态 JSON，不动

### Phase 4 — 可选：物化视图 + pg_cron

如果想要「不依赖本地脚本」的自动刷新：`refresh materialized view concurrently` + `pg_cron` 定时，或 `pg_net` 调 Edge Function。
（仓库当前是「本地 orchestrator + Codex 每日自动化」驱动，Phase 1 已足够。）

---

## 6. 关键设计细节

### 6.1 表约定

- 主键 + upsert，幂等；`engine_version`（算法版本）、`computed_at`、`as_of`（对应数据日）
- 权限照抄 010：`enable row level security` + `for select to anon, authenticated using (true)` + `grant select` + `revoke insert,update,delete`
- RPC 函数：`security definer set search_path = public`，`revoke all … from public`，只 `grant execute` 给 `anon, authenticated`
- 物化视图没有 RLS：用 view 包一层或仅 grant 控制；只暴露公共数据
- service_role key 只在 `.env` / 本地脚本 / 自动化里，不进前端 bundle

### 6.2 快照 payload 要瘦身

`computeCqri` 的返回里：

- `indicator.history` = 每条指标 `raw.slice(-520)` → 10 × 520 × ≈40 B ≈ **220 KB**
- `indicator.riskHistory` = 全量 risk 序列（页面 `CqriPage` **未使用**）→ 存快照时删掉
- `result.history` = 5 年采样 ≈300 点 ≈ 8 KB

→ 快照 jsonb ≈ 200–300 KB / 1 次请求（现在是 ~70k 行 / 数 MB / 84 次请求）。想更小可只留近 1 年 history 或让前端按需查 `cqri_indicator_daily`。

### 6.3 一致性与降级

- 读快照时校验 `engine_version === 前端常量` 且 `as_of >= 输入序列最新日期`，否则回退客户端计算
- **永远保留 fallback**（与 `useArariData` 的 static fallback 同一模式）：迁移未应用 / 断网时页面不空白
- 建议：`cqri_scores` 每日一行累积；一期只写快照 + 当日行，5 年历史仍由 snapshot 的 `history` 提供

### 6.4 SQL 只做轻量聚合

```sql
-- 例：滚动分位交给窗口函数（不搬 calibrateScore / 状态机这类分段逻辑）
select indicator_id, date,
       percent_rank() over (partition by indicator_id order by value) * 100 as pct
from public.series_1y
where indicator_id = any($1) and date >= $2;
```

---

## 7. 收益粗算

| 页面 | 现在 | Phase 1/2 之后 |
|---|---|---|
| 风险指数 | ≈84 次请求 / ≈70k 行 / 客户端 ~0.5 s 重算 | **1 次请求 / 1 行 jsonb（≈200–300 KB）/ 0 计算** |
| 市场追踪 10 年 | ≈108 次请求 / ≈90k 行 | 1 次 RPC（服务端等距抽样） |
| 市场数据 ETF | ≈72 次请求 / ≈45k 行 | 1 次 RPC |
| 期权结构 | ≈30 次请求 / ≈25k 行 | 1 次 RPC（可选） |

---

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| TS 与 SQL 两套实现漂移 | 唯一实现留在 TS（已有 19 个单测）；SQL 只做搬运，不做重算 |
| 快照过期 | compute stage 固定在 orchestrator 顺序里；verify 检查 `as_of == max(date)`；前端 stale 检测 |
| 迁移未应用 | 前端 fallback；`npm run db:migrations` 可查状态；`cqri-verify.mjs` |
| payload 偏大 | 去 `riskHistory`；必要时拆表按需取 |
| 物化视图刷新锁 | `refresh … concurrently` + 唯一索引 + 低峰跑 |
| 写权限 | 结果表只 service_role 写（沿用既有模式），anon 只 select |

---

## 9. 决策点（需确认）

1. 是否接受「**CQRI 保留 TS 实现、Node 运行 + 落库**」而不是用 SQL 重写？（强烈建议是）
2. 快照 jsonb ~200–300 KB / 次 可接受？
3. 刷新时机：并入每日 orchestrator（推荐）还是 `pg_cron` / Edge Function？
4. 是否顺手把 `series_1y` 读取改成 Phase 2 的 RPC（会动前端查询层）？

