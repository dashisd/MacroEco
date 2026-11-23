/**
 * HTTP sync for non-FUTU daily series (FRED + Cboe + Binance), upserting into
 * public.series_1y and public.series_ohlc via the service-role key.
 *
 *   node scripts/sync/http.mjs [--dry-run] [--full]
 *
 * Reads SUPABASE_URL (or VITE_SUPABASE_URL) + SUPABASE_SERVICE_ROLE_KEY from
 * the environment / .env. FRED uses the public fredgraph.csv endpoint (no API
 * key); Cboe uses the public daily-history CSVs; BTC uses the public Binance
 * klines endpoint. Derived series are computed in-script:
 *   t10y2y = DGS10 - DGS2
 *   vixeq_vix_ratio = VIXEQ / VIX
 */
import { createClient } from '@supabase/supabase-js'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

// FRED series id -> dashboard indicator_id. dgs10_fred is only used to derive t10y2y.
const FRED = [
  ['DGS2', 'dgs2'],
  ['DGS10', 'dgs10_fred'],
  ['DFII10', 'dfii10'],
  ['T10YIE', 't10yie'],
  ['T5YIE', 't5yie'],
  ['BAMLH0A0HYM2', 'hy_oas'],
  ['BAMLC0A0CM', 'ig_oas'],
  ['DCOILWTICO', 'wti'],
  ['DCOILBRENTEU', 'brent'],
  ['GOLDAMGBD228NLBM', 'gold_comex'],
]

// Cboe daily history file -> dashboard indicator_id. vix is fetched for the ratio.
const CBOE = [
  ['VIX_History.csv', 'vix_cboe'],
  ['VIXEQ_History.csv', 'vixeq'],
  ['SKEW_History.csv', 'skew'],
  ['DSPX_History.csv', 'dspx'],
]

export function loadEnvFile(dir = '.') {
  const path = resolve(dir, '.env')
  if (!existsSync(path)) return
  const text = readFileSync(path, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value
  }
}

export function parseFredCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = lines[0].split(',').map((h) => h.trim())
  const dateIdx = header.findIndex((h) => /date/i.test(h))
  if (dateIdx < 0) return []
  const valIdx = dateIdx === 0 ? 1 : header.findIndex((h, i) => i !== dateIdx && h)
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = line.split(',')
    const date = (cols[dateIdx] ?? '').trim()
    const raw = (cols[valIdx] ?? '').trim()
    if (!date || raw === '' || raw === '.') continue
    const value = Number(raw)
    if (!Number.isFinite(value)) continue
    rows.push({ date, value })
  }
  return rows
}

export function parseCboeCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = lines[0].split(',').map((h) => h.trim().toUpperCase())
  const find = (names) => names.map((n) => header.indexOf(n)).find((i) => i >= 0)
  const di = find(['DATE'])
  const oi = find(['OPEN'])
  const hi = find(['HIGH'])
  const li = find(['LOW'])
  const ci = find(['CLOSE'])
  if (di < 0 || ci < 0) return []
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = line.split(',').map((c) => c.trim())
    const date = cols[di]
    const close = Number(cols[ci])
    if (!date || !Number.isFinite(close)) continue
    const num = (i) => (i >= 0 && cols[i] !== '' ? Number(cols[i]) : null)
    rows.push({ date, open: num(oi), high: num(hi), low: num(li), close })
  }
  return rows
}

export function parseBinanceKlines(json) {
  if (!Array.isArray(json)) return []
  return json
    .filter((k) => Array.isArray(k) && k.length >= 6)
    .map((k) => ({
      date: new Date(k[0]).toISOString().slice(0, 10),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
    }))
    .filter((r) => Number.isFinite(r.close))
}

function byDate(rows) {
  return new Map(rows.map((r) => [r.date, r]))
}

export function buildDerived({ dgs10, dgs2, vix, vixeq }) {
  const t10y2y = []
  const d2 = byDate(dgs2)
  for (const row of dgs10) {
    const leg = d2.get(row.date)
    if (leg) t10y2y.push({ date: row.date, value: Number((row.value - leg.value).toFixed(6)) })
  }
  const ratio = []
  const v = byDate(vix)
  for (const row of vixeq) {
    const leg = v.get(row.date)
    if (leg && leg.close !== 0) ratio.push({ date: row.date, value: Number((row.close / leg.close).toFixed(6)) })
  }
  return { t10y2y, vixeq_vix_ratio: ratio }
}

function series1yRows(indicatorId, rows) {
  return rows.map((r) => ({ indicator_id: indicatorId, date: r.date, value: r.value }))
}

function seriesOhlcRows(indicatorId, rows) {
  return rows
    .filter((r) => r.close != null)
    .map((r) => ({ indicator_id: indicatorId, date: r.date, open: r.open, high: r.high, low: r.low, close: r.close }))
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } })
  if (!res.ok) throw new Error(`http ${res.status} ${url}`)
  return res.text()
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
  if (!res.ok) throw new Error(`http ${res.status} ${url}`)
  return res.json()
}

