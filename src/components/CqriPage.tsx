import { useCallback, useEffect, useMemo, useState } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import { useCqriData } from '../hooks/useCqriData'
import { useTheme } from '../lib/theme'
import {
  DIMENSION_LABELS,
  type DimensionId,
  type DatedValue,
  type IndicatorLamp,
  type IndicatorResult,
  type RiskLamp,
  buildQuarterMarkers,
  formatDeltaValue,
} from '../lib/cqri'

const LAMP_STYLES: Record<IndicatorLamp, { dot: string; text: string; border: string; label: string }> = {
  normal: { dot: 'bg-emerald-400', text: 'text-emerald-300', border: 'border-emerald-500/30', label: '正常' },
  yellow: { dot: 'bg-amber-400', text: 'text-amber-300', border: 'border-amber-500/40', label: '警戒' },
  red: { dot: 'bg-rose-500', text: 'text-rose-300', border: 'border-rose-500/50', label: '危机' },
}

const BAND_STYLES: Record<RiskLamp, { ring: string; text: string; bg: string; border: string }> = {
  green: { ring: '#34d399', text: 'text-emerald-300', bg: 'bg-emerald-500/10', border: 'border-emerald-500/40' },
  yellow: { ring: '#fbbf24', text: 'text-amber-300', bg: 'bg-amber-500/10', border: 'border-amber-500/40' },
  orange: { ring: '#fb923c', text: 'text-orange-300', bg: 'bg-orange-500/10', border: 'border-orange-500/40' },
  red: { ring: '#f87171', text: 'text-rose-300', bg: 'bg-rose-500/10', border: 'border-rose-500/50' },
}

const BAND_RING_LIGHT: Record<RiskLamp, string> = {
  green: '#059669',
  yellow: '#d97706',
  orange: '#ea580c',
  red: '#dc2626',
}

const SVG_TONES = {
  dark: { red: '#f87171', yellow: '#fbbf24', green: '#34d399', orange: '#fb923c', divider: '#3f4a5f', dividerStrong: '#64748b', track: '#1e293b' },
  light: { red: '#dc2626', yellow: '#d97706', green: '#059669', orange: '#ea580c', divider: '#cbd5e1', dividerStrong: '#94a3b8', track: '#e2e8f0' },
}

const THRESHOLD_LINES: Record<string, { yellow?: number; red?: number; below?: boolean }> = {
  t10y2y: { yellow: 0, red: 0.2 },
  hy_oas: { yellow: 4.5, red: 6 },
  sofr_iorb: { yellow: 0.25, red: 0.5 },
  vix_vix3m_ratio: { yellow: 1, red: 1.15 },
  vvix: { yellow: 110, red: 130 },
  skew: { yellow: 145, red: 155 },
  breadth_200ma: { yellow: 45, red: 25, below: true },
  momentum_crash: { yellow: 18 },
  cta_reversal: { yellow: 80 },
}

function fmt(value: number | null, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

function formatUnitValue(value: number, unit: IndicatorResult['unit']): string {
  if (unit === 'bn') return fmt(value, 0) + ' 十亿美元'
  if (unit === 'pp') return (value * 100).toFixed(0) + ' bps'
  if (unit === 'ratio') return value.toFixed(3)
  if (unit === '%') return value.toFixed(2) + '%'
  if (unit === 'pts') return value.toFixed(1) + ' pts'
  return value.toFixed(1)
}

function formatValue(indicator: IndicatorResult): string {
  const value = indicator.rawValue
  if (value == null || !Number.isFinite(value)) return '—'
  return formatUnitValue(value, indicator.unit)
}

/** 坐标轴刻度的紧凑格式。 */
function formatAxisValue(value: number, unit: IndicatorResult['unit']): string {
  if (unit === 'pp') return Math.round(value * 100) + 'bp'
  if (unit === 'ratio') return value.toFixed(2)
  if (unit === '%') return value.toFixed(1) + '%'
  if (unit === 'bn') return value.toFixed(0)
  return value.toFixed(1)
}

function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')'
}

