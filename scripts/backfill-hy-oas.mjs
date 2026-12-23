/**
 * Backfill a daily OAS series (default: HY OAS / FRED BAMLH0A0HYM2) into
 * public.series_1y, from either a FRED CSV export or the FRED API.
 *
 * The database always wins: dates that already exist are never modified. Only
 * dates missing from the database are inserted, so re-running is safe and
 * reports `inserted=0`.
 *
 *   node scripts/backfill-hy-oas.mjs --file <csv> [--indicator hy_oas] [--dry-run]
 *   node scripts/backfill-hy-oas.mjs --fred [BAMLH0A0HYM2] [--indicator hy_oas] [--dry-run]
 *
 * FRED API mode reads FRED_API_KEY from the environment / .env and never prints
 * it. FRED missing values (".") and invalid rows are skipped.
 */
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadEnvFile } from './db-admin.mjs'

const DEFAULT_INDICATOR = 'hy_oas'
const DEFAULT_FRED_SERIES = 'BAMLH0A0HYM2'
const BATCH_SIZE = 500
const PAGE_SIZE = 1000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function parseDate(value) {
  if (!DATE_RE.test(value)) return null
  const d = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return null
  // Reject rollovers such as 2021-02-30.
  if (d.toISOString().slice(0, 10) !== value) return null
  return value
}

function newStats() {
  return {
    dataRows: 0,
    blank: 0,
    invalidDate: 0,
    missingValue: 0,
    invalidValue: 0,
    duplicateInSource: 0,
  }
}

function emptySeries(indicatorId) {
  return { byDate: new Map(), stats: newStats(), indicatorId }
}

/** Add one raw (date, value) pair, skipping blanks / invalid / duplicates. */
function addRawPoint(series, rawDate, rawValue) {
  const { byDate, stats, indicatorId } = series
  stats.dataRows++
  const dateText = String(rawDate ?? '').trim().replace(/^"|"$/g, '')
  const valueText = String(rawValue ?? '').trim().replace(/^"|"$/g, '')

  if (dateText === '' && valueText === '') {
    stats.blank++
    return
  }
  const date = parseDate(dateText)
  if (!date) {
    stats.invalidDate++
    return
  }
  if (valueText === '' || valueText === '.' || valueText.toUpperCase() === 'NA') {
    stats.missingValue++
    return
  }
  const value = Number(valueText)
  if (!Number.isFinite(value)) {
    stats.invalidValue++
    return
  }
  if (byDate.has(date)) {
    stats.duplicateInSource++
    return
  }
  byDate.set(date, { indicator_id: indicatorId, date, value })
}

function toRows(series) {
  return [...series.byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/** Parse a FRED CSV export (header: DATE or observation_date, then the series id). */
export function parseFredCsv(text, indicatorId = DEFAULT_INDICATOR) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const headerIdx = lines.findIndex((line) => line.trim() !== '')
  if (headerIdx < 0) throw new Error('CSV is empty')

  const header = lines[headerIdx].split(',').map((h) => h.trim().replace(/^"|"$/g, ''))
  const dateIdx = header.findIndex((h) => ['DATE', 'OBSERVATION_DATE'].includes(h.toUpperCase()))
  if (dateIdx < 0) throw new Error(`CSV header has no DATE column: ${header.join(',')}`)
  const valueIdx = header.findIndex((_, i) => i !== dateIdx)
  if (valueIdx < 0) throw new Error('CSV header has no value column')

  const series = emptySeries(indicatorId)
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const raw = lines[i]
    if (raw == null || raw.trim() === '') continue
    const cells = raw.split(',')
    addRawPoint(series, cells[dateIdx], cells[valueIdx])
  }
  return { rows: toRows(series), stats: series.stats }
}

/** Parse a FRED API JSON payload. */
export function parseFredObservations(json, indicatorId = DEFAULT_INDICATOR) {
  const observations = json?.observations
  if (!Array.isArray(observations)) throw new Error('FRED response has no observations array')
  const series = emptySeries(indicatorId)
  for (const obs of observations) addRawPoint(series, obs?.date, obs?.value)
  return { rows: toRows(series), stats: series.stats }
}

/** Fetch the full history of a series from the FRED API. */
async function fetchFredObservations(seriesId, apiKey) {
  const params = new URLSearchParams({
    series_id: seriesId,
    api_key: apiKey,
    file_type: 'json',
    sort_order: 'asc',
    limit: '100000',
  })
  const res = await fetch(`https://api.stlouisfed.org/fred/series/observations?${params}`)
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`FRED API ${res.status} for ${seriesId}: ${body.slice(0, 200)}`)
  }
  return res.json()
}

async function fetchExistingDates(supabase, indicatorId, from, to) {
  const existing = new Set()
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('date')
      .eq('indicator_id', indicatorId)
      .gte('date', from)
      .lte('date', to)
      .order('date', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)
    if (error) throw new Error(`read existing dates: ${error.message}`)
    for (const row of data ?? []) existing.add(row.date)
    if (!data || data.length < PAGE_SIZE) break
  }
  return existing
}

async function insertMissing(supabase, rows) {
  let inserted = 0
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE)
    const { error } = await supabase.from('series_1y').insert(chunk)
    if (!error) {
      inserted += chunk.length
      continue
    }
    // 23505 = unique_violation (concurrent writer); fall back to insert-ignore.
    if (error.code === '23505') {
      const { error: ignoreError } = await supabase
        .from('series_1y')
        .upsert(chunk, { onConflict: 'indicator_id,date', ignoreDuplicates: true })
      if (ignoreError) throw new Error(`insert (ignore duplicates): ${ignoreError.message}`)
      continue
    }
    throw new Error(`insert batch starting ${chunk[0]?.date}: ${error.message}`)
  }
  return inserted
}

