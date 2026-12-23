import { useCallback, useMemo, useState } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import { assignYAxes, scaledAxisWindows, type AxisExtent } from '../lib/chartAxes'
import { seriesRangeTitle } from '../lib/format'
import type { Indicator, SeriesPoint } from '../types/database'
import { SERIES_COLORS, SERIES_COLOR_FALLBACK, seriesDisplayName } from '../types/database'

interface Props {
  series: SeriesPoint[]
  enabledIds: string[]
  indicators: Indicator[]
  /** Active lookback window in days, used for the chart title. */
  rangeDays: number
  focusedId: string | null
  loading: boolean
  asideHint?: string
  emptyHint?: string
  onSeriesFocus: (id: string | null) => void
}

/** YYYY-MM-DD → Sat/Sun (UTC noon to avoid TZ edge). */
function isWeekend(iso: string): boolean {
  const d = new Date(`${iso}T12:00:00Z`)
  const day = d.getUTCDay()
  return day === 0 || day === 6
}



/** Assign distinct colors for the current selection (avoid collisions). */
function resolveSeriesColors(ids: string[]): Map<string, string> {
  const used = new Set<string>()
  const out = new Map<string, string>()
  let fi = 0
  for (const id of ids) {
    let c = SERIES_COLORS[id]
    if (!c || used.has(c.toLowerCase())) {
      while (
        fi < SERIES_COLOR_FALLBACK.length &&
        used.has(SERIES_COLOR_FALLBACK[fi]!.toLowerCase())
      ) {
        fi += 1
      }
      c = SERIES_COLOR_FALLBACK[fi % SERIES_COLOR_FALLBACK.length]!
      fi += 1
    }
    used.add(c.toLowerCase())
    out.set(id, c)
  }
  return out
}

/** Line dash patterns — cycle when many series share an axis / similar hues. */
const LINE_DASHES: (number[] | undefined)[] = [
  undefined, // solid
  [8, 4],
  [3, 3],
  [10, 3, 2, 3],
  [2, 2],
  [12, 4, 2, 4, 2, 4],
]

function hexDist(a: string, b: string): number {
  const parse = (h: string) => {
    const s = h.replace('#', '')
    const n = s.length === 3 ? s[0]+s[0]+s[1]+s[1]+s[2]+s[2] : s
    return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)]
  }
  try {
    const [r1, g1, b1] = parse(a)
    const [r2, g2, b2] = parse(b)
    return Math.hypot(r1 - r2, g1 - g2, b1 - b2)
  } catch {
    return 999
  }
}

/** If two colors are close (or many series), assign distinct dash patterns. */
function resolveLineDashes(ids: string[], colorOf: (id: string) => string): Map<string, number[] | undefined> {
  const out = new Map<string, number[] | undefined>()
  const SIM = 80 // RGB euclidean threshold
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!
    let dashIdx = 0
    // Prefer unique dash vs earlier series with similar color
    const usedNear = new Set<number>()
    for (let j = 0; j < i; j++) {
      const prev = ids[j]!
      if (hexDist(colorOf(id), colorOf(prev)) < SIM) {
        const prevDash = out.get(prev)
        const prevIdx = LINE_DASHES.findIndex(
          (d) => JSON.stringify(d) === JSON.stringify(prevDash),
        )
        usedNear.add(prevIdx < 0 ? 0 : prevIdx)
      }
    }
    while (usedNear.has(dashIdx) && dashIdx < LINE_DASHES.length - 1) dashIdx += 1
    // Also cycle by index when 4+ series for extra clarity
    if (ids.length >= 4 && dashIdx === 0 && i > 0) {
      dashIdx = i % LINE_DASHES.length
      while (usedNear.has(dashIdx) && dashIdx < LINE_DASHES.length - 1) dashIdx += 1
    }
    out.set(id, LINE_DASHES[dashIdx])
  }
  return out
}



function formatAxisValue(v: number): string {
  const abs = Math.abs(v)
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (abs >= 1e4) return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (abs >= 100) return v.toLocaleString('en-US', { maximumFractionDigits: 1 })
  if (abs >= 1) return v.toFixed(2)
  return v.toFixed(3)
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Axis tooltip payloads differ by ECharts version: a number, [x, y], or { value }. */
function tooltipNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i--) {
      const n = tooltipNumber(value[i])
      if (n != null) return n
    }
    return null
  }
  if (value && typeof value === 'object' && 'value' in value) {
    return tooltipNumber((value as { value: unknown }).value)
  }
  return null
}

