-- CQRI V1 风险指数：服务端预计算结果层（阶段 1）
--
-- 背景：`src/lib/cqri.ts` 的 computeCqri 此前在浏览器里对 10 年原始序列重算
-- （8 条 series_1y + 20 只 ETF 的 etf_prices，约 7 万行 / 约 84 次分页请求）。
-- 现在由 `scripts/cqri/compute.mjs` 在每日同步后计算一次并落库，前端直接读结果：
--
--   cqri_snapshots        每次计算的完整 CqriResult（jsonb，按 as_of 一行）
--   cqri_scores           逐日总分（审计 / 回看，每日运行累积）
--   cqri_indicator_daily  逐日逐指标明细
--   cqri_latest           最新快照视图（前端 useCqriData 一条 SELECT）
--
-- 权限沿用 010：anon / authenticated 只读；写入仅 service_role。
-- 幂等：按 as_of / trade_date upsert，同一数据重复计算覆盖同一行。

-- ---------------------------------------------------------------------------
-- 1. 结果快照（前端直接消费的整包 CqriResult，去掉未渲染的 riskHistory）
-- ---------------------------------------------------------------------------
create table if not exists public.cqri_snapshots (
  as_of date primary key,
  engine_version text not null,
  payload jsonb not null,
  computed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. 每日总分
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 3. 每日逐指标明细
-- ---------------------------------------------------------------------------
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

create index if not exists cqri_indicator_daily_indicator_date_idx
  on public.cqri_indicator_daily (indicator_id, trade_date desc);

-- ---------------------------------------------------------------------------
-- 4. 最新快照视图（前端一条 SELECT）
-- ---------------------------------------------------------------------------
create or replace view public.cqri_latest as
select as_of, engine_version, payload, computed_at
from public.cqri_snapshots
order by as_of desc
limit 1;

-- ---------------------------------------------------------------------------
-- 5. 权限：anon / authenticated 只读；写入仅 service_role
-- ---------------------------------------------------------------------------
alter table public.cqri_snapshots enable row level security;
alter table public.cqri_scores enable row level security;
alter table public.cqri_indicator_daily enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where policyname = 'cqri_snapshots_anon_select') then
    create policy cqri_snapshots_anon_select on public.cqri_snapshots
      for select to anon, authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where policyname = 'cqri_scores_anon_select') then
    create policy cqri_scores_anon_select on public.cqri_scores
      for select to anon, authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where policyname = 'cqri_indicator_daily_anon_select') then
    create policy cqri_indicator_daily_anon_select on public.cqri_indicator_daily
      for select to anon, authenticated using (true);
  end if;
end $$;

grant select on public.cqri_snapshots, public.cqri_scores, public.cqri_indicator_daily, public.cqri_latest
  to anon, authenticated;
revoke insert, update, delete, truncate on public.cqri_snapshots, public.cqri_scores, public.cqri_indicator_daily
  from anon, authenticated;

comment on table public.cqri_snapshots is 'CQRI V1 结果快照（payload = CqriResult，去掉未渲染的 riskHistory）；每次计算按 as_of upsert';
comment on table public.cqri_scores is 'CQRI V1 每日总分（审计 / 回看）';
comment on table public.cqri_indicator_daily is 'CQRI V1 每日逐指标明细';
comment on view public.cqri_latest is 'CQRI V1 最新快照（前端 useCqriData 读取）';