import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import {
  ARARI_QUADRANTS,
  ARARI_TONE_CLASS,
  MFI_DIMENSIONS,
  RAI_DIMENSIONS,
  type ArariDimension,
} from '../lib/arari'
import {
  useArariData,
  type ArariCatalogRow,
  type ArariIndicatorMeta,
  type ArariIndicatorPoint,
  type ArariModuleMeta,
  type ArariPoint,
  type ArariState,
} from '../hooks/useArariData'
import { ErpModulePanel } from './ErpModulePanel'
import { TeamFlowPanel } from './TeamFlowPanel'

const DATA_NOTES = [
  '历史目标起点为 2010 年；每个序列在下方覆盖表中标注实际可得起始日，缺少历史时不倒填、不造数。',
  '宽基 ERP 指数拆分为沪深300与中证500 两张独立卡片，与“策略风格与风险赔率”的观察指标同排展示，仅作风险赔率观察；当前不改变 RAI 评分权重。',
  '深市 ETF 份额按确认口径自 2026-12-16 接入日起正向累积；上证 ETF 为官方交易所份额报表，可回溯至 2012-01-04，图例标注实际覆盖区间。',
  '“国家队”与托底指纹：四只沪深300ETF（510300 / 510330 / 159919 / 510310）净申购观察为独立面板，不改变 RAI 评分权重；深市 159919 官方份额自 2016-12-20 起可得，份额折算日按折算比例复权。',
  '所有指标保留 trade_date、reference_period、published_at、ingested_at 四维时间戳，严格按 published_at <= 计算时点过滤。',
  '缺失值保持 NaN；单模块失效按权重重归一化，原始有效权重低于 70% 时整条轨道输出 NA。',
  '策略风格、ETF 轮动、流动性三个高频核心模块中任意两个失效时，整条 RAI 熔断为 NA，禁止用低频模块替代打分。',
  '政策 NLP 事件分按确认不纳入 V1；V1 仅保留 DR007 等流动性硬指标，OMO 免费源不可得时记 NA。',
]

/**
 * 指标条目说明：按后端指标名精确匹配，仅用于补充该指标的计算口径；
 * 命中时显示在指标行 (!) 提示面板的最上方。
 */
const INDICATOR_NOTES: Record<string, string> = {
  'ETF 5日份额扩张 HHI': '5个红利ETF，5 日滚动份额变化（HHI全扩张=20，仅一只扩张=100）',
}

const DIM_TO_MODULE: Record<string, string> = {
  style: 'rai_style',
  etf: 'rai_etf',
  cycle: 'rai_cycle',
  'national-team': 'rai_national_team',
  liquidity: 'rai_liquidity',
  leverage: 'mfi_leverage',
  divergence: 'mfi_divergence',
  crowding: 'mfi_crowding',
  'tail-risk': 'mfi_tail_risk',
  'funding-stress': 'mfi_funding_stress',
}


function fmt(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

/** 同图叠加对照线的高辨识度配色（主序列固定为 cyan #22d3ee / rose #fb7185） */
const OVERLAY_COLORS = ['#f59e0b', '#a78bfa', '#22c55e']

/** 取序列最后一个有效值 */
function lastValue(series: ArariIndicatorPoint[] | undefined): number | null {
  if (!series?.length) return null
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const v = series[i]?.v
    if (v != null && Number.isFinite(v)) return v
  }
  return null
}

/** 指标卡片的同图叠加对照序列（带固定配色），来自后端 indicator.overlays */
function overlayDefsOf(item: ArariIndicatorMeta) {
  return (item.overlays ?? []).map((ov, idx) => ({
    name: ov.indicator,
    series: ov.series ?? [],
    color: OVERLAY_COLORS[idx % OVERLAY_COLORS.length] ?? '#f59e0b',
  }))
}



function indicatorDelta(series: ArariIndicatorPoint[] | undefined, lag: number): number | null {
  if (!series || series.length <= lag) return null
  const latest = series[series.length - 1]?.v
  const lagged = series[series.length - 1 - lag]?.v
  if (latest == null || lagged == null || !Number.isFinite(latest) || !Number.isFinite(lagged)) return null
  if (Math.abs(lagged) < 1e-9) return null
  return ((latest - lagged) / Math.abs(lagged)) * 100
}

/** Z-score 的变化用 σ 绝对值表示；跨 0 时百分比变化没有经济含义。 */
function indicatorSigmaDelta(series: ArariIndicatorPoint[] | undefined, lag: number): number | null {
  if (!series || series.length <= lag) return null
  const latest = series[series.length - 1]?.v
  const lagged = series[series.length - 1 - lag]?.v
  if (latest == null || lagged == null || !Number.isFinite(latest) || !Number.isFinite(lagged)) return null
  return latest - lagged
}