function shortUnit(unit: string | null | undefined, id: string): string | undefined {
  if (!unit) {
    // Heuristic when DB unit missing
    if (['sp500', 'nasdaq', 'dji', 'vix', 'vixeq', 'dspx'].includes(id)) return '点'
    if (
      ['dgs2', 'dgs10', 'dgs30', 't10y2y', 't5yie', 't10yie', 'hy_oas', 'ig_oas', 'dfii10'].includes(
        id,
      )
    )
      return '%'
    return undefined
  }
  const u = unit.toLowerCase()
  if (u.includes('percent') || u === '%' || u.includes('%')) return '%'
  if (u.includes('index') || u.includes('point') || u.includes('点')) return '点'
  if (u.includes('usd') || u.includes('dollar') || u === '$') return unit
  return unit
}

function extentOfAxis(
  ids: string[],
  dataById: Map<string, (number | null)[]>,
  yIndex: Map<string, number>,
  axis: number,
): AxisExtent | null {
  let min = Infinity
  let max = -Infinity
  for (const id of ids) {
    if ((yIndex.get(id) ?? 0) !== axis) continue
    for (const v of dataById.get(id) ?? []) {
      if (v == null || !Number.isFinite(v)) continue
      if (v < min) min = v
      if (v > max) max = v
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  return { min, max }
}

function latestValue(values: (number | null)[]): { index: number; value: number } | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i]
    if (v != null && Number.isFinite(v)) return { index: i, value: v }
  }
  return null
}

