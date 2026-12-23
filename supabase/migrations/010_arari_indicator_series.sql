-- A-RARI v2.0 分项指标实际值序列
--
-- 用途：前端「五维」卡片按指标逐条绘制近 1 年真实计算值曲线，并计算 5D / 20D 变化率。
-- 说明：value 为指标原始计算值（非 0-100 归一化得分）；得分归一化仍由评分引擎完成。
-- 缺失不落行（NaN 不入库），读取侧按缺失显示 NA。

create table if not exists public.arari_indicator_series (
  trade_date date not null,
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
  indicator text not null,
  value numeric,
  -- polarity 相对模块得分轴：positive 表示原值越高得分越高，inverse 反之
  polarity text not null default 'positive' check (polarity = any (array['positive'::text, 'inverse'::text])),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (trade_date, module, indicator)
);

create index if not exists arari_indicator_series_date_idx
  on public.arari_indicator_series (trade_date desc);
create index if not exists arari_indicator_series_module_date_idx
  on public.arari_indicator_series (module, trade_date desc);
create index if not exists arari_indicator_series_indicator_date_idx
  on public.arari_indicator_series (indicator, trade_date desc);

-- 权限：anon/authenticated 只读；写入仅 service_role
alter table public.arari_indicator_series enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where policyname = 'arari_indicator_series_anon_select') then
    create policy arari_indicator_series_anon_select on public.arari_indicator_series
      for select to anon, authenticated using (true);
  end if;
end $$;

grant select on public.arari_indicator_series to anon, authenticated;
revoke insert, update, delete on public.arari_indicator_series from anon, authenticated;

comment on table public.arari_indicator_series is 'A-RARI 分项指标实际值（long format），供前端逐指标曲线与 5D/20D 变化率使用';
