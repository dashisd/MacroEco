/**
 * Audit stored spread series against their component series.
 *
 * Every spread in series_1y is derived as `left - right` by scripts/sync/http.mjs.
 * This script re-reads the components from the database and recomputes each
 * spread for the trailing window, reporting:
 *   - mismatch: stored value disagrees with left - right
 *   - missing : components exist on a date but the spread row does not
 *   - orphan  : spread row exists but a component is absent
 *
 *   node scripts/audit-spreads.mjs [--days 120] [--dry-run]
 *
 * Exit code is 1 when any mismatch/orphan is found.
 */
import { createClient } from '@supabase/supabase-js'
import { pathToFileURL } from 'node:url'
import { loadEnvFile } from './sync/http.mjs'

export const SPREAD_DEFINITIONS = Object.freeze({
  t1y3m: ['dgs1', 'dgs3m'],
  t2y1y: ['dgs2', 'dgs1'],
  t10y2y: ['dgs10', 'dgs2'],
  t30y10y: ['dgs30', 'dgs10'],
  hy_ig: ['hy_oas', 'ig_oas'],
  sofr_iorb: ['sofr', 'iorb'],
  sofr_effr: ['sofr', 'effr'],
})

const TOLERANCE = 1e-6
const PAGE = 1000

async function readSeries(supabase, indicatorId, since) {
  const points = new Map()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('date,value')
      .eq('indicator_id', indicatorId)
      .gte('date', since)
      .order('date', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`${indicatorId}: ${error.message}`)
    for (const row of data ?? []) {
      if (row.value == null) continue
      points.set(row.date, Number(row.value))
    }
    if (!data || data.length < PAGE) break
  }
  return points
}

export function auditSpread(spreadId, leftId, rightId, left, right, stored) {
  const mismatches = []
  const missing = []
  const orphans = []
  for (const [date, value] of stored) {
    const l = left.get(date)
    const r = right.get(date)
    if (l == null || r == null) {
      orphans.push({ spread: spreadId, date })
      continue
    }
    const expected = Number((l - r).toFixed(6))
    if (Math.abs(expected - value) > TOLERANCE) {
      mismatches.push({ spread: spreadId, date, stored: value, expected, left: l, right: r })
    }
  }
  for (const [date] of left) {
    if (right.get(date) == null) continue
    if (!stored.has(date)) missing.push({ spread: spreadId, date })
  }
  return { mismatches, missing, orphans }
}

export async function auditSpreads({ supabase, days = 120, now = new Date(), logger = console } = {}) {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10)
  const ids = new Set(Object.entries(SPREAD_DEFINITIONS).flatMap(([spread, [l, r]]) => [spread, l, r]))
  const cache = new Map()
  for (const id of ids) cache.set(id, await readSeries(supabase, id, since))

  const report = []
  const mismatch = []
  const missing = []
  const orphans = []
  for (const [spreadId, [leftId, rightId]] of Object.entries(SPREAD_DEFINITIONS)) {
    const stored = cache.get(spreadId)
    const result = auditSpread(
      spreadId,
      leftId,
      rightId,
      cache.get(leftId),
      cache.get(rightId),
      stored,
    )
    const latest = [...stored.keys()].sort().at(-1) ?? null
    report.push({
      spread: spreadId,
      formula: `${leftId} - ${rightId}`,
      rows: stored.size,
      latest,
      latestValue: latest ? stored.get(latest) : null,
    })
    mismatch.push(...result.mismatches)
    missing.push(...result.missing)
    orphans.push(...result.orphans)
  }

  logger.table?.(report)
  if (!logger.table) for (const row of report) logger.log(row)
  for (const row of missing) logger.warn(`missing ${row.spread} ${row.date}`)
  for (const row of mismatch) logger.error(`mismatch ${row.spread} ${row.date}: stored=${row.stored} expected=${row.expected}`)
  for (const row of orphans) logger.error(`orphan ${row.spread} ${row.date}`)
  logger.log(
    `spread audit since=${since} formulas=${report.length} mismatches=${mismatch.length} missing=${missing.length} orphans=${orphans.length}`,
  )
  return { since, report, mismatches: mismatch, missing, orphans }
}

async function main() {
  const argv = process.argv.slice(2)
  const daysArg = argv.indexOf('--days')
  const days = daysArg >= 0 ? Number(argv[daysArg + 1]) : 120
  loadEnvFile('.')
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
  const supabase = createClient(url, key, { auth: { persistSession: false } })
  const result = await auditSpreads({ supabase, days })
  if (result.mismatches.length || result.orphans.length) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
