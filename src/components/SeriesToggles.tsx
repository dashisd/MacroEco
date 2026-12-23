import { useState } from 'react'
import type { Indicator } from '../types/database'
import { SERIES_COLORS, seriesDisplayName } from '../types/database'
import { SERIES_PRESETS, selectCategorySeriesIds } from '../lib/categories'
import { ETF_CATALOG } from '../lib/etf'
import { TEN_YEAR_RANGE_DAYS } from '../lib/format'

const ETF_CATALOG_NAME = new Map(ETF_CATALOG.map((entry) => [entry.ticker, entry.name]))

interface Props {
  availableIds: string[]
  enabledIds: string[]
  indicators: Indicator[]
  rangeDays: number
  /** Only show the 10Y option when the database actually has older history. */
  hasTenYearData: boolean
  focusedId: string | null
  activePresetId: string | null
  /** Limit which category buttons render. Defaults to every shared preset. */
  presetIds?: string[]
  onToggle: (id: string) => void
  onRangeChange: (days: number) => void
  onFocus: (id: string | null) => void
  onApplyPreset: (presetId: string | null, ids: string[]) => void
}

interface RangeOption {
  days: number
  label: string
}

const RANGES: RangeOption[] = [
  { days: 30, label: '1月' },
  { days: 90, label: '3月' },
  { days: 180, label: '6月' },
  { days: 365, label: '1年' },
  { days: 365 * 5, label: '5年' },
]

export function SeriesToggles({
  availableIds,
  enabledIds,
  indicators,
  rangeDays,
  hasTenYearData,
  focusedId,
  activePresetId,
  presetIds,
  onToggle,
  onRangeChange,
  onFocus,
  onApplyPreset,
}: Props) {
  const [tipId, setTipId] = useState<string | null>(null)
  const nameOf = (id: string) =>
    seriesDisplayName(id, indicators.find((i) => i.id === id)?.name)

  const ranges: RangeOption[] = hasTenYearData
    ? [...RANGES, { days: TEN_YEAR_RANGE_DAYS, label: '10年' }]
    : RANGES

  const presets = presetIds
    ? SERIES_PRESETS.filter((p) => presetIds.includes(p.id))
    : SERIES_PRESETS

  /** Every series the category button represents (what it selects/deselects). */
  const categoryIds = (presetId: string): string[] => {
    if (presetId === 'all') return [...availableIds]
    return selectCategorySeriesIds(presetId, availableIds, indicators)
  }

  /**
   * First click applies the category's curated preset. Clicking the same active
   * category again clears every series in that category and keeps other picks.
   */
  const handleCategoryClick = (presetId: string) => {
    if (activePresetId === presetId) {
      const remove = new Set(categoryIds(presetId))
      onApplyPreset(null, enabledIds.filter((id) => !remove.has(id)))
      return
    }
    if (presetId === 'all') {
      onApplyPreset('all', [...availableIds])
      return
    }
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) return
    const ids = preset.ids.filter((id) => availableIds.includes(id))
    onApplyPreset(presetId, ids)
  }

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/50 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-slate-200">序列开关</h2>
        <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5">
          {ranges.map((r) => (
            <button
              key={r.days}
              type="button"
              onClick={() => onRangeChange(r.days)}
              className={`rounded-md px-2.5 py-1 text-xs transition ${
                rangeDays === r.days
                  ? 'bg-indigo-500/25 text-indigo-200 ring-1 ring-indigo-400/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <span className="mr-1 self-center text-[11px] text-slate-500">类别</span>
        {presets.map((p) => {
          const count = categoryIds(p.id).length
          const active = activePresetId === p.id
          return (
            <button
              key={p.id}
              type="button"
              disabled={count === 0 && p.id !== 'all'}
              onClick={() => handleCategoryClick(p.id)}
              title={
                count === 0
                  ? '该类别暂无序列数据'
                  : active
                    ? `再次单击取消该类别（${count} 条序列）`
                    : `单击应用预设（${count} 条可用序列）`
              }
              className={`rounded-full border px-2.5 py-1 text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${
                active
                  ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-100'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500 hover:text-slate-100'
              }`}
            >
              {p.label}
              <span className="ml-1 text-[10px] text-slate-500">{count}</span>
            </button>
          )
        })}
      </div>

      <div className="flex flex-wrap gap-2">
        {availableIds.length === 0 ? (
          <p className="text-xs text-slate-500">
            暂无序列数据（series_1y 为空）。指标目录已连接时可先看右侧说明。
          </p>
        ) : (
          availableIds.map((id) => {
            const on = enabledIds.includes(id)
            const color = SERIES_COLORS[id] ?? '#94a3b8'
            const focused = focusedId === id
            const label = nameOf(id)
            const fullName = ETF_CATALOG_NAME.get(id) ?? label
            return (
              <button
                key={id}
                type="button"
                onClick={() => onToggle(id)}
                onDoubleClick={() => onFocus(focused ? null : id)}
                onMouseEnter={() => setTipId(id)}
                onMouseLeave={() => setTipId((current) => (current === id ? null : current))}
                onFocus={() => setTipId(id)}
                onBlur={() => setTipId((current) => (current === id ? null : current))}
                aria-label={fullName}
                className={`relative inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                  on
                    ? 'border-slate-600 bg-slate-800 text-slate-100'
                    : 'border-slate-800 bg-slate-950 text-slate-500'
                } ${focused ? 'ring-2 ring-cyan-400/60' : ''}`}
              >
                {tipId === id ? (
                  <span
                    role="tooltip"
                    className="pointer-events-none absolute bottom-full left-0 z-30 mb-1 w-max whitespace-nowrap rounded-md border border-slate-600 bg-slate-950 px-2 py-1 text-left text-[11px] font-medium leading-snug text-slate-100 shadow-lg"
                  >
                    {fullName}
                  </span>
                ) : null}
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ background: on ? color : '#475569' }}
                />
                {label}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