async function summarize(supabase, indicatorId, from, to) {
  const count = async (applyFilters) => {
    const { count: n, error } = await applyFilters(
      supabase.from('series_1y').select('*', { count: 'exact', head: true }).eq('indicator_id', indicatorId),
    )
    if (error) throw new Error(`count: ${error.message}`)
    return n ?? 0
  }

  const total = await count((q) => q)

  const first = await supabase
    .from('series_1y')
    .select('date')
    .eq('indicator_id', indicatorId)
    .order('date', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (first.error) throw new Error(`min date: ${first.error.message}`)

  const last = await supabase
    .from('series_1y')
    .select('date')
    .eq('indicator_id', indicatorId)
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (last.error) throw new Error(`max date: ${last.error.message}`)

  const pre2023 = await count((q) => q.lt('date', '2023-01-01'))
  const inRange = await count((q) => q.gte('date', from).lte('date', to))

  return {
    total,
    earliest: first.data?.date ?? null,
    latest: last.data?.date ?? null,
    pre2023,
    inRange,
  }
}

/** Report internal gaps of more than 5 calendar days between consecutive dates. */
async function findGaps(supabase, indicatorId) {
  const dates = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('date')
      .eq('indicator_id', indicatorId)
      .order('date', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)
    if (error) throw new Error(`read all dates: ${error.message}`)
    for (const row of data ?? []) dates.push(row.date)
    if (!data || data.length < PAGE_SIZE) break
  }
  const gaps = []
  for (let i = 1; i < dates.length; i++) {
    const prev = Date.parse(`${dates[i - 1]}T00:00:00Z`)
    const next = Date.parse(`${dates[i]}T00:00:00Z`)
    const days = Math.round((next - prev) / 86400000)
    if (days > 5) gaps.push({ from: dates[i - 1], to: dates[i], missingDays: days - 1 })
  }
  return gaps
}

async function verifySamples(supabase, indicatorId, rows) {
  const picks = [rows[0], rows[Math.floor(rows.length / 2)], rows[rows.length - 1]].filter(Boolean)
  const results = []
  for (const pick of picks) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('date,value')
      .eq('indicator_id', indicatorId)
      .eq('date', pick.date)
      .maybeSingle()
    if (error) throw new Error(`sample ${pick.date}: ${error.message}`)
    results.push({
      date: pick.date,
      source: pick.value,
      db: data?.value ?? null,
      match: data ? Number(data.value) === pick.value : false,
    })
  }
  return results
}

function usage() {
  console.error(
    [
      'usage:',
      '  node scripts/backfill-hy-oas.mjs --file <csv> [--indicator hy_oas] [--dry-run]',
      '  node scripts/backfill-hy-oas.mjs --fred [SERIES_ID] [--indicator hy_oas] [--dry-run]',
    ].join('\n'),
  )
}

async function main() {
  loadEnvFile()

  let file = null
  let fredSeries = null
  let indicatorId = DEFAULT_INDICATOR
  let dryRun = false
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--file') file = args[++i]
    else if (a === '--indicator') indicatorId = args[++i]
    else if (a === '--dry-run') dryRun = true
    else if (a === '--fred') {
      const next = args[i + 1]
      if (next && !next.startsWith('--')) {
        fredSeries = next
        i++
      } else {
        fredSeries = DEFAULT_FRED_SERIES
      }
    }
  }

  if (!file && !fredSeries) {
    usage()
    process.exit(1)
  }

  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing (check .env)')

  let rows
  let stats
  if (fredSeries) {
    const apiKey = process.env.FRED_API_KEY
    if (!apiKey) throw new Error('FRED_API_KEY missing (check .env)')
    console.log(`source=fred series=${fredSeries}`)
    ;({ rows, stats } = parseFredObservations(await fetchFredObservations(fredSeries, apiKey), indicatorId))
  } else {
    console.log(`source=csv file=${file}`)
    ;({ rows, stats } = parseFredCsv(readFileSync(file, 'utf8'), indicatorId))
  }

  if (rows.length === 0) throw new Error('no valid rows to import')
  const from = rows[0].date
  const to = rows[rows.length - 1].date

  console.log(`range=${from}..${to} validRows=${rows.length}`)
  console.log(
    `skipped blank=${stats.blank} invalidDate=${stats.invalidDate} missingValue=${stats.missingValue} invalidValue=${stats.invalidValue} duplicateInSource=${stats.duplicateInSource}`,
  )

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const existing = await fetchExistingDates(supabase, indicatorId, from, to)
  const missing = rows.filter((row) => !existing.has(row.date))
  console.log(
    `indicator=${indicatorId} existingInRange=${existing.size} missing=${missing.length} existingSkipped=${rows.length - missing.length}`,
  )

  if (dryRun) {
    console.log('dry-run: no rows written')
    return
  }

  const inserted = await insertMissing(supabase, missing)
  console.log(`inserted=${inserted}`)

  const summary = await summarize(supabase, indicatorId, from, to)
  console.log(
    `db total=${summary.total} earliest=${summary.earliest} latest=${summary.latest} pre2023=${summary.pre2023} inSourceRange=${summary.inRange}`,
  )

  for (const sample of await verifySamples(supabase, indicatorId, rows)) {
    console.log(`sample ${sample.date} source=${sample.source} db=${sample.db} match=${sample.match}`)
  }

  for (const gap of await findGaps(supabase, indicatorId)) {
    console.log(`gap ${gap.from} -> ${gap.to} missingDays=${gap.missingDays}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}