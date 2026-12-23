-- A-RARI v2.0 (A 股风险偏好与脆弱性量化评估系统) 数据层
--
-- 三张表分工：
--   arari_series_catalog  指标目录 / 数据口径 / 客观覆盖起点（供前端图例与覆盖率计算）
--   arari_series          原始指标观测值，Point-in-Time 四维时间戳，含 TTL 与质量标记
--   arari_scores          每日双轨评分输出（RAI / MFI + 维度拆解 + 覆盖率 + 状态）
--   arari_events          托底脉冲、份额闭环核验、数据熔断等事件流水
--
-- 纪律：缺失一律 NaN（数据库侧为 NULL），禁止填 0 或 50。全部表 anon/authenticated 只读。

-- ---------------------------------------------------------------------------
-- 1. 指标目录：口径、覆盖起点、刷新方式
-- ---------------------------------------------------------------------------
create table if not exists public.arari_series_catalog (
  series_id text primary key,
  track text not null check (track = any (array['RAI'::text, 'MFI'::text])),
  module text not null check (module = any (array[
    'rai_style'::text,
    'rai_etf'::text,
    'rai_cycle'::text,
    'rai_national_team'::text,
    'rai_liquidity'::text,
    'mfi_leverage'::text,
    'mfi_divergence'::text,
    'mfi_crowding'::text,
    'mfi_tail_risk'::text,
    'mfi_funding_stress'::text
  ])),
  label text not null,
  unit text,
  frequency text not null check (frequency = any (array[
    'daily'::text, 'weekly'::text, 'monthly'::text, 'event'::text
  ])),
  -- official_history: 源站提供完整历史；self_built_forward: 只能从接入日起正向自建
  coverage_mode text not null check (coverage_mode = any (array[
    'official_history'::text, 'self_built_forward'::text
  ])),
  coverage_start date,
  coverage_note text,
  source text,
  is_proxy boolean not null default false,
  badge text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. 指标观测：PIT 四维时间戳 + TTL + 质量
-- ---------------------------------------------------------------------------
create table if not exists public.arari_series (
  series_id text not null references public.arari_series_catalog(series_id),
  module text not null check (module = any (array[
    'rai_style'::text,
    'rai_etf'::text,
    'rai_cycle'::text,
    'rai_national_team'::text,
    'rai_liquidity'::text,
    'mfi_leverage'::text,
    'mfi_divergence'::text,
    'mfi_crowding'::text,
    'mfi_tail_risk'::text,
    'mfi_funding_stress'::text
  ])),
  -- trade_date: 行情交易日期（日频量价类指标）
  trade_date date,
  -- reference_period: 统计报告期（月频宏观、周频地产、季报持仓等）
  reference_period date not null,
  -- published_at: 官方/交易所实际公开披露时间，防泄漏回溯只按此字段过滤
  published_at timestamptz not null,
  -- ingested_at: 脚本抓取落库时间
  ingested_at timestamptz not null default now(),
  value numeric,
  -- polarity 相对本模块得分轴：positive 表示原值越高模块得分越高，inverse 反之
  polarity text not null default 'positive' check (polarity = any (array['positive'::text, 'inverse'::text])),
  ttl_days integer not null check (ttl_days > 0),
  quality_flag text not null default 'single_source' check (quality_flag = any (array[
    'official_confirmed'::text,
    'third_party_cross_checked'::text,
    'single_source'::text,
    'close_only'::text,
    'delayed'::text,
    'stale'::text,
    'missing'::text,
    'proxy'::text
  ])),
  source text,
  source_ref text,
  note text,
  primary key (series_id, reference_period, published_at)
);

create index if not exists arari_series_period_idx on public.arari_series (reference_period);
create index if not exists arari_series_module_period_idx on public.arari_series (module, reference_period);

-- ---------------------------------------------------------------------------
-- 3. 每日评分：双轨 + 维度拆解 + 覆盖率 + 熔断状态
-- ---------------------------------------------------------------------------
create table if not exists public.arari_scores (
  trade_date date primary key,
  computed_at timestamptz not null default now(),
  rai numeric check (rai is null or (rai >= 0 and rai <= 100)),
  mfi numeric check (mfi is null or (mfi >= 0 and mfi <= 100)),
  rai_status text not null check (rai_status = any (array[
    'ok'::text,
    'partial'::text,
    'na_coverage'::text,
    'na_core_breaker'::text
  ])),
  mfi_status text not null check (mfi_status = any (array[
    'ok'::text,
    'partial'::text,
    'na_coverage'::text,
    'na_core_breaker'::text
  ])),
  rai_coverage numeric check (rai_coverage is null or (rai_coverage >= 0 and rai_coverage <= 100)),
  mfi_coverage numeric check (mfi_coverage is null or (mfi_coverage >= 0 and mfi_coverage <= 100)),
  rai_style numeric check (rai_style is null or (rai_style >= 0 and rai_style <= 100)),
  rai_etf numeric check (rai_etf is null or (rai_etf >= 0 and rai_etf <= 100)),
  rai_cycle numeric check (rai_cycle is null or (rai_cycle >= 0 and rai_cycle <= 100)),
  rai_national_team numeric check (rai_national_team is null or (rai_national_team >= 0 and rai_national_team <= 100)),
  rai_liquidity numeric check (rai_liquidity is null or (rai_liquidity >= 0 and rai_liquidity <= 100)),
  mfi_leverage numeric check (mfi_leverage is null or (mfi_leverage >= 0 and mfi_leverage <= 100)),
  mfi_divergence numeric check (mfi_divergence is null or (mfi_divergence >= 0 and mfi_divergence <= 100)),
  mfi_crowding numeric check (mfi_crowding is null or (mfi_crowding >= 0 and mfi_crowding <= 100)),
  mfi_tail_risk numeric check (mfi_tail_risk is null or (mfi_tail_risk >= 0 and mfi_tail_risk <= 100)),
  mfi_funding_stress numeric check (mfi_funding_stress is null or (mfi_funding_stress >= 0 and mfi_funding_stress <= 100)),
  quadrant text not null default 'na' check (quadrant = any (array[
    'red'::text, 'best'::text, 'range'::text, 'release'::text, 'pocket'::text, 'na'::text
  ])),
  rai_missing_modules text[] not null default '{}'::text[],
  mfi_missing_modules text[] not null default '{}'::text[],
  rai_locked boolean not null default false,
  notes text,
  engine_version text not null default 'arari-2.0.0',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- 评分与状态必须自洽：状态为 NA 时不得给出分数
  constraint arari_scores_rai_na_consistency check (
    rai_status not in ('na_coverage', 'na_core_breaker') or rai is null
  ),
  constraint arari_scores_mfi_na_consistency check (
    mfi_status not in ('na_coverage', 'na_core_breaker') or mfi is null
  )
);

create index if not exists arari_scores_trade_date_desc_idx on public.arari_scores (trade_date desc);

-- ---------------------------------------------------------------------------
-- 4. 事件流水：托底脉冲、份额闭环、数据熔断
-- ---------------------------------------------------------------------------
create table if not exists public.arari_events (
  id bigint generated by default as identity primary key,
  event_date date not null,
  event_type text not null check (event_type = any (array[
    'national_team_pulse'::text,
    'etf_share_verified'::text,
    'etf_share_unconfirmed'::text,
    'data_breaker'::text,
    'coverage_na'::text,
    'source_change'::text,
    'other'::text
  ])),
  track text check (track is null or track = any (array['RAI'::text, 'MFI'::text])),
  module text,
  severity smallint not null default 1 check (severity between 1 and 5),
  payload jsonb not null default '{}'::jsonb,
  note text,
  created_at timestamptz not null default now(),
  constraint arari_events_unique_day unique (event_date, event_type, severity, note)
);

create index if not exists arari_events_date_idx on public.arari_events (event_date desc);
create index if not exists arari_events_type_date_idx on public.arari_events (event_type, event_date desc);

-- ---------------------------------------------------------------------------
-- 5. 权限：只读对 anon/authenticated，写入仅 service_role
-- ---------------------------------------------------------------------------
alter table public.arari_series_catalog enable row level security;
alter table public.arari_series enable row level security;
alter table public.arari_scores enable row level security;
alter table public.arari_events enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where policyname = 'arari_series_catalog_anon_select') then
    create policy arari_series_catalog_anon_select on public.arari_series_catalog
      for select to anon, authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where policyname = 'arari_series_anon_select') then
    create policy arari_series_anon_select on public.arari_series
      for select to anon, authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where policyname = 'arari_scores_anon_select') then
    create policy arari_scores_anon_select on public.arari_scores
      for select to anon, authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where policyname = 'arari_events_anon_select') then
    create policy arari_events_anon_select on public.arari_events
      for select to anon, authenticated using (true);
  end if;
end $$;

grant select on public.arari_series_catalog, public.arari_series, public.arari_scores, public.arari_events
  to anon, authenticated;
revoke insert, update, delete on public.arari_series_catalog, public.arari_series, public.arari_scores, public.arari_events
  from anon, authenticated;