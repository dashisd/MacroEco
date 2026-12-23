import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabaseConfigured } from '../lib/supabase'
import { OPTION_SERIES_IDS, type SeriesMap } from '../lib/options-structure'
import { daysAgoIso, TEN_YEAR_RANGE_DAYS } from '../lib/format'
import { fetchSeriesByIds } from '../lib/seriesRepo'

export interface OptionSeriesState {
  series: SeriesMap
  loading: boolean
  error: string | null
  latestDate: string | null
}

/** Ten-year history for the ten 期权结构 series, fetched in one pass. */
export function useOptionSeries(): OptionSeriesState & { reload: () => void } {
  const [series, setSeries] = useState<SeriesMap>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      try {
        if (!supabaseConfigured) {
          throw new Error('Supabase 未配置（缺少 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY）')
        }
        const since = daysAgoIso(TEN_YEAR_RANGE_DAYS)
        const byId = await fetchSeriesByIds(OPTION_SERIES_IDS, since)
        if (cancelled) return
        setSeries(Object.fromEntries(byId))
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [nonce])

  const latestDate = useMemo(() => {
    let latest: string | null = null
    for (const rows of Object.values(series)) {
      for (const row of rows) {
        if (row.value == null) continue
        if (!latest || row.date > latest) latest = row.date
      }
    }
    return latest
  }, [series])

  const reload = useCallback(() => setNonce((n) => n + 1), [])

  return { series, loading, error, latestDate, reload }
}
