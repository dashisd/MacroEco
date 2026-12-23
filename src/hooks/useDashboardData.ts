import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supabase, supabaseConfigured } from '../lib/supabase'
import { daysAgoIso, TEN_YEAR_RANGE_DAYS } from '../lib/format'
import type {
  Indicator,
  Observation,
  ReportMeta,
  SeriesPoint,
  OhlcBar,
  WindowLabel,
} from '../types/database'
import { DEFAULT_SERIES_IDS, EMERGING_MARKET_IDS } from '../types/database'
import { SERIES_PRESETS } from '../lib/categories'
import { ETF_TICKER_SET } from '../lib/etf'
import { observationDataDate } from '../lib/observations'
import { fetchSeriesByIds } from '../lib/seriesRepo'

/** Sparkline pilots — always included in series_1y fetch (~5Y closes; cards slice 1Y). */
export const SPARKLINE_PILOT_IDS = [
  'dgs3m',
  'dgs1',
  'dgs2',
  'dgs10',
  'dgs30',
  't1y3m',
  't2y1y',
  't10y2y',
  't30y10y',
  'dfii5',
  'dfii10',
  'acmtp10',
  'sofr',
  'effr',
  'iorb',
  'sofr_iorb',
  'sofr_effr',
  'hy_oas',
  'ig_oas',
  'hy_ig',
  'vix',
  'vixeq',
  'vixeq_vix_ratio',
  'sp500',
  'nasdaq',
  'dji',
  'wti',
  'brent',
  'gold_comex',
  'btc',
  ...EMERGING_MARKET_IDS,
] as const

/** OHLC lazy-fetch targets. Treasury rates are single-value series. */
export const OHLC_LAZY_IDS = new Set([
  'vix',
  'sp500',
  'nasdaq',
  'dji',
  'wti',
  'brent',
  'gold_comex',
  'btc',
])

const OHLC_PAGE = 1000

/** Dashboard macro ids used for series rendering and 10Y history probing. */
function collectDashboardSeriesIds(extraIds: readonly string[] = []): string[] {
  const presetIds = SERIES_PRESETS.flatMap((p) => p.ids)
  return [
    ...new Set<string>([
      ...SPARKLINE_PILOT_IDS,
      ...DEFAULT_SERIES_IDS,
      ...extraIds,
      ...presetIds,
    ]),
  ].filter((id) => !ETF_TICKER_SET.has(id))
}

async function fetchOhlcForId(id: string, since: string): Promise<OhlcBar[]> {
  const rows: OhlcBar[] = []
  for (let from = 0; ; from += OHLC_PAGE) {
    const page = await supabase
      .from('series_ohlc')
      .select('indicator_id,date,open,high,low,close,volume')
      .eq('indicator_id', id)
      .gte('date', since)
      .order('date', { ascending: true })
      .range(from, from + OHLC_PAGE - 1)
    if (page.error) throw page.error
    const chunk = (page.data ?? []) as OhlcBar[]
    rows.push(...chunk)
    if (chunk.length < OHLC_PAGE) break
    if (from + OHLC_PAGE > 20000) break
  }
  return rows
}

export interface DashboardState {
  loading: boolean
  error: string | null
  connected: boolean
  indicators: Indicator[]
  indicatorCount: number
  observations: Observation[]
  series: SeriesPoint[]
  ohlcById: Record<string, OhlcBar[]>
  ohlcLoadingId: string | null
  ensureOhlc: (indicatorId: string) => Promise<void>
  availableSeriesIds: string[]
  /** Latest business date present in observations or loaded series. */
  latestDataDate: string | null
  /** Latest observation write time (sync freshness, not business date). */
  lastSyncedAt: string | null
  reportDate: string | null
  rangeDays: number
  setRangeDays: (n: number) => void
  /** True only when at least one dashboard macro series has history older than 10 years. */
  hasTenYearData: boolean
  enabledSeries: string[]
  setEnabledSeries: (ids: string[]) => void
  toggleSeries: (id: string) => void
  activePresetId: string | null
  setActivePresetId: (id: string | null) => void
  applySeriesPreset: (presetId: string | null, ids: string[]) => void
  focusedIndicatorId: string | null
  setFocusedIndicatorId: (id: string | null) => void
  refresh: () => void
}

