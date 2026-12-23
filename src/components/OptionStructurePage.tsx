import { useMemo, useState } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import { useOptionSeries } from '../hooks/useOptionSeries'
import {
  OPTION_CATEGORIES,
  OPTION_RANGES,
  buildChecklists,
  changePct,
  coverageLabel,
  formatMetricValue,
  lastValue,
  riskLevel,
  toDatedValues,
  type CheckItem,
  type OptionCategory,
  type OptionMetric,
  type SeriesMap,
} from '../lib/options-structure'
import { SERIES_COLORS, SERIES_COLOR_FALLBACK } from '../types/database'

function metricColor(id: string): string {
  if (SERIES_COLORS[id]) return SERIES_COLORS[id]
  const idx = OPTION_CATEGORIES.flatMap((category) => category.metrics).findIndex((m) => m.id === id)
  return SERIES_COLOR_FALLBACK[idx % SERIES_COLOR_FALLBACK.length]
}

/** Keep only the trailing calendar year, anchored to the latest observation. */
function recentYear<T extends { date: string }>(points: T[]): T[] {
  const latest = points[points.length - 1]
  if (!latest) return points
  const end = new Date(`${latest.date}T00:00:00Z`)
  if (Number.isNaN(end.getTime())) return points.slice(-252)
  const start = new Date(end)
  start.setUTCFullYear(start.getUTCFullYear() - 1)
  const cutoff = start.toISOString().slice(0, 10)
  return points.filter((point) => point.date >= cutoff)
}