/** 判断变化方向对这个指标是“好”还是“坏”：RAI 正向上升为好，MFI 正向上升为坏。 */
function deltaGood(value: number | null, track: 'RAI' | 'MFI', polarity: string): boolean | null {
  if (value == null || value === 0) return null
  const risingIsGood = (track === 'RAI') === (polarity !== 'inverse')
  return risingIsGood ? value > 0 : value < 0
}

function fmtDelta(value: number | null, unit: 'pct' | 'sigma' = 'pct'): string {
  if (value == null || !Number.isFinite(value)) return 'NA'
  const abs = Math.abs(value)
  const body = unit === 'sigma' ? abs.toFixed(2) : abs >= 100 ? abs.toFixed(0) : abs.toFixed(1)
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${body}${unit === 'sigma' ? 'σ' : '%'}`
}

function DeltaPill({
  label,
  value,
  good,
  unit = 'pct',
}: {
  label: string
  value: number | null
  good: boolean | null
  unit?: 'pct' | 'sigma'
}) {
  const cls =
    value == null
      ? 'border-slate-700/70 text-slate-500'
      : good == null
        ? 'border-slate-600/70 text-slate-300'
        : good
          ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200'
          : 'border-rose-500/30 bg-rose-500/5 text-rose-200'
  return (
    <span className={'rounded border px-1.5 py-0.5 text-[9px] tabular-nums ' + cls}>
      {label} {fmtDelta(value, unit)}
    </span>
  )
}

function FormulaHint({ children }: { children: ReactNode }) {
  return (
    <span
      className="group relative inline-flex align-middle"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
      }}
    >
      <span
        tabIndex={0}
        className="flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-slate-600 text-[9px] leading-none text-slate-400 transition hover:border-cyan-400 hover:text-cyan-200 focus:outline-none focus-visible:border-cyan-400"
      >
        !
      </span>
      <span className="pointer-events-none invisible absolute right-0 top-5 z-40 w-72 rounded-lg border border-slate-700 bg-slate-950 p-3 text-left text-[10px] font-normal leading-relaxed text-slate-300 opacity-0 shadow-2xl transition group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100">
        {children}
      </span>
    </span>
  )
}

function sliceLastYear(series: ArariIndicatorPoint[] | undefined): ArariIndicatorPoint[] {
  if (!series?.length) return []
  const last = series[series.length - 1]?.d
  if (!last) return []
  const cutoff = new Date(last + 'T00:00:00Z')
  cutoff.setUTCDate(cutoff.getUTCDate() - 365)
  const iso = cutoff.toISOString().slice(0, 10)
  return series.filter((p) => p.d >= iso)
}

/** 缩略图与放大图共用的图表配置，保证两者使用同一份数据与同一套绘制口径。 */
function buildIndicatorChartOption({
  points,
  color,
  threshold,
  compact,
  name,
  overlays,
}: {
  points: ArariIndicatorPoint[]
  color: string
  threshold?: number
  compact: boolean
  name?: string
  overlays?: { name: string; color: string; points: ArariIndicatorPoint[] }[]
}): EChartsOption {
  const values = points.map((p) => p.v)
  const overlayValues = (overlays ?? []).flatMap((o) => o.points.map((p) => p.v))
  const bounds = [...(threshold == null ? values : [...values, -threshold, threshold]), ...overlayValues]
  const min = bounds.length ? Math.min(...bounds) : 0
  const max = bounds.length ? Math.max(...bounds) : 1
  const pad = (max - min) * 0.12 || Math.abs(max) * 0.05 || 1
  return {
    backgroundColor: 'transparent',
    animation: false,
    grid: compact ? { left: 2, right: 2, top: 5, bottom: 5 } : { left: 46, right: 24, top: 30, bottom: 30 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(15,23,42,0.94)',
      borderColor: '#334155',
      textStyle: { color: '#e2e8f0', fontSize: compact ? 10 : 12 },
      valueFormatter: (value: unknown) => (value == null ? 'NA' : Number(value).toFixed(2)),
    },
    xAxis: compact
      ? { type: 'category', show: false, boundaryGap: false, data: points.map((p) => p.d) }
      : {
          type: 'category',
          boundaryGap: false,
          data: points.map((p) => p.d),
          axisLine: { lineStyle: { color: '#334155' } },
          axisTick: { show: false },
          axisLabel: {
            color: '#64748b',
            fontSize: 10,
            hideOverlap: true,
            formatter: (value: unknown) => String(value).slice(5).replace('-', '/'),
          },
        },
    yAxis: compact
      ? { type: 'value', min: min - pad, max: max + pad, show: false, scale: true }
      : {
          type: 'value',
          min: min - pad,
          max: max + pad,
          scale: true,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: '#64748b', fontSize: 10, formatter: (value: unknown) => Number(value).toFixed(1) },
          splitLine: { lineStyle: { color: '#1e293b' } },
        },
    series: [
      {
        name,
        type: 'line',
        data: points.map((p) => p.v),
        showSymbol: points.length <= 2,
        symbolSize: 4,
        connectNulls: false,
        smooth: 0.15,
        lineStyle: { width: compact ? 1.2 : 2, color },
        itemStyle: { color },
        areaStyle: { color: color + (compact ? '1a' : '22') },
        markLine:
          threshold == null
            ? undefined
            : {
                silent: true,
                symbol: 'none',
                label: {
                  show: true,
                  position: 'insideEndTop',
                  distance: 2,
                  color: '#94a3b8',
                  fontSize: compact ? 8 : 10,
                  formatter: (p: { value?: unknown }) => {
                    const v = Number(p.value)
                    return v > 0 ? `+${v}σ` : `−${Math.abs(v)}σ`
                  },
                },
                lineStyle: { color: '#94a3b8', type: 'dashed', width: 1, opacity: 0.75 },
                data: [{ yAxis: threshold }, { yAxis: -threshold }],
              },
      },
      ...(overlays ?? []).map((o) => {
        const byDate = new Map(o.points.map((p) => [p.d, p.v]))
        return {
          name: o.name,
          type: 'line' as const,
          data: points.map((p) => byDate.get(p.d) ?? null),
          showSymbol: false,
          connectNulls: false,
          smooth: 0.15,
          lineStyle: { width: compact ? 1.1 : 1.8, color: o.color },
          itemStyle: { color: o.color },
        }
      }),
    ],
  }
}

function IndicatorSparkline({
  series,
  color,
  threshold,
  expandable,
  overlays,
}: {
  series: ArariIndicatorPoint[] | undefined
  color: string
  threshold?: number
  expandable?: boolean
  overlays?: { name: string; series: ArariIndicatorPoint[]; color: string }[]
}) {
  const points = useMemo(() => sliceLastYear(series), [series])
  const overlayPoints = useMemo(
    () => (overlays ?? []).map((o) => ({ name: o.name, color: o.color, points: sliceLastYear(o.series) })),
    [overlays],
  )
  const option = useMemo(
    () => buildIndicatorChartOption({ points, color, threshold, compact: true, overlays: overlayPoints }),
    [points, color, threshold, overlayPoints],
  )

  if (!points.length) {
    return (
      <div className="mt-1 flex h-[44px] items-center justify-center rounded-md border border-dashed border-slate-800 text-[9px] text-slate-600">
        暂无可用历史 · NA
      </div>
    )
  }

  return (
    <div className="mt-1">
      <ThemedChart option={option} style={{ height: 44 }} notMerge lazyUpdate />
      <div className="flex items-center justify-between text-[9px] tabular-nums text-slate-600">
        <span>{points[0]?.d}</span>
        <span className="text-slate-700">
          近 1 年{threshold == null ? '' : ` Z-score · 虚线 ±${threshold}σ`}
          {overlayPoints.length
            ? ` · 叠加 ${overlayPoints.map((o) => o.name.replace(/ \d+日波动率$/, '')).join(' / ')}`
            : ''}
          {expandable ? ' · 点击放大' : ''}
        </span>
        <span>{points[points.length - 1]?.d}</span>
      </div>
    </div>
  )
}

/** 指标原始值量级差异很大，按量级选小数位。 */
function fmtIndicatorValue(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs >= 1000) return value.toFixed(0)
  if (abs >= 100) return value.toFixed(1)
  if (abs >= 1) return value.toFixed(2)
  return value.toFixed(3)
}

/**
 * 观察指标卡片 —— 与「美股风险指数」的指标卡同款：圆角描边卡片、灯点 + 指标名、
 * 最新读数 + 5D/20D 变化、迷你曲线，点击打开放大曲线弹窗。
 */
function IndicatorCard({
  item,
  track,
  onOpen,
}: {
  item: ArariIndicatorMeta
  track: 'RAI' | 'MFI'
  onOpen: (item: ArariIndicatorMeta, track: 'RAI' | 'MFI') => void
}) {
  const isRai = track === 'RAI'
  const series = item.series ?? []
  const hasSeries = series.length > 0
  const isZScore = item.indicator.includes('Z-score')
  const d5 = isZScore ? indicatorSigmaDelta(series, 5) : indicatorDelta(series, 5)
  const d20 = isZScore ? indicatorSigmaDelta(series, 20) : indicatorDelta(series, 20)
  const deltaUnit = isZScore ? 'sigma' : 'pct'
  const color = hasSeries ? (isRai ? '#22d3ee' : '#fb7185') : '#475569'
  const overlayDefs = useMemo(() => overlayDefsOf(item), [item])
  const latest = lastValue(series)
  const lastDate = series.length ? series[series.length - 1]?.d : null

  return (
    <button
      type="button"
      onClick={() => hasSeries && onOpen(item, track)}
      aria-disabled={!hasSeries}
      className={
        'group flex w-full flex-col gap-2.5 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3.5 text-left transition ' +
        (hasSeries
          ? 'cursor-pointer hover:bg-slate-900/70 hover:ring-1 hover:ring-sky-400/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 '
          : 'cursor-default opacity-80')
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-1.5">
          <span
            className={
              'mt-1.5 h-2 w-2 shrink-0 rounded-full ' +
              (hasSeries ? (isRai ? 'bg-cyan-400' : 'bg-rose-400') : 'bg-slate-600')
            }
          />
          <span className={'min-w-0 text-sm font-semibold leading-snug ' + (hasSeries ? 'text-slate-100' : 'text-slate-500')}>
            {item.indicator}
          </span>
          <FormulaHint>
            {INDICATOR_NOTES[item.indicator] ? (
              <div className="mb-1.5 rounded border border-slate-700/60 bg-slate-900/70 p-1.5 text-slate-300">
                {INDICATOR_NOTES[item.indicator]}
              </div>
            ) : null}
            <div className="font-semibold text-slate-200">指标得分与权重</div>
            <div className={'mt-1 ' + (isRai ? 'text-cyan-200/90' : 'text-rose-200/90')}>
              指标分 = 40% × Δ5 分位 + 40% × Δ20 分位 + 20% × 水位分位
            </div>
            <div className="mt-0.5">252 日滚动窗口，2.5% / 97.5% 缩尾后取百分位。</div>
            <div className="mt-1">
              {item.polarity === 'inverse'
                ? '反向指标：实际值越高，指标分越低。'
                : '正向指标：实际值越高，指标分越高。'}
            </div>
            {isZScore ? (
              <div className="mt-2 rounded border border-slate-700/60 bg-slate-900/70 p-1.5 text-slate-300">
                <div>Sₜ = 创业板指20日收益 − 中证红利20日收益</div>
                <div>Zₜ = (Sₜ − 252日均值) ÷ 252日标准差</div>
                <div className="mt-1 text-slate-400">曲线为 Zₜ；灰色虚线为 ±1 倍标准差阈值。</div>
              </div>
            ) : null}
            <div className="mt-1">模块分 = 可用指标分等权平均；缺失指标直接剔除，不以 0 补值。</div>
            <div className="mt-2 border-t border-slate-700/70 pt-2 text-slate-400">
              {isZScore
                ? '5D / 20D 显示 Z 值相对 5 / 20 个有效观测前的绝对变化（单位 σ），仅作观察，不参与权重计算。'
                : '5D / 20D 显示该指标实际值相对 5 / 20 个有效观测前的变化率，仅作观察，不参与权重计算。'}
            </div>
          </FormulaHint>
        </div>
      </div>

      <div className="text-[11px] text-slate-500">
        {item.polarity === 'inverse' ? '反向指标：实际值越高，指标分越低' : '正向指标：实际值越高，指标分越高'}
      </div>

      <div className="flex items-end justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xl font-semibold tabular-nums text-slate-50">{fmtIndicatorValue(latest)}</div>
          <div className="mt-0.5 text-[11px] text-slate-500">最新读数 · {lastDate ?? '—'}</div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <DeltaPill label="5D" value={d5} good={deltaGood(d5, track, item.polarity)} unit={deltaUnit} />
          <DeltaPill label="20D" value={d20} good={deltaGood(d20, track, item.polarity)} unit={deltaUnit} />
        </div>
      </div>

      <IndicatorSparkline
        series={series}
        color={color}
        threshold={isZScore ? 1 : undefined}
        expandable={hasSeries}
        overlays={overlayDefs}
      />

      <div className="flex items-center justify-between text-[10px] text-slate-600 transition group-hover:text-sky-300">
        <span>{hasSeries ? '点击查看放大曲线' : '暂无可用历史 · NA'}</span>
        {hasSeries ? <span aria-hidden="true">⤢</span> : null}
      </div>
    </button>
  )
}

function IndicatorChartModal({
  item,
  track,
  onClose,
}: {
  item: ArariIndicatorMeta
  track: 'RAI' | 'MFI'
  onClose: () => void
}) {
  const isRai = track === 'RAI'
  const isZScore = item.indicator.includes('Z-score')
  const series = useMemo(() => item.series ?? [], [item.series])
  const color = isRai ? '#22d3ee' : '#fb7185'
  const points = useMemo(() => sliceLastYear(series), [series])
  const overlayDefs = useMemo(() => overlayDefsOf(item), [item])
  const overlayPoints = useMemo(
    () => overlayDefs.map((o) => ({ name: o.name, color: o.color, points: sliceLastYear(o.series) })),
    [overlayDefs],
  )
  const option = useMemo(
    () =>
      buildIndicatorChartOption({
        points,
        color,
        threshold: isZScore ? 1 : undefined,
        compact: false,
        name: item.indicator,
        overlays: overlayPoints,
      }),
    [points, color, isZScore, item.indicator, overlayPoints],
  )
  const latest = series[series.length - 1]
  const d5 = isZScore ? indicatorSigmaDelta(series, 5) : indicatorDelta(series, 5)
  const d20 = isZScore ? indicatorSigmaDelta(series, 20) : indicatorDelta(series, 20)
  const deltaUnit = isZScore ? 'sigma' : 'pct'

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm sm:p-6"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={item.indicator + ' 放大曲线'}
        className="relative w-full max-w-[1100px] overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={
                  'rounded-full px-2 py-0.5 text-[10px] font-medium ' +
                  (isRai
                    ? 'bg-cyan-500/10 text-cyan-200 ring-1 ring-cyan-400/30'
                    : 'bg-rose-500/10 text-rose-200 ring-1 ring-rose-400/30')
                }
              >
                {track}
              </span>
              <h3 className="text-sm font-semibold text-slate-100 sm:text-base">{item.indicator}</h3>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
              <span>最新 {latest?.d ?? '—'}</span>
              <span className="tabular-nums text-slate-300">
                值 {latest?.v == null || !Number.isFinite(latest.v) ? 'NA' : latest.v.toFixed(2)}
              </span>
              <span className="tabular-nums">
                区间 {points[0]?.d ?? '—'} ~ {points[points.length - 1]?.d ?? '—'}
              </span>
            </div>
            {overlayDefs.length ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300">
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-1.5 w-3 rounded-sm" style={{ backgroundColor: color }} />
                  {item.indicator}
                  <span className="tabular-nums text-slate-400">{fmt(lastValue(series), 2)}</span>
                </span>
                {overlayDefs.map((o) => (
                  <span key={o.name} className="flex items-center gap-1.5">
                    <span className="inline-block h-1.5 w-3 rounded-sm" style={{ backgroundColor: o.color }} />
                    {o.name}
                    <span className="tabular-nums text-slate-400">{fmt(lastValue(o.series), 2)}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <DeltaPill label="5D" value={d5} good={deltaGood(d5, track, item.polarity)} unit={deltaUnit} />
            <DeltaPill label="20D" value={d20} good={deltaGood(d20, track, item.polarity)} unit={deltaUnit} />
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭放大图"
              className="flex h-7 w-7 items-center justify-center rounded-full border border-slate-700 text-sm text-slate-400 transition hover:border-slate-500 hover:text-slate-200"
            >
              ×
            </button>
          </div>
        </div>
        <div className="h-[50vh] min-h-[260px] max-h-[480px] px-2 py-2 sm:px-3">
          {points.length ? (
            <ThemedChart option={option} style={{ height: '100%', width: '100%' }} notMerge lazyUpdate />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-600">暂无可用历史 · NA</div>
          )}
        </div>
        <div className="border-t border-slate-800 px-4 py-2 text-[10px] leading-relaxed text-slate-500 sm:px-5">
          {isZScore
            ? '曲线为成长/红利相对强弱 Z-score，取最近 1 年；灰色虚线为 ±1 倍标准差阈值。5D / 20D 为 Z 值绝对变化（单位 σ），仅作观察，不参与权重计算。'
            : overlayDefs.length
              ? `取最近 1 年数据；主曲线为${item.indicator}，同图叠加 ${overlayDefs.map((o) => o.name).join(' / ')}（同一算法：N 日对数收益滚动标准差 × √252 × 100，窗口见名称；仅作对照，不参与打分）。5D / 20D 为主序列相对 5 / 20 个有效观测前的变化率，仅作观察，不参与权重计算。`
              : '取最近 1 年数据；5D / 20D 为该指标实际值相对 5 / 20 个有效观测前的变化率，仅作观察，不参与权重计算。'}
        </div>
      </div>
    </div>
  )
}

function DimensionCard({
  dimension,
  module,
  score,
  availableWeight,
  onOpen,
  extra,
  className,
}: {
  dimension: ArariDimension
  module?: ArariModuleMeta
  score: number | null
  availableWeight: number
  onOpen?: (item: ArariIndicatorMeta, track: 'RAI' | 'MFI') => void
  extra?: ReactNode
  className?: string
}) {
  const isRai = dimension.track === 'RAI'
  const effectiveScore = score ?? module?.latest ?? null
  const rawIndicators: ArariIndicatorMeta[] = module?.indicators?.length
    ? module.indicators
    : dimension.indicators.map((text) => ({ indicator: text, polarity: 'positive', available: false, series: [] }))
  // The old ERP placeholder is superseded by the live ERP panel under this module.
  // 国家队模块的尾盘脉冲 / 权重背离指标不再展示，该卡片只保留四只ETF净申购观察面板。
  const indicators = rawIndicators.filter((item) => {
    if (dimension.id === 'national-team') {
      return !(item.indicator.includes('尾盘脉冲') || item.indicator.includes('权重背离') || item.indicator.includes('份额闭环'))
    }
    if (dimension.id !== 'style') return true
    const legacyErp = item.indicator.startsWith('ERP(') || (item.indicator.includes('PE-TTM') && item.indicator.includes('10Y 国债'))
    return !legacyErp
  })
  const contribution =
    effectiveScore != null && availableWeight > 0
      ? (effectiveScore * dimension.weight) / availableWeight
      : null

  return (
    <article className={'rounded-xl border border-slate-800/90 bg-slate-900/45 p-3.5 ' + (className ?? '')}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={'h-2 w-2 rounded-full ' + (isRai ? 'bg-cyan-400' : 'bg-rose-400')} />
            <h3 className="text-[13px] font-semibold text-slate-200">{dimension.label}</h3>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-500">{dimension.summary}</p>
        </div>
        <div className="shrink-0 text-right">
          <div className="flex items-center justify-end gap-1.5">
            <div
              className={'text-xl font-semibold tabular-nums ' + (effectiveScore == null ? 'text-slate-600' : 'text-slate-100')}
            >
              {fmt(effectiveScore)}
            </div>
            <FormulaHint>
              <div className="font-semibold text-slate-200">模块权重得分</div>
              <div className={'mt-1 ' + (isRai ? 'text-cyan-200/90' : 'text-rose-200/90')}>
                贡献 = 模块分 × 模块权重 ÷ 有效权重合计
              </div>
              <div className="mt-0.5">
                {effectiveScore != null && availableWeight > 0
                  ? `= ${effectiveScore.toFixed(1)} × ${dimension.weight} ÷ ${availableWeight.toFixed(0)} = ${contribution?.toFixed(1)} 分`
                  : '当前模块缺失，贡献记 NA（不按 0 补值）'}
              </div>
              <div className="mt-2 border-t border-slate-700/70 pt-2 text-slate-400">
                模块分 = 可用指标分等权平均；指标分 = 40% × Δ5 分位 + 40% × Δ20 分位 + 20% × 水位分位（252 日缩尾
                2.5% / 97.5% 百分位，反向指标取 100 − 分）。
              </div>
              <div className="mt-1 text-slate-400">
                缺失模块直接剔除并按剩余权重重归一化；有效权重合计低于 70% 时整轨输出 NA。
              </div>
            </FormulaHint>
          </div>
          <div className="mt-0.5 text-[10px] text-slate-500">
            权重 {dimension.weight}% · 贡献 {fmt(contribution)}
          </div>
        </div>
      </div>

      <div className="mt-2 flex items-center gap-2 text-[9px] text-slate-600">
        <span className="shrink-0">模块分</span>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
          <div
            className={'h-full rounded-full ' + (isRai ? 'bg-cyan-400/80' : 'bg-rose-400/80')}
            style={{ width: (effectiveScore == null ? 0 : Math.max(0, Math.min(100, effectiveScore))) + '%' }}
          />
        </div>
        <span className="shrink-0 tabular-nums">{effectiveScore == null ? 'NA' : `${fmt(effectiveScore)} / 100`}</span>
      </div>

      {indicators.length || extra ? (
        <div className="mt-2 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {indicators.map((item) => (
            <IndicatorCard key={item.indicator} item={item} track={isRai ? 'RAI' : 'MFI'} onOpen={onOpen ?? (() => {})} />
          ))}
          {extra}
        </div>
      ) : null}

      <div className="mt-2 border-t border-slate-800/70 pt-2 text-[10px] leading-relaxed text-slate-600">
        {dimension.availability}
      </div>
    </article>
  )
}

function QuadrantMatrix({ latest }: { latest: ArariPoint | null }) {
  const active = latest?.q ?? null
  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/45 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-200">当前象限定位</h2>
          <p className="mt-1 text-[11px] text-slate-500">
            RAI {fmt(latest?.rai)} × MFI {fmt(latest?.mfi)} · {latest?.d ?? '—'}
          </p>
        </div>
        <span className="text-[10px] text-slate-600">高分 RAI = 进攻；高分 MFI = 脆弱</span>
      </div>
      {active === 'na' || active == null ? (
        <p className="mt-3 rounded-lg border border-slate-700 bg-slate-950/40 px-3 py-2 text-[11px] leading-relaxed text-slate-400">
          当前 {latest?.rai != null && latest?.mfi != null ? `(RAI ${fmt(latest.rai)}, MFI ${fmt(latest.mfi)})` : ''} 未落入五象限任一区间（规范阈值间隙），系统不给方向性动作，仅保留双轨读数与模块拆解。
        </p>
      ) : null}
      <div className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {ARARI_QUADRANTS.map((quadrant) => {
          const tone = ARARI_TONE_CLASS[quadrant.tone]
          const isActive = active === quadrant.id
          return (
            <article
              key={quadrant.id}
              className={
                'rounded-xl border p-3.5 ' +
                tone.border +
                ' ' +
                tone.bg +
                (isActive ? ' ring-2 ring-cyan-400/70 ring-offset-2 ring-offset-slate-950' : ' opacity-80')
              }
            >
              <div className="flex items-center justify-between">
                <div className={'text-xs font-semibold ' + tone.text}>{quadrant.label}</div>
                {isActive ? (
                  <span className="rounded-full bg-cyan-500/20 px-2 py-0.5 text-[9px] font-medium text-cyan-100">当前</span>
                ) : null}
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">{quadrant.description}</p>
              <p className="mt-2 text-[11px] leading-relaxed text-slate-300">{quadrant.action}</p>
            </article>
          )
        })}
      </div>
    </section>
  )
}

function coverageBadges(row: ArariCatalogRow) {
  const badges: { text: string; cls: string }[] = []
  if (row.coverageMode === 'self_built_forward') {
    badges.push({ text: '自建', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-200' })
  } else if (row.coverageMode === 'official_history') {
    badges.push({ text: '官方历史', cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200' })
  }
  if (row.isProxy) {
    badges.push({ text: '代理', cls: 'border-violet-500/40 bg-violet-500/10 text-violet-200' })
  }
  return badges
}

const FREQ_LABEL: Record<string, string> = { daily: '日', weekly: '周', monthly: '月', event: '事件' }

const DIM_GROUPS = [...RAI_DIMENSIONS, ...MFI_DIMENSIONS]
const DIM_ORDER = new Map<string, number>()
DIM_GROUPS.forEach((dimension, index) => DIM_ORDER.set(DIM_TO_MODULE[dimension.id] ?? dimension.id, index))

function CatalogTable({ rows }: { rows: ArariCatalogRow[] }) {
  const ordered = useMemo(
    () => [...rows].sort((a, b) => (DIM_ORDER.get(a.module) ?? 999) - (DIM_ORDER.get(b.module) ?? 999)),
    [rows],
  )
  if (!rows.length) {
    return <div className="text-[11px] text-slate-500">暂无指标目录数据。</div>
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-separate border-spacing-y-1 text-left">
        <thead>
          <tr className="text-[10px] text-slate-500">
            <th className="px-2 py-1 font-medium">指标</th>
            <th className="px-2 py-1 font-medium">频率</th>
            <th className="px-2 py-1 font-medium">覆盖方式</th>
            <th className="px-2 py-1 font-medium">实际起点</th>
            <th className="px-2 py-1 font-medium">来源</th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((row) => (
            <tr key={row.seriesId} className="bg-slate-950/40 text-[11px] text-slate-400">
              <td className="rounded-l-lg px-2 py-1.5">
                <div className="text-slate-300">{row.label}</div>
                <div className="text-[10px] text-slate-600">{row.seriesId}</div>
              </td>
              <td className="px-2 py-1.5">{FREQ_LABEL[row.frequency] ?? row.frequency}</td>
              <td className="px-2 py-1.5">
                <div className="flex flex-wrap gap-1">
                  {coverageBadges(row).map((badge) => (
                    <span key={badge.text} className={'rounded border px-1.5 py-0.5 text-[9px] ' + badge.cls}>
                      {badge.text}
                    </span>
                  ))}
                </div>
              </td>
              <td className="px-2 py-1.5 tabular-nums">{row.coverageStart ?? '—'}</td>
              <td className="rounded-r-lg px-2 py-1.5">
                <div className="max-w-[220px] truncate" title={row.note ?? row.source ?? ''}>
                  {row.source ?? '—'}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ArariPage({ data }: { data?: ArariState } = {}) {
  const own = useArariData(!data)
  const { payload, source, loading, error, refresh } = data ?? own
  const latest = payload?.latest ?? null
  const modules = payload?.modules ?? {}
  const history = payload?.history ?? []
  const catalog = payload?.catalog ?? []
  const mfiDims = MFI_DIMENSIONS
  const raiDims = RAI_DIMENSIONS
  const [selectedIndicator, setSelectedIndicator] = useState<{
    item: ArariIndicatorMeta
    track: 'RAI' | 'MFI'
  } | null>(null)
  const openIndicator = useCallback((item: ArariIndicatorMeta, track: 'RAI' | 'MFI') => {
    setSelectedIndicator({ item, track })
  }, [])
  const closeIndicator = useCallback(() => setSelectedIndicator(null), [])

  const moduleScore = (dimension: ArariDimension) =>
    latest?.mod?.[DIM_TO_MODULE[dimension.id] ?? ''] ?? null
  const raiAvailableWeight = raiDims.reduce(
    (sum, d) => sum + (moduleScore(d) != null ? d.weight : 0),
    0,
  )
  const mfiAvailableWeight = mfiDims.reduce(
    (sum, d) => sum + (moduleScore(d) != null ? d.weight : 0),
    0,
  )

  const firstDate = history.find((p) => p.rai != null || p.mfi != null)?.d ?? null

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-cyan-500/15 px-2.5 py-1 text-[10px] font-medium text-cyan-200 ring-1 ring-cyan-400/30">
                A-RARI v2.0
              </span>
              <span className="rounded-full bg-slate-800 px-2.5 py-1 text-[10px] text-slate-400">
                {source === 'supabase' ? 'Supabase 实时' : '静态快照'}
              </span>
              {loading ? <span className="text-[10px] text-slate-500">加载中…</span> : null}
              <button
                type="button"
                onClick={refresh}
                className="rounded-full border border-slate-700 px-2.5 py-1 text-[10px] text-slate-400 transition hover:border-cyan-500/40 hover:text-cyan-200"
              >
                刷新
              </button>
            </div>
            <h2 className="mt-3 text-xl font-semibold tracking-tight text-slate-50">A 股市场风险偏好与脆弱性</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-400">
              双轨独立评分：RAI 衡量资金主动承担不确定性的进攻意愿，MFI 衡量杠杆、背离、拥挤、尾部与流动性形成的结构性脆弱。
            </p>
            <p className="mt-2 text-[11px] text-slate-500">
              最新交易日 {latest?.d ?? '—'} · 有效评分起点 {firstDate ?? '—'} · 引擎 {payload?.engineVersion ?? '—'}
              {payload?.generatedAt ? ' · 生成于 ' + payload.generatedAt.slice(0, 19).replace('T', ' ') : ''}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 text-center">
            <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 px-4 py-2">
              <div className="text-[10px] text-slate-500">RAI 权重</div>
              <div className="mt-0.5 text-xs font-semibold text-cyan-200">30 / 25 / 20 / 15 / 10</div>
            </div>
            <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 px-4 py-2">
              <div className="text-[10px] text-slate-500">MFI 权重</div>
              <div className="mt-0.5 text-xs font-semibold text-rose-200">25 / 25 / 20 / 20 / 10</div>
            </div>
          </div>
        </div>

        {error ? (
          <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200/90">
            {error}
          </div>
        ) : null}
      </section>

      <section>
        <div className="mb-2 flex items-end justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-200">RAI · 五维风险偏好</h2>
            <p className="mt-1 text-[11px] text-slate-500">权重 30 / 25 / 20 / 15 / 10；V1 剔除政策 NLP。</p>
          </div>
          <span className="text-[10px] text-slate-600">日 / 周 / 月频混合</span>
        </div>
        <div className="grid gap-2">
          {raiDims.map((dimension) => (
            <DimensionCard
              key={dimension.id}
              dimension={dimension}
              module={modules[DIM_TO_MODULE[dimension.id] ?? '']}
              score={moduleScore(dimension)}
              availableWeight={raiAvailableWeight}
              onOpen={openIndicator}
              extra={
                dimension.id === 'style' ? (
                  <ErpModulePanel />
                ) : dimension.id === 'national-team' ? (
                  <div className="md:col-span-2 xl:col-span-3">
                    <TeamFlowPanel />
                  </div>
                ) : undefined
              }
            />
          ))}
        </div>
      </section>

      <section>
        <div className="mb-2 flex items-end justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-200">MFI · 五维结构脆弱</h2>
            <p className="mt-1 text-[11px] text-slate-500">权重 25 / 25 / 20 / 20 / 10；高分表示风险积聚。</p>
          </div>
          <span className="text-[10px] text-slate-600">风险方向统一为“越高越脆弱”</span>
        </div>
        <div className="grid gap-2">
          {mfiDims.map((dimension) => (
            <DimensionCard
              key={dimension.id}
              dimension={dimension}
              module={modules[DIM_TO_MODULE[dimension.id] ?? '']}
              score={moduleScore(dimension)}
              availableWeight={mfiAvailableWeight}
              onOpen={openIndicator}
            />
          ))}
        </div>
      </section>

      <QuadrantMatrix latest={latest} />

      <details className="group rounded-2xl border border-slate-800 bg-slate-900/45">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 p-4 [&::-webkit-details-marker]:hidden">
          <div>
            <h2 className="text-sm font-semibold text-slate-200">数据覆盖与客观起点</h2>
            <p className="mt-1 text-[11px] text-slate-500">
              官方历史 / 自建 / 代理 三态标注；起点为真实首个可得日期，缺口记 NA。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[10px] text-slate-500">
            <span>{catalog.length} 条序列</span>
            <span className="transition group-open:rotate-180">▾</span>
          </div>
        </summary>
        <div className="border-t border-slate-800/80 px-4 pb-4 pt-3">
          <CatalogTable rows={catalog} />
        </div>
      </details>

      <section className="rounded-2xl border border-slate-800 bg-slate-900/45 p-4">
        <h2 className="text-sm font-semibold text-slate-200">数据治理与口径说明</h2>
        <ul className="mt-2 grid gap-2 md:grid-cols-2">
          {DATA_NOTES.map((note) => (
            <li
              key={note}
              className="flex gap-2 rounded-lg border border-slate-800/70 bg-slate-950/30 px-3 py-2 text-[11px] leading-relaxed text-slate-400"
            >
              <span className="text-slate-600">•</span>
              <span>{note}</span>
            </li>
          ))}
        </ul>
      </section>

      {selectedIndicator ? (
        <IndicatorChartModal
          item={selectedIndicator.item}
          track={selectedIndicator.track}
          onClose={closeIndicator}
        />
      ) : null}
    </div>
  )
}