export function useDashboardData(): DashboardState {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [indicators, setIndicators] = useState<Indicator[]>([])
  const [metaList, setMetaList] = useState<ReportMeta[]>([])
  const [observations, setObservations] = useState<Observation[]>([])
  const [series, setSeries] = useState<SeriesPoint[]>([])
  const [ohlcById, setOhlcById] = useState<Record<string, OhlcBar[]>>({})
  const [ohlcLoadingId, setOhlcLoadingId] = useState<string | null>(null)
  // FE locked to 近一周; DB may still retain 2_4w rows — do not delete them.
  const windowLabel: WindowLabel = '1w'
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null)
  const [reportDate, setReportDate] = useState<string | null>(null)
  const [rangeDays, setRangeDays] = useState(365)
  const [hasTenYearData, setHasTenYearData] = useState(false)
  const [enabledSeries, setEnabledSeries] = useState<string[]>([...DEFAULT_SERIES_IDS])
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [focusedIndicatorId, setFocusedIndicatorId] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  const seriesPresentRef = useRef(false)
  const ohlcInflight = useRef<Map<string, Promise<void>>>(new Map())
  // Ids whose lazy OHLC fetch failed: cached [] still renders the line fallback,
  // but a re-open of the modal should retry instead of being stuck on the empty cache.
  const ohlcFailed = useRef<Set<string>>(new Set())
  const ohlcByIdRef = useRef(ohlcById)
  ohlcByIdRef.current = ohlcById

  const refresh = useCallback(() => setTick((t) => t + 1), [])

  // ——— Effect A: indicators / report meta / observations ———
  // Reloads when reportDate or tick change. Does NOT touch series/OHLC.
  useEffect(() => {
    let cancelled = false

    async function loadMetaObs() {
      if (!supabaseConfigured) {
        setError('未配置 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY')
        setLoading(false)
        return
      }

      // Soft refresh: keep UI if series already present
      const soft = seriesPresentRef.current
      if (!soft) setLoading(true)
      setError(null)

      try {
        const [indRes, metaRes, latestDataRes] = await Promise.all([
          supabase.from('indicators').select('*').order('id'),
          supabase
            .from('report_meta')
            .select('*')
            .order('report_date', { ascending: false })
            .limit(60),
          supabase
            .from('observations')
            .select('updated_at')
            .not('updated_at', 'is', null)
            .order('updated_at', { ascending: false })
            .limit(1),
        ])

        if (indRes.error) throw indRes.error
        if (metaRes.error) throw metaRes.error
        if (latestDataRes.error) throw latestDataRes.error
        if (cancelled) return

        const inds = (indRes.data ?? []) as Indicator[]
        const metas = (metaRes.data ?? []) as ReportMeta[]
        setIndicators(inds)
        setMetaList(metas)
        setLastSyncedAt(
          ((latestDataRes.data?.[0] as { updated_at?: string } | undefined)?.updated_at) ?? null,
        )

        const preferred =
          metas.find((m) => m.window_label === windowLabel) ?? metas[0] ?? null
        const nextDate = reportDate ?? preferred?.report_date ?? null
        if (!reportDate && nextDate) setReportDate(nextDate)

        if (nextDate) {
          const obsRes = await supabase
            .from('observations')
            .select('*')
            // Newest sync first so every indicator's latest row stays inside
            // the 500-row window; reference_period breaks ties for the date.
            .order('as_of', { ascending: false })
            .order('reference_period', { ascending: false, nullsFirst: false })
            .limit(500)
          if (obsRes.error) throw obsRes.error
          if (!cancelled) setObservations((obsRes.data ?? []) as Observation[])
        } else {
          setObservations([])
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
      // Cold-start loading is cleared by the series effect; soft obs
      // refresh never blanked the UI.
    }

    void loadMetaObs()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, reportDate])

  // ——— Effect B: series_1y ———
  // ETF prices are merged on the market page from etf_prices. Ratio pairs are not loaded.
  // Reloads when rangeDays or tick change. Toggling a series is a pure render
  // filter (every drawable id is already fetched), so enabledSeries is not a dep.
  useEffect(() => {
    let cancelled = false

    async function loadSeries() {
      if (!supabaseConfigured) return

      const soft = seriesPresentRef.current
      if (!soft) setLoading(true)

      try {
        const since = daysAgoIso(rangeDays)
        // Pilots + defaults + current enables + all preset members (keeps toggles/presets populated
        // without a full-table series_1y scan). Parallel per-id paging.
        const byId = await fetchSeriesByIds(collectDashboardSeriesIds(), since)
        const seriesRows = [...byId.values()].flat()
        if (cancelled) return
        setSeries(seriesRows)
        seriesPresentRef.current = seriesRows.length > 0
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadSeries()
    return () => {
      cancelled = true
    }
  }, [tick, rangeDays])

  // ——— Probe 10Y availability ———
  // Only expose the 10Y range when the database truly has older macro history.
  // Any failure keeps the legacy range set (no placeholder, no layout change).
  useEffect(() => {
    let cancelled = false

    async function probeTenYearData() {
      if (!supabaseConfigured) return
      try {
        const ids = collectDashboardSeriesIds()
        if (!ids.length) return
        const { data, error: probeError } = await supabase
          .from('series_1y')
          .select('indicator_id')
          .in('indicator_id', ids)
          .lt('date', daysAgoIso(TEN_YEAR_RANGE_DAYS))
          .limit(1)

        if (cancelled) return
        setHasTenYearData(!probeError && (data?.length ?? 0) > 0)
      } catch {
        if (!cancelled) setHasTenYearData(false)
      }
    }

    void probeTenYearData()
    return () => {
      cancelled = true
    }
  }, [tick])

  // ——— Lazy OHLC: fetch on demand, cache by id ———
  const ensureOhlc = useCallback(async (indicatorId: string) => {
    if (!supabaseConfigured) return
    if (!OHLC_LAZY_IDS.has(indicatorId)) {
      // Non-OHLC ids: cache empty so modal falls back to series line
      setOhlcById((prev) =>
        prev[indicatorId] !== undefined ? prev : { ...prev, [indicatorId]: [] },
      )
      return
    }
    if (ohlcByIdRef.current[indicatorId] && !ohlcFailed.current.has(indicatorId)) return

    const existing = ohlcInflight.current.get(indicatorId)
    if (existing) {
      await existing
      return
    }

    const job = (async () => {
      setOhlcLoadingId(indicatorId)
      try {
        const since = daysAgoIso(365 * 5 + 30)
        const rows = await fetchOhlcForId(indicatorId, since)
        ohlcFailed.current.delete(indicatorId)
        setOhlcById((prev) => ({ ...prev, [indicatorId]: rows }))
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        ohlcFailed.current.add(indicatorId)
        setOhlcById((prev) => ({ ...prev, [indicatorId]: [] }))
      } finally {
        setOhlcLoadingId((cur) => (cur === indicatorId ? null : cur))
        ohlcInflight.current.delete(indicatorId)
      }
    })()

    ohlcInflight.current.set(indicatorId, job)
    await job
  }, [])

  const latestDataDate = useMemo(() => {
    let max = ''
    for (const row of observations) {
      const date = observationDataDate(row)
      if (date > max) max = date
    }
    for (const point of series) {
      if (point.date > max) max = point.date
    }
    return max || null
  }, [observations, series])

  const activeMeta = useMemo(() => {
    const oneWeek = metaList.filter((m) => m.window_label === windowLabel)
    if (!oneWeek.length) return null
    if (!reportDate) return oneWeek[0] ?? null
    return oneWeek.find((m) => m.report_date === reportDate) ?? null
  }, [metaList, reportDate])

  const availableSeriesIds = useMemo(() => {
    const fromData = new Set(series.map((s) => s.indicator_id))
    const defaults = DEFAULT_SERIES_IDS.filter((id) => fromData.has(id))
    const extras = [...fromData].filter(
      (id) =>
        !defaults.includes(id as (typeof DEFAULT_SERIES_IDS)[number]) &&
        !ETF_TICKER_SET.has(id),
    )
    return [...defaults, ...extras.sort()]
  }, [series])

  const toggleSeries = useCallback((id: string) => {
    setEnabledSeries((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }, [])

  const applySeriesPreset = useCallback((presetId: string | null, ids: string[]) => {
    setActivePresetId(presetId)
    setEnabledSeries(ids)
  }, [])

  return {
    loading,
    error,
    connected: supabaseConfigured && !error,
    indicators,
    indicatorCount: indicators.length,
    observations,
    series,
    ohlcById,
    ohlcLoadingId,
    ensureOhlc,
    availableSeriesIds,
    latestDataDate,
    lastSyncedAt,
    reportDate: reportDate ?? activeMeta?.report_date ?? null,
    rangeDays,
    setRangeDays,
    hasTenYearData,
    enabledSeries,
    setEnabledSeries,
    toggleSeries,
    activePresetId,
    setActivePresetId,
    applySeriesPreset,
    focusedIndicatorId,
    setFocusedIndicatorId,
    refresh,
  }
}