/** Native SVG sparkline with dashed red threshold lines and warning band. */
function SvgSparkline({ metric, series }: { metric: OptionMetric; series: SeriesMap }) {
  const W = 240
  const H = 56
  const PAD = 4
  const points = useMemo(() => recentYear(toDatedValues(series[metric.id])), [series, metric.id])
  const geometry = useMemo(() => {
    if (points.length < 2) return null
    const values = points.map((point) => point.value)
    const extra = [
      ...metric.thresholds.map((threshold) => threshold.value),
      ...(metric.band ?? []),
    ]
    let min = Math.min(...values, ...extra)
    let max = Math.max(...values, ...extra)
    if (!Number.isFinite(min) || !Number.isFinite(max)) return null
    if (min === max) {
      min -= 1
      max += 1
    }
    const pad = (max - min) * 0.08
    min -= pad
    max += pad
    const x = (i: number) => PAD + (i / (points.length - 1)) * (W - 2 * PAD)
    const y = (v: number) => PAD + (1 - (v - min) / (max - min)) * (H - 2 * PAD)
    const line = points
      .map((point, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(2)} ${y(point.value).toFixed(2)}`)
      .join(' ')
    const area = `${line} L${x(points.length - 1).toFixed(2)} ${(H - PAD).toFixed(2)} L${x(0).toFixed(2)} ${(H - PAD).toFixed(2)} Z`
    return {
      line,
      area,
      last: { x: x(points.length - 1), y: y(points[points.length - 1]!.value) },
      thresholds: metric.thresholds.map((threshold) => ({ ...threshold, y: y(threshold.value) })),
      band:
        metric.band != null
          ? { top: y(Math.max(...metric.band)), bottom: y(Math.min(...metric.band)) }
          : null,
    }
  }, [points, metric])

  const latest = points.length ? points[points.length - 1]! : null
  const breached =
    latest != null &&
    metric.thresholds.some((threshold) =>
      threshold.alert === false
        ? false
        : (threshold.below ?? metric.dangerBelow)
          ? latest.value < threshold.value
          : latest.value > threshold.value,
    )
  const color = breached ? '#f87171' : metricColor(metric.id)
  const gradientId = `spark-${metric.id}`

  if (!geometry) {
    return <div className="flex h-14 items-center text-[11px] text-slate-600">暂无历史序列</div>
  }

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="h-14 w-full"
      role="img"
      aria-label={`${metric.name} 最近一年迷你走势图`}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.35" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {geometry.band ? (
        <rect
          x={0}
          y={geometry.band.top}
          width={W}
          height={Math.max(1, geometry.band.bottom - geometry.band.top)}
          fill="#ef4444"
          fillOpacity="0.08"
        />
      ) : null}
      <path d={geometry.area} fill={`url(#${gradientId})`} />
      <path
        d={geometry.line}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {geometry.thresholds.map((threshold) => (
        <line
          key={threshold.value}
          x1={0}
          x2={W}
          y1={threshold.y}
          y2={threshold.y}
          stroke="#ef4444"
          strokeWidth="1"
          strokeDasharray="4 3"
          strokeOpacity="0.85"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      <circle cx={geometry.last.x} cy={geometry.last.y} r="2.4" fill={color} />
    </svg>
  )
}

function MetricCard({ metric, series }: { metric: OptionMetric; series: SeriesMap }) {
  const latest = lastValue(series[metric.id])
  const momentum = changePct(series[metric.id], 20)
  const up = momentum != null && momentum >= 0
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-slate-700/80 bg-slate-950/60 px-3 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[10px] font-medium uppercase tracking-wide text-slate-500">
            {metric.tag}
          </div>
          <div className="truncate text-sm font-semibold text-slate-50">{metric.name}</div>
        </div>
        {momentum != null ? (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
              up ? 'bg-cyan-500/15 text-cyan-300' : 'bg-rose-500/15 text-rose-300'
            }`}
          >
            20日 {up ? '▲' : '▼'} {up ? '+' : ''}
            {momentum.toFixed(2)}%
          </span>
        ) : null}
      </div>

      <SvgSparkline metric={metric} series={series} />

      <div className="flex items-baseline justify-between gap-2">
        <div className="font-mono text-lg tabular-nums text-slate-50">
          {formatMetricValue(latest?.value ?? null, metric.decimals)}
          <span className="ml-1 font-sans text-[10px] text-slate-500">{metric.unit}</span>
        </div>
        <div className="text-[10px] text-slate-600">{latest?.date ?? 'NA'}</div>
      </div>

      {metric.thresholds.length ? (
        <div className="flex flex-col gap-1 border-t border-slate-800/80 pt-1.5">
          {metric.thresholds.map((threshold) => (
            <div key={threshold.value} className="flex items-start gap-1.5 text-[10px] leading-snug">
              <span className="mt-[3px] inline-block h-0 w-4 shrink-0 border-t border-dashed border-rose-500" />
              <span className="text-rose-300/90">{threshold.explain}</span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="text-[10px] text-slate-600">{coverageLabel(series[metric.id])}</div>
    </div>
  )
}

function buildChartOption(category: OptionCategory, series: SeriesMap, days: number): EChartsOption {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const hasRightAxis = category.metrics.some((metric) => metric.axis === 1)
  const axisName = (axis: 0 | 1) => {
    const seen = category.metrics.filter((metric) => metric.axis === axis)
    const units = [...new Set(seen.map((metric) => metric.unit))]
    return units.join(' / ')
  }
  return {
    animation: false,
    backgroundColor: 'transparent',
    legend: {
      top: 0,
      right: 0,
      itemWidth: 14,
      itemHeight: 2,
      textStyle: { color: '#94a3b8', fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: '#0f172a',
      borderColor: '#334155',
      textStyle: { color: '#e2e8f0', fontSize: 11 },
      valueFormatter: (value) =>
        typeof value === 'number' ? value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : String(value ?? '—'),
    },
    grid: { left: 8, right: 8, top: 30, bottom: 30, containLabel: true },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: '#334155' } },
      axisLabel: { color: '#64748b', fontSize: 10, hideOverlap: true },
      splitLine: { show: false },
    },
    yAxis: [
      {
        type: 'value',
        scale: true,
        name: axisName(0),
        nameTextStyle: { color: '#475569', fontSize: 9, align: 'left' },
        axisLabel: { color: '#64748b', fontSize: 10 },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      ...(hasRightAxis
        ? [
            {
              type: 'value' as const,
              scale: true,
              name: axisName(1),
              nameTextStyle: { color: '#475569', fontSize: 9, align: 'right' as const },
              axisLabel: { color: '#64748b', fontSize: 10 },
              splitLine: { show: false },
            },
          ]
        : []),
    ],
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: 0,
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
        throttle: 40,
      },
      {
        type: 'slider',
        xAxisIndex: 0,
        height: 14,
        bottom: 2,
        borderColor: '#1e293b',
        backgroundColor: 'rgba(15,23,42,0.45)',
        fillerColor: 'rgba(34,211,238,0.14)',
        dataBackground: {
          lineStyle: { color: '#334155', width: 1 },
          areaStyle: { color: 'rgba(51,65,85,0.25)' },
        },
        selectedDataBackground: {
          lineStyle: { color: '#22d3ee', width: 1 },
          areaStyle: { color: 'rgba(34,211,238,0.14)' },
        },
        handleStyle: { color: '#22d3ee', borderColor: '#0891b2' },
        moveHandleStyle: { color: '#22d3ee', opacity: 0.5 },
        textStyle: { color: '#64748b', fontSize: 9 },
        showDetail: false,
        brushSelect: false,
      },
    ],
    series: category.metrics.map((metric) => {
      const color = metricColor(metric.id)
      const data = toDatedValues(series[metric.id])
        .filter((row) => row.date >= cutoff)
        .map((row) => [row.date, row.value])
      return {
        name: metric.name,
        type: 'line' as const,
        yAxisIndex: metric.axis,
        data,
        showSymbol: false,
        sampling: 'lttb' as const,
        lineStyle: { width: 1.6, color },
        itemStyle: { color },
        emphasis: { focus: 'series' as const },
        markLine: metric.thresholds.length
          ? {
              silent: true,
              symbol: 'none',
              lineStyle: { color: '#ef4444', type: 'dashed' as const, width: 1 },
              label: {
                show: true,
                position: 'insideEndTop' as const,
                formatter: '{b}',
                color: '#f87171',
                fontSize: 9,
              },
              data: metric.thresholds.map((threshold) => ({
                yAxis: threshold.value,
                name: `${metric.tag} ${threshold.label}`,
              })),
            }
          : undefined,
        markArea:
          metric.band != null
            ? {
                silent: true,
                itemStyle: { color: 'rgba(239,68,68,0.07)' },
                label: {
                  show: true,
                  position: 'insideTopLeft' as const,
                  formatter: `${metric.tag} 警戒区 ${metric.band[0]}~${metric.band[1]}`,
                  color: 'rgba(248,113,113,0.75)',
                  fontSize: 9,
                },
                data: [[{ yAxis: metric.band[0] }, { yAxis: metric.band[1] }]],
              }
            : undefined,
      }
    }),
  }
}

function StatusChip({ item, tone }: { item: CheckItem; tone: 'risk' | 'reset' }) {
  if (item.met == null) {
    return (
      <span className="shrink-0 rounded-md bg-slate-700/40 px-2 py-1 text-[11px] font-medium text-slate-400">
        数据不足
      </span>
    )
  }
  if (tone === 'risk') {
    return item.met ? (
      <span className="shrink-0 rounded-md bg-rose-500/20 px-2 py-1 text-[11px] font-semibold text-rose-300 ring-1 ring-rose-500/40">
        已触发
      </span>
    ) : (
      <span className="shrink-0 rounded-md bg-slate-700/40 px-2 py-1 text-[11px] font-medium text-slate-400">
        未触发
      </span>
    )
  }
  return item.met ? (
    <span className="shrink-0 rounded-md bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-500/40">
      条件满足
    </span>
  ) : (
    <span className="shrink-0 rounded-md bg-slate-700/40 px-2 py-1 text-[11px] font-medium text-slate-400">
      未触发
    </span>
  )
}

function ChecklistPanel({
  tone,
  title,
  hint,
  items,
}: {
  tone: 'risk' | 'reset'
  title: string
  hint: string
  items: CheckItem[]
}) {
  const met = items.filter((item) => item.met === true).length
  const known = items.filter((item) => item.met != null).length
  const risk = tone === 'risk'
  return (
    <section
      className={`flex flex-col gap-2 rounded-xl border p-3 ${
        risk ? 'border-rose-500/30 bg-rose-950/10' : 'border-emerald-500/25 bg-emerald-950/10'
      }`}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <span className={`h-1.5 w-1.5 rounded-full ${risk ? 'bg-rose-500' : 'bg-emerald-500'}`} />
          <span className={risk ? 'text-rose-200' : 'text-emerald-200'}>{title}</span>
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className="text-slate-500">{hint}</span>
          <span
            className={`rounded-full px-2 py-0.5 font-semibold tabular-nums ${
              risk ? 'bg-rose-500/15 text-rose-300' : 'bg-emerald-500/15 text-emerald-300'
            }`}
          >
            {risk ? '风险触发' : '修复触发'} {met}/{known}
          </span>
        </div>
      </header>
      <ul className="flex flex-col gap-1.5">
        {items.map((item) => (
          <li
            key={item.id}
            className="flex items-start justify-between gap-3 rounded-lg border border-slate-700/60 bg-slate-950/50 px-3 py-2"
          >
            <div className="flex min-w-0 items-start gap-2">
              <span
                className={`mt-[2px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border text-[9px] font-bold ${
                  item.met === true
                    ? risk
                      ? 'border-rose-500 bg-rose-500 text-slate-950'
                      : 'border-emerald-500 bg-emerald-500 text-slate-950'
                    : 'border-slate-600 text-transparent'
                }`}
              >
                {item.met === true ? '✓' : null}
              </span>
              <div className="min-w-0">
                <div className="text-[12px] font-medium leading-snug text-slate-200">{item.title}</div>
                <div className="text-[11px] leading-snug text-slate-500">{item.detail}</div>
              </div>
            </div>
            <StatusChip item={item} tone={tone} />
          </li>
        ))}
      </ul>
    </section>
  )
}

const LEVEL_TONE: Record<string, string> = {
  low: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  mid: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  high: 'bg-orange-500/15 text-orange-300 ring-orange-500/30',
  extreme: 'bg-rose-500/20 text-rose-300 ring-rose-500/40',
}

export function OptionStructurePage() {
  const { series, loading, error, latestDate, reload } = useOptionSeries()
  const [rangeDays, setRangeDays] = useState(365)
  const checklists = useMemo(() => buildChecklists(series), [series])
  // Building an option walks the full 10y series for every metric; it used to
  // run for every category on every render (not memoised).
  const chartOptions = useMemo(() => {
    const map = new Map<string, EChartsOption>()
    for (const category of OPTION_CATEGORIES) {
      map.set(category.id, buildChartOption(category, series, rangeDays))
    }
    return map
  }, [series, rangeDays])
  const level = riskLevel(checklists.risk)
  const riskHit = checklists.risk.filter((item) => item.met === true).length
  const riskKnown = checklists.risk.filter((item) => item.met != null).length
  const resetHit = checklists.reset.filter((item) => item.met === true).length
  const resetKnown = checklists.reset.filter((item) => item.met != null).length
  const available = OPTION_CATEGORIES.flatMap((category) => category.metrics)
    .map((metric) => coverageLabel(series[metric.id]))
    .filter((label) => label !== '暂无数据').length
  const totalMetrics = OPTION_CATEGORIES.reduce((sum, category) => sum + category.metrics.length, 0)

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          <span>读取期权结构数据失败：{error}</span>
          <button
            type="button"
            onClick={reload}
            className="rounded-md bg-rose-500/20 px-2.5 py-1 text-xs font-medium text-rose-100 hover:bg-rose-500/30"
          >
            重试
          </button>
        </div>
      ) : null}

      <section className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-slate-700/70 bg-slate-900/40 px-4 py-3">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] text-slate-500">最新交易日</span>
          <span className="font-mono text-sm text-slate-100">{latestDate ?? '—'}</span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] text-slate-500">数据覆盖</span>
          <span className="font-mono text-sm text-slate-100">
            {available}/{totalMetrics}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500">期权风险等级</span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${LEVEL_TONE[level.tone]}`}
          >
            {level.level}
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] text-slate-500">风险触发</span>
          <span className="font-mono text-sm text-rose-300">
            {riskHit}/{riskKnown}
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] text-slate-500">修复确认</span>
          <span className="font-mono text-sm text-emerald-300">
            {resetHit}/{resetKnown}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-1">
          {OPTION_RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              onClick={() => setRangeDays(range.days)}
              className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                rangeDays === range.days
                  ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/40'
                  : 'text-slate-500 hover:bg-slate-800 hover:text-slate-300'
              }`}
            >
              {range.label}
            </button>
          ))}
        </div>
      </section>

      {loading && !available ? (
        <div className="rounded-xl border border-slate-700/70 bg-slate-900/40 px-4 py-10 text-center text-sm text-slate-400">
          正在加载 10 年期权结构数据…
        </div>
      ) : null}

      {OPTION_CATEGORIES.map((category) => (
        <section key={category.id} className="flex flex-col gap-2">
          <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-[15px] font-semibold text-slate-100">{category.title}</h2>
            <p className="text-[11px] text-slate-500">{category.subtitle}</p>
          </header>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {category.metrics.map((metric) => (
              <MetricCard key={metric.id} metric={metric} series={series} />
            ))}
          </div>
          <div className="rounded-xl border border-slate-700/70 bg-slate-950/50 px-3 pb-2 pt-2">
            <ThemedChart
              key={`${category.id}-${rangeDays}`}
              option={chartOptions.get(category.id)!}
              style={{ height: 240, width: '100%' }}
              opts={{ renderer: 'canvas' }}
              notMerge
            />
          </div>
        </section>
      ))}

      <div className="grid gap-3 xl:grid-cols-2">
        <ChecklistPanel
          tone="risk"
          title="风险升级确认项（向全市场扩散）"
          hint="满足越多，下行加速风险越高"
          items={checklists.risk}
        />
        <ChecklistPanel
          tone="reset"
          title="止跌与 OPEX 重置确认项（反向 VANNA 修复）"
          hint="满足越多，空头回补概率越高"
          items={checklists.reset}
        />
      </div>
    </div>
  )
}
