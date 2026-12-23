/**
 * Build the daily `observations` snapshot from the latest `series_1y` point of
 * each tracked indicator, keyed to the newest `report_meta.report_date`.
 *
 *   node scripts/sync/observations.mjs [--dry-run]
 *   import { syncObservations, buildObservationRows } from "./scripts/sync/observations.mjs"
 *
 * Conflict key: indicator_id,as_of,reference_period.  `source_url` is never
 * written so existing curated links are preserved.
 */
import { createClient } from '@supabase/supabase-js'
import { loadEnvFile } from '../lib/env.mjs'

export { loadEnvFile }
import { pathToFileURL } from 'node:url'
import { incrementalUpsert } from '../lib/incremental-upsert.mjs'

/** The 41 indicators the dashboard renders in its observation table. */
export const OBSERVATION_IDS = Object.freeze([
  'sp500',
  'nasdaq',
  'dji',
  'vix',
  'vixeq',
  'vixeq_vix_ratio',
  'wti',
  'brent',
  'gold_comex',
  'btc',
  'usd_jpy',
  'n225',
  'usd_eur',
  'usd_hkd',
  'hsi',
  'usd_cny',
  'csi300',
  'skew',
  'dspx',
  'dgs3m',
  'dgs1',
  'dgs2',
  'dgs10',
  'dgs30',
  'dfii5',
  'dfii10',
  'acmtp10',
  't1y3m',
  't2y1y',
  't10y2y',
  't30y10y',
  'sofr',
  'effr',
  'iorb',
  'sofr_iorb',
  'sofr_effr',
  'hy_oas',
  'ig_oas',
  'hy_ig',
  't10yie',
  't5yie',
])

export const OBSERVATION_BATCH_SIZE = 400


function isIsoDate(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  )
}

/**
 * Pure builder: cross the newest report date with each indicator's latest
 * series point.  Unknown indicators and empty series are reported in
 * `missing`, never emitted.
 */
export function buildObservationRows({
  indicators = [],
  latestByIndicator = new Map(),
  reportDate,
  nowIso = new Date().toISOString(),
  allowedIds = OBSERVATION_IDS,
} = {}) {
  if (!isIsoDate(reportDate)) {
    throw new Error(`invalid report_date: ${JSON.stringify(reportDate)}`)
  }
  const allowed = [...allowedIds]
  const allowedSet = new Set(allowed)
  const unitById = new Map()
  for (const row of indicators) {
    if (!row?.id || !allowedSet.has(row.id)) continue
    unitById.set(row.id, row.unit ?? null)
  }
  const latest =
    latestByIndicator instanceof Map
      ? latestByIndicator
      : new Map(Object.entries(latestByIndicator ?? {}))

  const missing = []
  const seen = new Set()
  const rows = []
  for (const id of allowed) {
    if (!unitById.has(id)) {
      missing.push({ indicator_id: id, reason: 'indicator_missing' })
      continue
    }
    const point = latest.get(id)
    if (!point) {
      missing.push({ indicator_id: id, reason: 'series_missing' })
      continue
    }
    const value = point.value == null ? null : Number(point.value)
    if (!isIsoDate(point.date) || value == null || !Number.isFinite(value)) {
      missing.push({ indicator_id: id, reason: 'series_invalid' })
      continue
    }
    const key = `${id}|${reportDate}|${point.date}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({
      indicator_id: id,
      as_of: reportDate,
      reference_period: point.date,
      actual: value,
      unit: unitById.get(id),
      evidence_grade: 'E2',
      data_quality: 'OK',
      updated_at: nowIso,
    })
  }
  return { rows, missing }
}

async function latestPoints(supabase, ids, concurrency, logger) {
  const latestByIndicator = new Map()
  const errors = []
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, ids.length || 1)) }, async () => {
    while (cursor < ids.length) {
      const id = ids[cursor]
      cursor += 1
      const { data, error } = await supabase
        .from('series_1y')
        .select('date,value')
        .eq('indicator_id', id)
        .not('value', 'is', null)
        .order('date', { ascending: false })
        .limit(1)
      if (error) {
        errors.push({ indicator_id: id, error: error.message })
        logger.error(`observations ${id} series query failed: ${error.message}`)
        continue
      }
      if (data?.[0]) latestByIndicator.set(id, data[0])
    }
  })
  await Promise.all(workers)
  return { latestByIndicator, errors }
}

async function upsertBatches(supabase, rows, logger) {
  return incrementalUpsert(supabase, {
    table: 'observations',
    rows,
    onConflict: 'indicator_id,as_of,reference_period',
    logger,
    batchSize: OBSERVATION_BATCH_SIZE,
  })
}

export async function syncObservations({
  dryRun = false,
  supabase: injectedSupabase = null,
  logger = console,
  nowIso = new Date().toISOString(),
  ids = OBSERVATION_IDS,
  concurrency = 6,
} = {}) {
  const started = Date.now()
  const allowedIds = [...ids]
  loadEnvFile()

  let supabase = injectedSupabase
  if (!supabase) {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (url && key) {
      supabase = createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    }
  }
  if (!supabase) {
    if (dryRun) {
      logger.log('observations dry-run skipped: no Supabase credentials')
      return {
        status: 'skipped',
        reason: 'no_supabase_credentials',
        rows: 0,
        latestDate: null,
        reportDate: null,
        missing: [],
        durationMs: Date.now() - started,
      }
    }
    throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
  }

  const { data: indicatorRows, error: indicatorError } = await supabase
    .from('indicators')
    .select('id,unit')
    .in('id', allowedIds)
  if (indicatorError) throw new Error(`indicators: ${indicatorError.message}`)

  const { data: metaRows, error: metaError } = await supabase
    .from('report_meta')
    .select('report_date')
    .order('report_date', { ascending: false })
    .limit(1)
  if (metaError) throw new Error(`report_meta: ${metaError.message}`)
  const reportDate = metaRows?.[0]?.report_date ?? null
  if (!reportDate) throw new Error('report_meta has no report_date to anchor observations')

  const present = new Set((indicatorRows ?? []).map((row) => row.id))
  const queryIds = allowedIds.filter((id) => present.has(id))
  const { latestByIndicator, errors } = await latestPoints(supabase, queryIds, concurrency, logger)

  const built = buildObservationRows({
    indicators: indicatorRows ?? [],
    latestByIndicator,
    reportDate,
    nowIso,
    allowedIds,
  })
  const missing = [...built.missing, ...errors.map((row) => ({ ...row, reason: 'series_query_failed' }))]
  if (!built.rows.length) {
    throw new Error(`observations produced no rows (report_date=${reportDate}, missing=${missing.length})`)
  }
  if (!dryRun) await upsertBatches(supabase, built.rows, logger)

  const latestDate =
    built.rows
      .map((row) => row.reference_period)
      .filter(Boolean)
      .sort()
      .at(-1) ?? null
  const status = missing.length ? 'partial' : 'ok'
  logger.log(
    `observations ${dryRun ? 'dry-run' : 'write'}: rows=${built.rows.length} report_date=${reportDate} latest=${latestDate ?? 'none'} missing=${missing.length}`,
  )
  return {
    status,
    rows: built.rows.length,
    reportDate,
    latestDate,
    missing,
    durationMs: Date.now() - started,
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const result = await syncObservations({ dryRun })
  console.log(JSON.stringify(result))
  if (result.status !== 'ok') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