async function upsertBatches(supabase, table, rows, onConflict) {
  const batch = 400
  for (let i = 0; i < rows.length; i += batch) {
    const chunk = rows.slice(i, i + batch)
    const { error } = await supabase.from(table).upsert(chunk, { onConflict })
    if (error) throw new Error(`${table}: ${error.message}`)
  }
  console.log(`upserted ${table} ${rows.length}`)
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!dryRun && (!url || !key)) {
    console.error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
    process.exit(1)
  }

  const fredRows = new Map()
  for (const [series, indicatorId] of FRED) {
    try {
      const text = await fetchText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${series}`)
      fredRows.set(indicatorId, parseFredCsv(text))
      console.log(`fred ${series} -> ${indicatorId} ${fredRows.get(indicatorId).length} rows`)
    } catch (err) {
      console.warn(`fred ${series} failed: ${err instanceof Error ? err.message : err}`)
      fredRows.set(indicatorId, [])
    }
  }

  const cboeRows = new Map()
  for (const [file, indicatorId] of CBOE) {
    try {
      const text = await fetchText(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`)
      cboeRows.set(indicatorId, parseCboeCsv(text))
      console.log(`cboe ${file} -> ${indicatorId} ${cboeRows.get(indicatorId).length} rows`)
    } catch (err) {
      console.warn(`cboe ${file} failed: ${err instanceof Error ? err.message : err}`)
      cboeRows.set(indicatorId, [])
    }
  }

  let btcRows = []
  try {
    const json = await fetchJson('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1000')
    btcRows = parseBinanceKlines(json)
    console.log(`binance BTCUSDT ${btcRows.length} rows`)
  } catch (err) {
    console.warn(`binance BTCUSDT failed: ${err instanceof Error ? err.message : err}`)
  }

  const derived = buildDerived({
    dgs10: fredRows.get('dgs10_fred') ?? [],
    dgs2: fredRows.get('dgs2') ?? [],
    vix: cboeRows.get('vix_cboe') ?? [],
    vixeq: cboeRows.get('vixeq') ?? [],
  })

  const series1y = [
    ...series1yRows('dgs2', fredRows.get('dgs2') ?? []),
    ...series1yRows('dfii10', fredRows.get('dfii10') ?? []),
    ...series1yRows('t10yie', fredRows.get('t10yie') ?? []),
    ...series1yRows('t5yie', fredRows.get('t5yie') ?? []),
    ...series1yRows('hy_oas', fredRows.get('hy_oas') ?? []),
    ...series1yRows('ig_oas', fredRows.get('ig_oas') ?? []),
    ...series1yRows('wti', fredRows.get('wti') ?? []),
    ...series1yRows('brent', fredRows.get('brent') ?? []),
    ...series1yRows('gold_comex', fredRows.get('gold_comex') ?? []),
    ...series1yRows('vixeq', cboeRows.get('vixeq') ?? []),
    ...series1yRows('skew', cboeRows.get('skew') ?? []),
    ...series1yRows('dspx', cboeRows.get('dspx') ?? []),
    ...series1yRows('btc', btcRows),
    ...series1yRows('t10y2y', derived.t10y2y),
    ...series1yRows('vixeq_vix_ratio', derived.vixeq_vix_ratio),
  ]

  const seriesOhlc = [
    ...seriesOhlcRows('dgs2', fredRows.get('dgs2') ?? []),
    ...seriesOhlcRows('dfii10', fredRows.get('dfii10') ?? []),
    ...seriesOhlcRows('t10yie', fredRows.get('t10yie') ?? []),
    ...seriesOhlcRows('t5yie', fredRows.get('t5yie') ?? []),
    ...seriesOhlcRows('hy_oas', fredRows.get('hy_oas') ?? []),
    ...seriesOhlcRows('ig_oas', fredRows.get('ig_oas') ?? []),
    ...seriesOhlcRows('wti', fredRows.get('wti') ?? []),
    ...seriesOhlcRows('brent', fredRows.get('brent') ?? []),
    ...seriesOhlcRows('gold_comex', fredRows.get('gold_comex') ?? []),
    ...seriesOhlcRows('vixeq', cboeRows.get('vixeq') ?? []),
    ...seriesOhlcRows('skew', cboeRows.get('skew') ?? []),
    ...seriesOhlcRows('dspx', cboeRows.get('dspx') ?? []),
    ...seriesOhlcRows('btc', btcRows),
  ]

  if (dryRun) {
    const latest = (rows) => (rows.length ? rows.map((r) => r.date).sort().at(-1) : 'none')
    for (const [ind, rows] of [...fredRows.entries()].filter(([i]) => !i.endsWith('_fred') && i !== 'vix_cboe')) {
      console.log(`dry-run ${ind} latest=${latest(rows)} n=${rows.length}`)
    }
    console.log(`dry-run t10y2y n=${derived.t10y2y.length} vixeq_vix_ratio n=${derived.vixeq_vix_ratio.length} btc n=${btcRows.length}`)
    process.exit(0)
  }

  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  await upsertBatches(supabase, 'series_1y', series1y, 'indicator_id,date')
  await upsertBatches(supabase, 'series_ohlc', seriesOhlc, 'indicator_id,date')
  console.log('http sync complete')
}

loadEnvFile()
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
