import { supabase } from './supabase'
import type { SeriesPoint } from '../types/database'

/**
 * Shared paged reader for the `series_1y` view used by the dashboard, CQRI and
 * option-structure hooks.
 *
 * Reads are bounded: SERIES_PAGE_SIZE rows per page and SERIES_MAX_PAGES pages
 * per indicator (50 × 1000 = 50k rows ≈ 200 years of daily data). The cap turns a
 * misbehaving backend (one that ignores `range` and keeps returning full pages)
 * into a bounded truncation instead of an infinite loop.
 */
export const SERIES_PAGE_SIZE = 1000
export const SERIES_MAX_PAGES = 50

async function fetchOneSeries(indicatorId: string, since: string): Promise<SeriesPoint[]> {
  const rows: SeriesPoint[] = []
  for (let page = 0; page < SERIES_MAX_PAGES; page += 1) {
    const from = page * SERIES_PAGE_SIZE
    const res = await supabase
      .from('series_1y')
      .select('indicator_id,date,value')
      .eq('indicator_id', indicatorId)
      .gte('date', since)
      .order('date', { ascending: true })
      .range(from, from + SERIES_PAGE_SIZE - 1)
    if (res.error) throw new Error(res.error.message)
    const chunk = (res.data ?? []) as SeriesPoint[]
    rows.push(...chunk)
    if (chunk.length < SERIES_PAGE_SIZE) break
  }
  return rows
}

/** Fetch `series_1y` points for each id since `since` (inclusive), ascending by date. */
export async function fetchSeriesByIds(
  ids: readonly string[],
  since: string,
): Promise<Map<string, SeriesPoint[]>> {
  const unique = [...new Set(ids)]
  const entries = await Promise.all(
    unique.map(async (id) => [id, await fetchOneSeries(id, since)] as const),
  )
  return new Map(entries)
}
