import type { Observation, SeriesPoint } from '../types/database'

/**
 * The business date a reading refers to.
 *
 * `as_of` is the snapshot date of the ingest run; `reference_period` is the
 * actual data date (e.g. as_of 2026-11-18, reference_period 2026-11-30).
 * Always prefer the reference period when present.
 */
export function observationDataDate(
  observation: Pick<Observation, 'as_of' | 'reference_period'> | null | undefined,
): string {
  if (!observation) return ''
  return observation.reference_period || observation.as_of || ''
}

/** A row carries a real print (not an NA placeholder). */
export function hasObservationPrint(observation: Observation | null | undefined): boolean {
  return (
    observation != null &&
    observation.data_quality !== 'NA' &&
    observation.actual != null &&
    !Number.isNaN(observation.actual)
  )
}

function normalizeId(id: string | null | undefined): string {
  return String(id ?? '')
}

/** Numeric-aware id comparison so "9" sorts before "10". */
function compareIds(a: string | null | undefined, b: string | null | undefined): number {
  const sa = normalizeId(a)
  const sb = normalizeId(b)
  if (sa === sb) return 0
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    const ta = sa.replace(/^0+(?=\d)/, '')
    const tb = sb.replace(/^0+(?=\d)/, '')
    if (ta.length !== tb.length) return ta.length - tb.length
    return ta < tb ? -1 : 1
  }
  return sa < sb ? -1 : 1
}

/**
 * Ordering used to pick the freshest snapshot for one indicator:
 * 1. later business date (reference_period || as_of)
 * 2. a row with a real print beats an NA snapshot
 * 3. later updated_at
 * 4. higher id
 */
export function isObservationPreferred(a: Observation, b: Observation): boolean {
  const dateA = observationDataDate(a)
  const dateB = observationDataDate(b)
  if (dateA !== dateB) return dateA > dateB

  const printA = hasObservationPrint(a)
  const printB = hasObservationPrint(b)
  if (printA !== printB) return printA

  const updatedA = a.updated_at ?? ''
  const updatedB = b.updated_at ?? ''
  if (updatedA !== updatedB) return updatedA > updatedB

  return compareIds(a.id, b.id) > 0
}

/** Keep the freshest row per indicator (by business date, not snapshot date). */
export function latestObservationByIndicator(
  rows: readonly Observation[],
  options: { requireValue?: boolean } = {},
): Observation[] {
  const best = new Map<string, Observation>()
  for (const row of rows) {
    if (options.requireValue && !hasObservationPrint(row)) continue
    const prev = best.get(row.indicator_id)
    if (!prev || isObservationPreferred(row, prev)) {
      best.set(row.indicator_id, row)
    }
  }
  return [...best.values()]
}

/**
 * Group `series` by indicator id (skipping null values) in a single pass.
 *
 * The result is cached by array identity: callers render dozens of cards over
 * the same `series` reference, and a per-card `filter` over the full series was
 * O(cards × rows).
 */
const groupedSeriesCache = new WeakMap<readonly SeriesPoint[], Map<string, SeriesPoint[]>>()

export function seriesByIndicator(
  series: readonly SeriesPoint[],
): Map<string, SeriesPoint[]> {
  const cached = groupedSeriesCache.get(series)
  if (cached) return cached
  const grouped = new Map<string, SeriesPoint[]>()
  for (const point of series) {
    if (point.value == null) continue
    const list = grouped.get(point.indicator_id)
    if (list) list.push(point)
    else grouped.set(point.indicator_id, [point])
  }
  groupedSeriesCache.set(series, grouped)
  return grouped
}

/** Latest point with a non-null value for one indicator. */
export function latestSeriesPoint(
  series: readonly SeriesPoint[],
  indicatorId: string,
): SeriesPoint | null {
  let best: SeriesPoint | null = null
  for (const point of series) {
    if (point.indicator_id !== indicatorId) continue
    if (point.value == null || Number.isNaN(point.value)) continue
    if (!best || point.date > best.date) best = point
  }
  return best
}

export interface LatestReading {
  value: number | null
  /** Business date of the displayed value. */
  date: string | null
  unit: string | null
  source: 'observation' | 'series' | null
  observation: Observation | null
}

/**
 * Resolve what the UI should print for an indicator.
 *
 * observations are curated snapshots and win on ties, but series_1y may already
 * hold a later value while the observation snapshot lags behind. In that case
 * the newer series point is shown instead of the stale snapshot value.
 */
export function resolveLatestReading(
  observation: Observation | null | undefined,
  series: readonly SeriesPoint[],
  fallbackIndicatorId?: string,
): LatestReading {
  const obs = observation ?? null
  const obsValue = hasObservationPrint(obs) ? obs!.actual : null
  const obsDate = obs ? observationDataDate(obs) : ''
  const indicatorId = obs?.indicator_id ?? fallbackIndicatorId ?? null
  const point = indicatorId ? latestSeriesPoint(series, indicatorId) : null

  const observationCandidate: LatestReading = {
    value: obsValue,
    date: obsDate || null,
    unit: obs?.unit ?? null,
    source: obsValue != null ? 'observation' : null,
    observation: obs,
  }

  if (!point) return observationCandidate

  const useSeries = obsValue == null || point.date > obsDate
  if (!useSeries) return observationCandidate

  return {
    value: point.value,
    date: point.date,
    unit: obs?.unit ?? null,
    source: 'series',
    observation: obs,
  }
}

/** Compact display formatting shared by reading cards and detail modals. */
export function formatReadingValue(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return 'NA'
  const abs = Math.abs(value)
  if (abs >= 1e12) return `${(value / 1e12).toFixed(2)}T`
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(Math.abs(value) >= 100 ? 1 : 2)
}