function formatDelta(indicator: IndicatorResult): string {
  return formatDeltaValue(indicator.displayDelta, indicator.deltaUnit)
}

function Sparkline({ indicator }: { indicator: IndicatorResult }) {
  const { theme } = useTheme()
  const tone = SVG_TONES[theme]
  const width = 260
  const height = 64
  const pad = 6
  const geometry = useMemo(() => {
    const points = indicator.history
    if (points.length < 2) return null
    const values = points.map((point) => point.value)
    const lines = THRESHOLD_LINES[indicator.id]
    const extra = [lines?.yellow, lines?.red].filter((v): v is number => v != null)
    let min = Math.min(...values, ...extra)
    let max = Math.max(...values, ...extra)
    if (!Number.isFinite(min) || !Number.isFinite(max)) return null
    if (min === max) {
      min -= 1
      max += 1
    }
    const margin = (max - min) * 0.08
    min -= margin
    max += margin
    const x = (index: number) => pad + (index / (points.length - 1)) * (width - pad * 2)
    const y = (value: number) => pad + (1 - (value - min) / (max - min)) * (height - pad * 2)
    const path = points
      .map((point, index) => (index === 0 ? 'M' : 'L') + x(index).toFixed(1) + ' ' + y(point.value).toFixed(1))
      .join(' ')
    // Quarter dividers: label every quarter while they fit, otherwise only year starts.
    const quarters = buildQuarterMarkers(points)
    const dividers = quarters.length <= 14 ? quarters : quarters.filter((marker) => marker.isYearStart)
    const ticks: { pct: number; label: string }[] = []
    for (const marker of dividers) {
      const pct = (x(marker.index) / width) * 100
      const previous = ticks[ticks.length - 1]
      if (previous && pct - previous.pct < 9.5) continue
      ticks.push({ pct, label: marker.label })
    }
    return {
      path,
      lastX: x(points.length - 1),
      lastY: y(values[values.length - 1]!),
      thresholds: extra.map((value) => ({ value, y: y(value), red: value === lines?.red })),
      dividers: dividers.map((marker) => ({ x: x(marker.index), yearStart: marker.isYearStart })),
      ticks,
    }
  }, [indicator])

  if (!geometry) {
    return <div className="flex h-16 items-center text-[11px] text-slate-600">历史样本不足</div>
  }
  const stroke =
    indicator.lamp === 'red' ? tone.red : indicator.lamp === 'yellow' ? tone.yellow : tone.green
  return (
    <div>
      <svg viewBox={'0 0 ' + width + ' ' + height} preserveAspectRatio="none" className="h-16 w-full" role="img">
        {geometry.dividers.map((divider, index) => (
          <line
            key={'q' + index}
            x1={divider.x}
            x2={divider.x}
            y1={0}
            y2={height}
            stroke={divider.yearStart ? tone.dividerStrong : tone.divider}
            strokeOpacity={divider.yearStart ? 0.7 : 0.45}
            strokeDasharray="2 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {geometry.thresholds.map((threshold) => (
          <line
            key={threshold.value}
            x1={0}
            x2={width}
            y1={threshold.y}
            y2={threshold.y}
            stroke={threshold.red ? tone.red : tone.yellow}
            strokeOpacity={0.7}
            strokeDasharray="4 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        <path d={geometry.path} fill="none" stroke={stroke} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
        <circle cx={geometry.lastX} cy={geometry.lastY} r={2.6} fill={stroke} />
      </svg>
      {geometry.ticks.length ? (
        <div className="relative mt-0.5 h-3 text-[9px] leading-3 tabular-nums text-slate-500">
          {geometry.ticks.map((tick) => (
            <span
              key={tick.label}
              className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
              style={{ left: Math.min(96, Math.max(4, tick.pct)) + '%' }}
            >
              {tick.label}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function IndicatorCard({ indicator, onSelect }: { indicator: IndicatorResult; onSelect: () => void }) {
  const lamp = LAMP_STYLES[indicator.lamp]
  const level = indicator.levelPercentile
  const velocity = indicator.velocityPercentile
  return (
    <button
      type="button"
      onClick={onSelect}
      className={
        'group flex w-full cursor-pointer flex-col gap-3 rounded-xl border bg-slate-950/60 p-3.5 text-left transition hover:bg-slate-900/70 hover:ring-1 hover:ring-sky-400/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 ' +
        lamp.border
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={'h-2 w-2 rounded-full ' + lamp.dot} />
            <span className="truncate text-sm font-semibold text-slate-100">{indicator.name}</span>
          </div>
          <div className="mt-1 truncate text-[11px] text-slate-500">{indicator.source}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[10px] uppercase tracking-wide text-slate-500">权重</div>
          <div className="text-xs font-semibold text-slate-300">
            {(indicator.normalizedWeight * 100).toFixed(1)}%
          </div>
        </div>
      </div>

      <div className="flex items-end justify-between gap-2">
        <div>
          <div className="text-xl font-semibold tabular-nums text-slate-50">{formatValue(indicator)}</div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {indicator.deltaLabel} <span className={lamp.text}>{formatDelta(indicator)}</span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 px-2.5 py-1 text-right">
          <div className="text-[9px] uppercase tracking-wide text-slate-500">S 分</div>
          <div className="text-base font-semibold tabular-nums text-slate-100">{fmt(indicator.score, 0)}</div>
        </div>
      </div>

      <Sparkline indicator={indicator} />

      <div className="grid grid-cols-2 gap-2 text-[10px] text-slate-500">
        <div>
          水位分位 <span className="text-slate-300">{fmt(level, 0)}</span>
        </div>
        <div>
          速度分位 <span className="text-slate-300">{fmt(velocity, 0)}</span>
        </div>
      </div>

      <div className="space-y-1 border-t border-slate-800/80 pt-2 text-[10px] leading-relaxed">
        <div className="flex gap-2">
          <span className="w-8 shrink-0 text-amber-400">黄灯</span>
          <span className="text-slate-400">{indicator.thresholds.yellow}</span>
        </div>
        <div className="flex gap-2">
          <span className="w-8 shrink-0 text-rose-400">红灯</span>
          <span className="text-slate-400">{indicator.thresholds.red}</span>
        </div>
      </div>

      {indicator.proxy ? (
        <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[10px] leading-relaxed text-sky-300">
          {indicator.proxy}
        </div>
      ) : null}

      {indicator.note ? <div className="text-[10px] leading-relaxed text-slate-500">{indicator.note}</div> : null}
      <div className="flex items-center justify-between text-[10px] text-slate-600 transition group-hover:text-sky-300">
        <span>点击查看放大曲线</span>
        <span aria-hidden="true">⤢</span>
      </div>
    </button>
  )
}

function ScoreRing({ score, band }: { score: number | null; band: ReturnType<typeof import('../lib/cqri').riskBand> }) {
  const { theme } = useTheme()
  const style = BAND_STYLES[band.level]
  const ring = theme === 'light' ? (BAND_RING_LIGHT[band.level] ?? style.ring) : style.ring
  const track = theme === 'light' ? '#e2e8f0' : '#1e293b'
  const pct = score == null ? 0 : Math.max(0, Math.min(100, score))
  const radius = 56
  const circumference = 2 * Math.PI * radius
  return (
    <div className="relative h-36 w-36 shrink-0">
      <svg viewBox="0 0 136 136" className="h-full w-full -rotate-90">
        <circle cx="68" cy="68" r={radius} fill="none" stroke={track} strokeWidth="10" />
        <circle
          cx="68"
          cy="68"
          r={radius}
          fill="none"
          stroke={ring}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - pct / 100)}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <div className="text-3xl font-bold tabular-nums text-slate-50">{score == null ? '—' : score.toFixed(1)}</div>
        <div className="text-[10px] uppercase tracking-widest text-slate-500">CQRI</div>
      </div>
    </div>
  )
}

type DetailRange = '3m' | '6m' | '1y' | 'all'

const DETAIL_RANGES: { id: DetailRange; label: string }[] = [
  { id: '3m', label: '3个月' },
  { id: '6m', label: '6个月' },
  { id: '1y', label: '1年' },
  { id: 'all', label: '全部' },
]

function filterHistoryRange(points: DatedValue[], range: DetailRange): DatedValue[] {
  if (range === 'all' || points.length === 0) return points
  const latest = new Date(points[points.length - 1]!.date + 'T00:00:00Z')
  if (Number.isNaN(latest.getTime())) return points
  const cutoff = new Date(latest)
  if (range === '1y') cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1)
  else if (range === '6m') cutoff.setUTCMonth(cutoff.getUTCMonth() - 6)
  else cutoff.setUTCMonth(cutoff.getUTCMonth() - 3)
  const from = cutoff.toISOString().slice(0, 10)
  const filtered = points.filter((point) => point.date >= from)
  return filtered.length >= 2 ? filtered : points
}

function IndicatorDetailModal({ indicator, onClose }: { indicator: IndicatorResult; onClose: () => void }) {
  const [range, setRange] = useState<DetailRange>('all')
  const lamp = LAMP_STYLES[indicator.lamp]

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [onClose])

  const points = useMemo(() => filterHistoryRange(indicator.history, range), [indicator.history, range])

  const option = useMemo<EChartsOption>(() => {
    const values = points.map((point) => point.value)
    const lines = THRESHOLD_LINES[indicator.id]
    const extra = lines ? [lines.yellow, lines.red].filter((value): value is number => value != null) : []
    const finite = [...values, ...extra].filter((value) => Number.isFinite(value))
    let low = finite.length ? Math.min(...finite) : 0
    let high = finite.length ? Math.max(...finite) : 1
    if (low === high) {
      low -= 1
      high += 1
    }
    const pad = (high - low) * 0.08
    const stroke = indicator.lamp === 'red' ? '#f87171' : indicator.lamp === 'yellow' ? '#fbbf24' : '#34d399'
    return {
      backgroundColor: 'transparent',
      animationDuration: 250,
      grid: { left: 8, right: 20, top: 30, bottom: 18, containLabel: true },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(15,23,42,0.94)',
        borderColor: '#334155',
        textStyle: { color: '#e2e8f0', fontSize: 12 },
        axisPointer: { type: 'line', lineStyle: { color: '#475569', type: 'dashed' } },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params]
          const first = arr[0] as { dataIndex?: number } | undefined
          const point = points[first?.dataIndex ?? 0]
          if (!point) return ''
          return (
            '<div style="font-weight:600;margin-bottom:4px">' +
            point.date +
            '</div>' +
            '<div>' +
            indicator.shortName +
            '：' +
            formatUnitValue(point.value, indicator.unit) +
            '</div>'
          )
        },
      },
      xAxis: {
        type: 'category',
        data: points.map((point) => point.date),
        boundaryGap: false,
        axisLine: { lineStyle: { color: '#334155' } },
        axisLabel: { color: '#64748b', fontSize: 10, hideOverlap: true },
      },
      yAxis: {
        type: 'value',
        min: (value: { min: number; max: number }) => Math.min(value.min, low - pad),
        max: (value: { min: number; max: number }) => Math.max(value.max, high + pad),
        splitLine: { lineStyle: { color: '#1e293b' } },
        axisLabel: {
          color: '#64748b',
          fontSize: 10,
          formatter: (value: unknown) => formatAxisValue(Number(value), indicator.unit),
        },
      },
      series: [
        {
          name: indicator.shortName,
          type: 'line',
          data: values,
          showSymbol: false,
          symbolSize: 7,
          lineStyle: { width: 2.2, color: stroke },
          itemStyle: { color: stroke },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: hexToRgba(stroke, 0.3) },
                { offset: 1, color: hexToRgba(stroke, 0.02) },
              ],
            },
          },
          markLine: lines
            ? {
                silent: true,
                symbol: 'none',
                data: [
                  ...(lines.yellow != null
                    ? [
                        {
                          yAxis: lines.yellow,
                          lineStyle: { color: '#fbbf24', type: 'dashed' as const, width: 1 },
                          label: {
                            position: 'insideEndTop' as const,
                            color: '#fbbf24',
                            fontSize: 10,
                            formatter: '黄灯 ' + formatUnitValue(lines.yellow, indicator.unit),
                          },
                        },
                      ]
                    : []),
                  ...(lines.red != null
                    ? [
                        {
                          yAxis: lines.red,
                          lineStyle: { color: '#f87171', type: 'dashed' as const, width: 1 },
                          label: {
                            position: 'insideEndTop' as const,
                            color: '#f87171',
                            fontSize: 10,
                            formatter: '红灯 ' + formatUnitValue(lines.red, indicator.unit),
                          },
                        },
                      ]
                    : []),
                ],
              }
            : undefined,
        },
      ],
    }
  }, [points, indicator])

  const tiles: { label: string; value: string; tone: string }[] = [
    { label: 'S 分', value: fmt(indicator.score, 0), tone: 'text-slate-100' },
    { label: '水位分位', value: fmt(indicator.levelPercentile, 0), tone: 'text-slate-200' },
    { label: '速度分位', value: fmt(indicator.velocityPercentile, 0), tone: 'text-slate-200' },
    { label: '权重', value: (indicator.normalizedWeight * 100).toFixed(1) + '%', tone: 'text-slate-200' },
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={indicator.name + ' 曲线详情'}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-[var(--panel-solid)] shadow-2xl shadow-cyan-950/40"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={'h-2 w-2 shrink-0 rounded-full ' + lamp.dot} />
              <h2 className="text-base font-semibold text-slate-50 sm:text-lg">{indicator.name}</h2>
              <span className={'rounded-full border px-2 py-0.5 text-[10px] ' + lamp.border + ' ' + lamp.text}>
                {lamp.label}
              </span>
              <span className="rounded-full border border-slate-700 bg-slate-900/70 px-2 py-0.5 text-[10px] text-slate-400">
                {DIMENSION_LABELS[indicator.dimension]}
              </span>
            </div>
            <div className="mt-1 truncate text-[11px] text-slate-500">{indicator.source}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
          >
            关闭
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="text-[10px] uppercase tracking-wide text-slate-500">最新读数</div>
              <div className="text-3xl font-semibold tabular-nums text-slate-50">{formatValue(indicator)}</div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {indicator.deltaLabel} <span className={lamp.text}>{formatDelta(indicator)}</span>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {tiles.map((tile) => (
                <div
                  key={tile.label}
                  className="min-w-[84px] rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-right"
                >
                  <div className="text-[9px] uppercase tracking-wide text-slate-500">{tile.label}</div>
                  <div className={'text-base font-semibold tabular-nums ' + tile.tone}>{tile.value}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-slate-200">历史走势</div>
                <div className="text-[10px] text-slate-500">
                  {THRESHOLD_LINES[indicator.id]
                    ? '虚线为黄灯 / 红灯阈值'
                    : '该指标按文字阈值判定，无固定数值参考线'}
                </div>
              </div>
              <div className="flex rounded-lg border border-slate-700 p-0.5 text-[11px]">
                {DETAIL_RANGES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setRange(item.id)}
                    className={
                      'rounded-md px-2 py-1 transition ' +
                      (range === item.id ? 'bg-sky-500/20 text-sky-300' : 'text-slate-500 hover:text-slate-300')
                    }
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            {points.length >= 2 ? (
              <ThemedChart option={option} style={{ height: 380 }} notMerge />
            ) : (
              <div className="flex h-96 items-center justify-center text-xs text-slate-600">历史样本不足</div>
            )}
          </div>

          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-[11px]">
              <div className="text-xs font-semibold text-slate-200">阈值</div>
              <div className="mt-2 space-y-1.5">
                <div className="flex gap-2">
                  <span className="w-8 shrink-0 text-amber-400">黄灯</span>
                  <span className="text-slate-400">{indicator.thresholds.yellow}</span>
                </div>
                <div className="flex gap-2">
                  <span className="w-8 shrink-0 text-rose-400">红灯</span>
                  <span className="text-slate-400">{indicator.thresholds.red}</span>
                </div>
              </div>
              <div className="mt-2 text-[10px] text-slate-600">
                观测 {indicator.observations} 条 · 应用权重 {(indicator.appliedWeight * 100).toFixed(1)}%
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-[11px]">
              <div className="text-xs font-semibold text-slate-200">指标说明</div>
              <div className="mt-2 leading-relaxed text-slate-400">{indicator.riskType}</div>
              <div className="mt-1.5 text-slate-500">公式：{indicator.formula}</div>
              {indicator.proxy ? (
                <div className="mt-1.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-1 leading-relaxed text-sky-300">
                  {indicator.proxy}
                </div>
              ) : null}
              {indicator.note ? <div className="mt-1.5 text-slate-500">{indicator.note}</div> : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function CqriPage() {
  const { result, loading, error, refresh } = useCqriData()
  const band = result.band
  const style = BAND_STYLES[band.level]
  const dimensionOrder: DimensionId[] = ['macro', 'credit', 'options', 'breadth', 'crowding']
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = selectedId ? result.indicators.find((indicator) => indicator.id === selectedId) ?? null : null
  const closeDetail = useCallback(() => setSelectedId(null), [])

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          数据加载失败：{error}
        </div>
      ) : null}

      <section className={'rounded-2xl border bg-gradient-to-br from-slate-900/90 to-slate-950/70 p-5 ' + style.border}>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-5">
            <ScoreRing score={result.cqri} band={band} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold text-slate-50">美股风险指数 · CQRI V1</h2>
                <span className={'rounded-full border px-2 py-0.5 text-[10px] ' + style.bg + ' ' + style.border + ' ' + style.text}>
                  {band.label}
                </span>
                {result.insufficient ? (
                  <span className="rounded-full border border-slate-600 bg-slate-800/70 px-2 py-0.5 text-[10px] text-slate-300">
                    数据不足，未发布
                  </span>
                ) : null}
              </div>
              <p className="mt-2 max-w-2xl text-xs leading-relaxed text-slate-400">{band.description}</p>
              <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-slate-500">
                <span>数据日期 <span className="text-slate-300">{result.asOf ?? '—'}</span></span>
                <span>完整度 <span className="text-slate-300">{(result.completeness * 100).toFixed(0)}%</span></span>
                <span>校准分位 <span className="text-slate-300">{result.basePercentile == null ? '—' : result.basePercentile.toFixed(1)}%</span></span>
                <span>共振加罚 <span className={result.penalties.total > 0 ? 'text-rose-300' : 'text-slate-300'}>+{result.penalties.total}</span></span>
              </div>
            </div>
          </div>

          <div className="grid min-w-[260px] grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-2">
              <div className="text-[9px] uppercase tracking-wide text-slate-500">Raw Base</div>
              <div className="text-sm font-semibold tabular-nums text-slate-200">{fmt(result.rawBase, 1)}</div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-2">
              <div className="text-[9px] uppercase tracking-wide text-slate-500">校准 Base</div>
              <div className="text-sm font-semibold tabular-nums text-slate-200">{fmt(result.calibratedBase, 1)}</div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-2">
              <div className="text-[9px] uppercase tracking-wide text-slate-500">最终 CQRI</div>
              <div className={'text-sm font-semibold tabular-nums ' + style.text}>{fmt(result.cqri, 1)}</div>
            </div>
          </div>
        </div>

        {loading ? (
          <div className="mt-3 text-[11px] text-slate-500">正在加载 10 年历史序列与 ETF 行情…</div>
        ) : null}
        <div className="mt-3 flex items-center justify-between gap-3">
          <div className="group relative flex items-center gap-1.5">
            <button
              type="button"
              aria-describedby="cqri-method-note"
              aria-label="CQRI 指标说明"
              className="flex h-5 w-5 cursor-help items-center justify-center rounded-full border border-slate-600 text-[11px] font-bold leading-none text-slate-400 transition hover:border-sky-400 hover:text-sky-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/60"
            >
              !
            </button>
            <span className="hidden text-[11px] text-slate-500 sm:inline">指标说明</span>
            <div
              id="cqri-method-note"
              role="tooltip"
              className="invisible absolute left-0 top-7 z-30 w-80 max-w-[85vw] rounded-xl border border-slate-700 bg-slate-900/95 p-3 text-left text-[11px] leading-relaxed text-slate-300 opacity-0 shadow-2xl shadow-black/50 transition group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
            >
              <div className="text-xs font-semibold text-slate-100">CQRI 说明</div>
              <p className="mt-1.5">
                <span className="text-slate-200">构成：</span>5 个维度、10 项指标合成 0–100 分 —— 宏观流动性 15%、信用与融资 25%、期权微观 25%、市场广度 10%、量化策略拥挤 25%。
              </p>
              <p className="mt-1.5">
                <span className="text-slate-200">单指标：</span>取过去 5 年滚动窗口，水位分位占 70%，5 日恶化速度分位占 30%。
              </p>
              <p className="mt-1.5">
                <span className="text-slate-200">合成：</span>按权重得 Base Score → 按历史分位校准 → 叠加非线性共振加罚（微观踩踏 +10、宏观-信用双杀 +12），封顶 100。
              </p>
              <p className="mt-1.5">
                <span className="text-slate-200">分档：</span>0–35 低风险 · 36–60 结构性分化 · 61–80 高度警戒 · 81–100 系统性危机。
              </p>
              <p className="mt-1.5 text-slate-400">
                <span className="text-slate-300">V1 代理：</span>200MA 广度 = 11 行业 ETF 高于自身 200 日均线的占比（辅以 RSP/SPY 20 日相对动量）；SOFR-OIS 以 SOFR-IORB 代理。
              </p>
            </div>
          </div>
          <button
            onClick={refresh}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-[11px] text-slate-300 hover:border-slate-500 hover:text-slate-100"
          >
            刷新
          </button>
        </div>
      </section>

      <section className="grid grid-cols-2 gap-2 md:grid-cols-5">
        {dimensionOrder.map((dimension) => {
          const item = result.dimensions.find((entry) => entry.id === dimension)
          const lamp = LAMP_STYLES[item?.worstLamp ?? 'normal']
          return (
            <div key={dimension} className={'rounded-xl border bg-slate-950/60 p-3 ' + lamp.border}>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">{DIMENSION_LABELS[dimension]}</span>
                <span className="text-[10px] text-slate-500">{((item?.weight ?? 0) * 100).toFixed(0)}%</span>
              </div>
              <div className="mt-2 flex items-end justify-between">
                <span className="text-2xl font-semibold tabular-nums text-slate-100">{fmt(item?.score ?? null, 0)}</span>
                <span className={'flex items-center gap-1 text-[11px] ' + lamp.text}>
                  <span className={'h-1.5 w-1.5 rounded-full ' + lamp.dot} />
                  {lamp.label}
                </span>
              </div>
            </div>
          )
        })}
      </section>

      <section className="grid gap-3 lg:grid-cols-[1.4fr_1fr]">
        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
          <div className="text-sm font-semibold text-slate-200">非线性共振加罚</div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <div
              className={
                'rounded-lg border px-3 py-2 ' +
                (result.penalties.micro ? 'border-rose-500/50 bg-rose-500/10' : 'border-slate-800 bg-slate-900/40')
              }
            >
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-300">微观踩踏共振</span>
                <span className={result.penalties.micro ? 'text-rose-300' : 'text-slate-500'}>+10</span>
              </div>
              <div className="mt-1 text-[10px] leading-relaxed text-slate-500">
                VIX/VIX3M &gt; 1.05 且动量崩溃或 CTA 反转处于红灯
              </div>
            </div>
            <div
              className={
                'rounded-lg border px-3 py-2 ' +
                (result.penalties.macroCredit ? 'border-rose-500/50 bg-rose-500/10' : 'border-slate-800 bg-slate-900/40')
              }
            >
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-300">宏观-信用双杀共振</span>
                <span className={result.penalties.macroCredit ? 'text-rose-300' : 'text-slate-500'}>+12</span>
              </div>
              <div className="mt-1 text-[10px] leading-relaxed text-slate-500">
                HY OAS 10D 扩张 &gt; 75bps 且净流动性周度下降 &gt; 2.5%
              </div>
            </div>
          </div>
        </div>

        <div className={'rounded-xl border p-3 ' + style.border + ' ' + style.bg}>
          <div className="text-sm font-semibold text-slate-200">实战风控指令</div>
          <div className="mt-1 text-[11px] leading-relaxed text-slate-300">{band.instruction}</div>
          <div className="mt-2 text-[10px] text-slate-500">
            风险区间 {band.range} · 得分越高代表风险越集中；加罚后封顶 100。
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-end justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-200">10 项核心指标</h3>
            <div className="text-[10px] text-slate-500">单指标 S = 0.7 × 水位分位 + 0.3 × 5 日恶化速度分位</div>
          </div>
          <div className="text-[10px] text-slate-500">点击任一指标卡片可放大查看曲线</div>
        </div>
        {dimensionOrder.map((dimension) => {
          const members = result.indicators.filter((indicator) => indicator.dimension === dimension)
          return (
            <div key={dimension} className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-slate-400">{DIMENSION_LABELS[dimension]}</span>
                <span className="h-px flex-1 bg-slate-800" />
                <span className="text-[10px] text-slate-600">
                  {((result.dimensions.find((item) => item.id === dimension)?.weight ?? 0) * 100).toFixed(1)}%
                </span>
              </div>
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                {members.map((indicator) => (
                  <IndicatorCard key={indicator.id} indicator={indicator} onSelect={() => setSelectedId(indicator.id)} />
                ))}
              </div>
            </div>
          )
        })}
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
        <div className="text-sm font-semibold text-slate-200">数据质量与方法说明</div>
        <ul className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-slate-400">
          {result.notes.map((note) => (
            <li key={note} className="flex gap-2">
              <span className="text-slate-600">•</span>
              <span>{note}</span>
            </li>
          ))}
          <li className="flex gap-2">
            <span className="text-slate-600">•</span>
            <span>
              风险提示类型：{result.indicators.map((indicator) => indicator.riskType.split('：')[0]).join('；')}。
            </span>
          </li>
        </ul>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {result.indicators.map((indicator) => (
            <div key={indicator.id} className="rounded-lg border border-slate-800/80 bg-slate-900/40 px-3 py-2">
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-slate-300">{indicator.name}</span>
                <span className={LAMP_STYLES[indicator.lamp].text}>{LAMP_STYLES[indicator.lamp].label}</span>
              </div>
              <div className="mt-1 text-[10px] leading-relaxed text-slate-500">{indicator.riskType}</div>
              <div className="mt-1 text-[9px] text-slate-600">
                观测 {indicator.observations} 条 · 应用权重 {(indicator.appliedWeight * 100).toFixed(1)}%
              </div>
            </div>
          ))}
        </div>
      </section>

      {selected ? <IndicatorDetailModal indicator={selected} onClose={closeDetail} /> : null}
    </div>
  )
}