export function SeriesChart({
  series,
  enabledIds,
  indicators,
  rangeDays,
  focusedId,
  loading,
  asideHint = '点击图例聚焦一条序列',
  emptyHint = '`series_1y` 尚为空。日更写入后，默认展示 S&P 500、NASDAQ、道琼斯与 10Y–2Y。当前已通过只读密钥连上 Supabase。',
  onSeriesFocus,
}: Props) {
  const indicatorById = useMemo(() => {
    const map = new Map<string, Indicator>()
    for (const item of indicators) map.set(item.id, item)
    return map
  }, [indicators])
  const nameOf = useCallback(
    (id: string) => seriesDisplayName(id, indicatorById.get(id)?.name),
    [indicatorById],
  )
  const unitOf = useCallback(
    (id: string) => indicatorById.get(id)?.unit ?? null,
    [indicatorById],
  )
  const [yScaleMode, setYScaleMode] = useState<'auto' | 'scaled'>('auto')

  const chart = useMemo(() => {
    // One grouping pass over the series. Previously every enabled id did a
    // full scan (series.some / series.filter) and ids.includes() ran inside the
    // per-point loop → O(ids × points).
    const pointsById = new Map<string, SeriesPoint[]>()
    for (const point of series) {
      const list = pointsById.get(point.indicator_id)
      if (list) list.push(point)
      else pointsById.set(point.indicator_id, [point])
    }
    const ids = enabledIds.filter((id) => pointsById.has(id))
    const idSet = new Set(ids)
    const colorMap = resolveSeriesColors(ids)
    const colorOf = (id: string) => colorMap.get(id) ?? '#94a3b8'
    const dashMap = resolveLineDashes(ids, colorOf)

    const dateSet = new Set<string>()
    for (const p of series) {
      if (idSet.has(p.indicator_id) && p.value != null && !isWeekend(p.date)) {
        dateSet.add(p.date)
      }
    }
    const dates = [...dateSet].sort()

    const dataById = new Map<string, (number | null)[]>()
    for (const id of ids) {
      const byDate = new Map(
        (pointsById.get(id) ?? []).map((s) => [s.date, s.value]),
      )
      dataById.set(
        id,
        dates.map((d) => {
          const v = byDate.get(d)
          return v === undefined ? null : v
        }),
      )
    }

    const { axisCount, yIndex, axisColor } = assignYAxes(ids, dataById, colorOf)

    const scaledWindows =
      yScaleMode === 'scaled' && axisCount > 1
        ? scaledAxisWindows(
            Array.from({ length: axisCount }, (_, axis) =>
              extentOfAxis(ids, dataById, yIndex, axis),
            ),
          )
        : null
    const fixedBounds = (idx: number): { min?: number; max?: number } => {
      const w = scaledWindows?.[idx]
      return w ? { min: w.min, max: w.max } : {}
    }

    // Prefer short unit from first series on each axis (点 / % style)
    const unitForAxis = (axisIdx: number): string | undefined => {
      const id = ids.find((i) => (yIndex.get(i) ?? 0) === axisIdx)
      return id ? shortUnit(unitOf(id), id) : undefined
    }

    const buildYAxis = (idx: number, dual: boolean) => {
      const color = axisColor[idx] ?? '#94a3b8'
      const unit = unitForAxis(idx)
      const isPrimary = idx === 0
      if (!dual) {
        return {
          type: 'value' as const,
          scale: true,
          ...fixedBounds(idx),
          name: unit,
          nameTextStyle: { color, fontSize: 11, padding: [0, 0, 0, 0] },
          position: 'left' as const,
          axisLabel: {
            color: '#94a3b8',
            formatter: (v: number) => formatAxisValue(v),
          },
          axisLine: { show: true, lineStyle: { color: '#475569' } },
          axisTick: { lineStyle: { color: '#475569' } },
          splitLine: { lineStyle: { color: 'rgba(51,65,85,0.55)' } },
        }
      }
      // Dual: both on the right — inner (0) + outer (1), colored by series group
      return {
        type: 'value' as const,
        scale: true,
        ...fixedBounds(idx),
        name: unit,
        nameLocation: 'end' as const,
        nameTextStyle: { color, fontSize: 11, align: 'left' as const },
        position: 'right' as const,
        offset: idx === 0 ? 0 : 56,
        axisLabel: {
          color,
          formatter: (v: number) => formatAxisValue(v),
        },
        axisLine: { show: true, lineStyle: { color, width: 1.5 } },
        axisTick: { lineStyle: { color } },
        splitLine: isPrimary
          ? { show: true, lineStyle: { color: 'rgba(51,65,85,0.55)' } }
          : { show: false },
      }
    }

    // Three scales: high stays inner-right, low stays outer-right, middle moves left
    // so the plot is not squeezed by a third right-hand axis.
    const buildThirdYAxis = (idx: number) => {
      const color = axisColor[idx] ?? '#94a3b8'
      const unit = unitForAxis(idx)
      const onLeft = idx === 1
      const offset = idx === 2 ? 56 : 0
      return {
        type: 'value' as const,
        scale: true,
        ...fixedBounds(idx),
        name: unit,
        nameLocation: 'end' as const,
        nameTextStyle: {
          color,
          fontSize: 11,
          align: onLeft ? ('right' as const) : ('left' as const),
        },
        position: onLeft ? ('left' as const) : ('right' as const),
        offset,
        axisLabel: {
          color,
          formatter: (v: number) => formatAxisValue(v),
        },
        axisLine: { show: true, lineStyle: { color, width: 1.5 } },
        axisTick: { lineStyle: { color } },
        splitLine:
          idx === 0
            ? { show: true, lineStyle: { color: 'rgba(51,65,85,0.55)' } }
            : { show: false },
      }
    }

    const yAxis =
      axisCount === 1
        ? buildYAxis(0, false)
        : axisCount === 2
          ? [buildYAxis(0, true), buildYAxis(1, true)]
          : [buildThirdYAxis(0), buildThirdYAxis(1), buildThirdYAxis(2)]

    const echartsSeries = ids.map((id) => {
      const data = dataById.get(id) ?? []
      const dimmed = focusedId != null && focusedId !== id
      const color = colorOf(id)
      const last = latestValue(data)
      const yi = yIndex.get(id) ?? 0

      return {
        name: nameOf(id),
        type: 'line' as const,
        yAxisIndex: axisCount > 1 ? yi : 0,
        showSymbol: false,
        smooth: 0.15,
        connectNulls: true,
        lineStyle: {
          width: focusedId === id ? 3 : 1.8,
          opacity: dimmed ? 0.18 : 1,
          color,
          type: (dashMap.get(id) ?? 'solid') as 'solid' | number[],
        },
        itemStyle: { color },
        emphasis: { focus: 'series' as const },
        data,
        id,
        // Latest value label near series end (toward the axis)
        endLabel: last
          ? {
              show: !dimmed,
              formatter: () => formatAxisValue(last.value),
              color: '#0f172a',
              backgroundColor: color ?? '#94a3b8',
              padding: [2, 5] as [number, number],
              borderRadius: 3,
              fontSize: 10,
              fontWeight: 600 as const,
              distance: 8,
            }
          : undefined,
        markPoint: last
          ? {
              symbol: 'circle',
              symbolSize: 7,
              itemStyle: {
                color: color ?? '#94a3b8',
                borderColor: '#0f172a',
                borderWidth: 1,
              },
              label: { show: false },
              data: [
                {
                  name: 'last',
                  coord: [dates[last.index], last.value],
                  value: last.value,
                },
              ],
            }
          : undefined,
      }
    })

    const gridRight = axisCount === 1 ? 72 : 118
    const gridLeft = axisCount === 3 ? 72 : axisCount === 2 ? 28 : 52

    const option: EChartsOption = {
      backgroundColor: 'transparent',
      animationDuration: 400,
      grid: { left: gridLeft, right: gridRight, top: 48, bottom: 48 },
      tooltip: {
        trigger: 'axis',
        confine: true,
        appendTo: 'body',
        backgroundColor: 'rgba(15,23,42,0.94)',
        borderColor: '#334155',
        textStyle: { color: '#e2e8f0', fontSize: 12 },
        extraCssText: 'z-index:40;box-shadow:0 8px 24px rgba(0,0,0,0.35);',
        formatter: (raw: unknown) => {
          const items = (Array.isArray(raw) ? raw : [raw]) as {
            axisValue?: string
            seriesName?: string
            seriesId?: string
            color?: unknown
            data?: unknown
            value?: unknown
          }[]
          if (!items.length) return ''
          const head = escapeHtml(String(items[0]?.axisValue ?? ''))
          const lines = [
            `<div style="margin-bottom:6px;font-weight:600">${head}</div>`,
          ]
          for (const it of items) {
            const v = tooltipNumber(it.data) ?? tooltipNumber(it.value)
            if (v == null) continue
            const fromId = typeof it.seriesId === 'string' ? nameOf(it.seriesId) : ''
            const name = (it.seriesName ?? '').trim() || fromId
            if (!name) continue
            const swatch =
              typeof it.color === 'string' ? it.color : '#94a3b8'
            lines.push(
              `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin:3px 0">` +
                `<span style="display:inline-flex;align-items:center;gap:6px">` +
                `<span style="width:8px;height:8px;border-radius:999px;background:${escapeHtml(swatch)};flex:none"></span>` +
                `<span>${escapeHtml(name)}</span>` +
                `</span>` +
                `<b style="font-variant-numeric:tabular-nums">${formatAxisValue(v)}</b>` +
                `</div>`,
            )
          }
          return lines.join('')
        },
      },
      legend: {
        top: 8,
        textStyle: { color: '#94a3b8' },
        inactiveColor: '#475569',
      },
      xAxis: {
        type: 'category',
        data: dates,
        boundaryGap: false,
        axisLabel: { color: '#64748b', hideOverlap: true },
        axisLine: { lineStyle: { color: '#334155' } },
        splitLine: { show: false },
      },
      yAxis,
      dataZoom: [
        { type: 'inside', start: 0, end: 100 },
        {
          type: 'slider',
          height: 18,
          bottom: 8,
          borderColor: '#334155',
          backgroundColor: 'rgba(15,23,42,0.5)',
          fillerColor: 'rgba(56,189,248,0.15)',
          handleStyle: { color: '#38bdf8' },
          textStyle: { color: '#64748b' },
        },
      ],
      series: echartsSeries,
    }
    return { option, axisCount }
  }, [series, enabledIds, nameOf, unitOf, focusedId, yScaleMode])

  const enabledIdSet = useMemo(() => new Set(enabledIds), [enabledIds])
  const hasData = series.some(
    (s) => enabledIdSet.has(s.indicator_id) && s.value != null,
  )

  return (
    <div className="flex min-h-[360px] flex-1 flex-col rounded-2xl border border-slate-800 bg-slate-900/50 p-3 sm:p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-slate-200">
          {seriesRangeTitle(rangeDays)}多项数据同框
        </h2>
        {focusedId ? (
          <button
            type="button"
            className="text-xs text-cyan-300 hover:underline"
            onClick={() => onSeriesFocus(null)}
          >
            清除聚焦（{focusedId}）
          </button>
        ) : (
          <span className="text-xs text-slate-500">{asideHint}</span>
        )}
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center text-sm text-slate-400">
          图表加载中…
        </div>
      ) : !hasData ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-sm font-medium text-slate-300">暂无时序数据</p>
          <p className="max-w-md text-xs leading-relaxed text-slate-500">{emptyHint}</p>
        </div>
      ) : (
        <div className="relative">
        <ThemedChart
          option={chart.option}
          style={{ height: 420, width: '100%' }}
          notMerge
          lazyUpdate
          onEvents={{
            legendselectchanged: (params: {
              name?: string
              selected?: Record<string, boolean>
            }) => {
              const name = params.name
              if (!name) return
              const id =
                indicators.find((i) => i.name === name)?.id ??
                enabledIds.find((x) => nameOf(x) === name) ??
                null
              if (id) onSeriesFocus(id)
            },
            click: (params: { seriesId?: string; seriesName?: string }) => {
              const id =
                (params.seriesId as string | undefined) ??
                indicators.find((i) => i.name === params.seriesName)?.id ??
                null
              onSeriesFocus(id)
            },
          }}
        />
        {chart.axisCount > 1 ? (
          <div
            className="absolute bottom-2 right-2 z-10 inline-flex rounded-md border border-slate-700 bg-slate-950/95 p-0.5 shadow-lg shadow-slate-950/40"
            role="group"
            aria-label="Y axis scale"
          >
            {(['auto', 'scaled'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={yScaleMode === mode}
                onClick={() => setYScaleMode(mode)}
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium tracking-wide transition ${
                  yScaleMode === mode
                    ? 'bg-indigo-500/25 text-indigo-200 ring-1 ring-indigo-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>
        ) : null}
        </div>
      )}
    </div>
  )
}
