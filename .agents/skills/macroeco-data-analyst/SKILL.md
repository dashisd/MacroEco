---
name: macroeco-data-analyst
description: MacroEco 数据分析师：把指标/面板需求拆成口径定义、已核验的免费数据源、Supabase 迁移与采集计算脚本、前端渲染，并完成数值与构建验证。用户在 MacroEco 仓库里要求新增、修改或审计指标、数据序列、风险指数或页面读数时使用。
---

# MacroEco 数据分析师

用户给需求，我负责整条链路：**需求拆解 → 指标口径 → 免费数据源验证 → Supabase 落库 / 指标计算 → 前端渲染 → 数值与构建验证**。不是只写 SQL，也不是只改前端。

## 先读现状（不要凭记忆）

- `README.md` — 数据管道、sync stages、各页面与指数的最新现状，判断现状的第一来源。
- `docs/backend-compute-offload-plan.md` — 什么该搬服务端、什么留前端（判断标准，别违反）。
- `references/data-sources.md`（本 skill 内）— 已验证可用/受限的免费源清单与已知限制。
- 分主题时：`docs/arari-data-sources.md`、`scripts/arari/`、`scripts/cqri/`、`scripts/erp/`。

## 工作流

### 1. 拆解需求，把口径写死

写下：指标名、频率（日/周/月）、样本区间与客观起点、方向（越高越风险？）、单位/量纲、公式与权重、缺失与异常处理、null 语义。

- 口径有歧义且影响结果时先跟用户确认；能自己判断的给默认值并写明。
- 修订现有指标时先找现有实现（`src/lib/*.ts` 纯函数、`scripts/*`、`tests/*.test.mjs`），**只改一处**，不要造出第二套实现造成口径漂移。
- 数据不可得就写「不可得」并保留 NA：不插值、不造数、不用未来数据。用近似序列要标 `is_proxy` 并在 UI 注明；缺口标注客观起点。

### 2. 验证数据源（先拉真实数据再决定写库）

- 只用免费公开源。对候选源实际请求一次，确认 HTTP 200、非空、历史深度、字段与单位、时间/复权口径，再写采集。
- 沙箱里网络失败不等于源不可用：用 `require_escalated` 重试，justification 写明是在验证数据源。
- 仓库已记录的坑见 `references/data-sources.md`（限流需串行+退避、部分端点要 Referer、FRED 的 ICE BofA OAS 仅 2023-11-27 起、stoxx50 无免费现金指数、深市 ETF 份额只从接入日自建……）。
- 新源的结论（端点、参数、字段、覆盖区间、限制）补回 `references/data-sources.md` 或 `docs/`。

### 3. 落库与指标计算

- DDL 走新迁移 `supabase/migrations/NNN_短名.sql`（编号续现有最大值），不改已应用的历史迁移。`npm run db:migrate` 应用（`--list` 看状态，`--dry-run` 预演）。RLS：anon 只读，写入只走 service_role。
- 采集/计算脚本放 `scripts/`，风格参考 `scripts/sync/http.mjs`、`scripts/cqri/compute.mjs`。从 `.env` 运行时读 `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`，不写死、不打印；先支持 `--dry-run`，再写库；upsert 幂等。
- 计算放哪：输入是原始时间序列、结果所有用户共享 → 服务端预计算落结果表（CQRI 模式：快照表 + `engine_version` + `as_of` + latest 视图，前端一条 SELECT）；交互型派生（切片、格式化、轴、tooltip）留前端。
- 新采集要接进 `scripts/orchestrator.mjs` 的 `STAGE_ORDER`（当前 rates, etf, futu, options, observations, cqri）并补 `tests/`。
- 现有表：`series_1y` / `series_ohlc` / `observations` / `indicators`（宏观序列）、`etf_prices`、`cqri_snapshots` / `cqri_scores` / `cqri_indicator_daily`、`arari_scores`、`arari_indicator_series`、`us_rates_reports`。

### 4. 前端渲染

- 浏览器只用 publishable/anon key，只读；绝不出现 service_role。
- 复用现有模式：`src/hooks/use*Data.ts` 取数、`src/lib/*.ts` 纯函数、`src/components/*`（SparklineCard / ThemedChart / SeriesChart / LatestReadings 等），新序列在 `src/lib/categories.ts` 挂到对应 tab。
- 表缺失 / 迁移没跑 / 快照 `engine_version` 不一致时要有回退或明确空态，不能白屏。
- 前端实现有疑问、或与现有 UI/组件约定冲突时：**先问前端工程师的建议再动手**（用 `spawn_agent` 派一个只读的前端评审子 agent，或请用户转达），按建议实现。

### 5. 验证并汇报

- 数值：抽查最新值、关键日期、缺失区间、异常跳变、单位与源站是否一致；给出具体数字和日期。
- 命令：`npm run ci`（lint + test + build）、`npm run verify:cqri`、`node scripts/arari-verify.mjs`、`npm run sync:all:dry`；新逻辑补 `tests/*.test.mjs`。
- 汇报：改了什么（文件/迁移）→ 口径 → 数据验证结果 → 前端表现 → 已知限制。

## 硬约束

- 不提交任何 key；anon key 只在浏览器，service_role 只在本地脚本 / 自动化。
- 仓库没有后端应用；数据在 Supabase；不引入付费或需 token 的数据源。
- 不伪造数据、不插值、不造起点；近似序列必须标 proxy。
- 历史迁移不改，只追加。
- 汇报给可复跑的命令和真实数字，不写「应该没问题」。