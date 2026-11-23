/**
 * HTTP sync for non-FUTU daily series (FRED + Cboe + OKX), upserting into
 * public.series_1y and public.series_ohlc via the service-role key.
 *
 *   node scripts/sync/http.mjs [--dry-run] [--full]
 *
 * Reads SUPABASE_URL (or VITE_SUPABASE_URL) + SUPABASE_SERVICE_ROLE_KEY from
 * the environment / .env. FRED uses the public fredgraph.csv endpoint (no API
 * key); Cboe uses the public daily-history CSVs; BTC uses the OKX public
 * candles endpoint (Binance/Kraken are geo-blocked from some networks).
 * Derived series are computed in-script:
 *   t10y2y = FRED DGS10 - FRED DGS2
 *   vixeq_vix_ratio = Cboe VIXEQ / Cboe VIX
 * CNBC US2Y (Tradeweb) provides a fresher previous-day close than FRED's DGS2;
 * it is used only to fill the latest dgs2 gap (never to rewrite FRED history).
 * The freshest t10y2y is then computed from the dashboard's dgs10 (FUTU) and the
 * CNBC dgs2 close when both exist on the same trade date.
 * Commodities (gold/wti/brent) are not here: they are sourced from FUTU
 * futures (US.GCmain / US.CLmain / US.BZmain) by the scheduled automation.
 */
import { createClient } from '@supabase/supabase-js'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

const CNBC_US2Y_URL =
  'https://quote.cnbc.com/quote-html-webservice/quote.htm?partnerId=2&requestMethod=quick&exthrs=1&noform=1&fund=1&output=json&symbols=US2Y'

// FRED series id -> dashboard indicator_id. dgs10_fred is only used to derive t10y2y.
const FRED = [
  ['DGS2', 'dgs2'],
  ['DGS10', 'dgs10_fred'],
  ['DFII10', 'dfii10'],
  ['T10YIE', 't10yie'],
  ['T5YIE', 't5yie'],
  ['BAMLH0A0HYM2', 'hy_oas'],
  ['BAMLC0A0CM', 'ig_oas'],
]

// Cboe daily history file -> dashboard indicator_id.
const CBOE_OHLC = [['VIX_History.csv', 'vix_cboe']] // Date,OPEN,HIGH,LOW,CLOSE
const CBOE_CLOSE = [
  ['VIXEQ_History.csv', 'vixeq'], // DATE,VALUE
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

export function normalizeDate(d) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(d).trim())
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
  return String(d).trim()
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

export function parseOhlcCsv(text) {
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
    const date = normalizeDate(cols[di])
    const close = Number(cols[ci])
    if (!date || !Number.isFinite(close)) continue
    const num = (i) => (i >= 0 && cols[i] !== '' ? Number(cols[i]) : null)
    rows.push({ date, open: num(oi), high: num(hi), low: num(li), close })
  }
  return rows
}

export function parseCloseCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = lines[0].split(',').map((h) => h.trim().toUpperCase())
  const di = header.findIndex((h) => /DATE/.test(h))
  const vi = di === 0 ? 1 : header.findIndex((h, i) => i !== di && h)
  if (di < 0 || vi < 0) return []
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = line.split(',').map((c) => c.trim())
    const date = normalizeDate(cols[di])
    const value = Number(cols[vi])
    if (!date || !Number.isFinite(value)) continue
    rows.push({ date, value })
  }
  return rows
}

export function parseOkxCandles(json) {
  const data = json?.data
  if (!Array.isArray(data)) return []
  return data
    .filter((k) => Array.isArray(k) && k.length >= 5)
    .map((k) => ({
      date: new Date(Number(k[0])).toISOString().slice(0, 10),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5] ?? 0),
    }))
    .filter((r) => Number.isFinite(r.close))
    .reverse()
}

export function parseCnbcQuote(json) {
  const q = json?.QuickQuoteResult?.QuickQuote?.[0]
  if (!q) return null
  const value = Number(q.previous_day_closing)
  if (!Number.isFinite(value)) return null
  return {
    symbol: String(q.symbol ?? 'US2Y'),
    exchange: String(q.exchange ?? ''),
    previousClose: value,
    lastTime: String(q.last_time ?? ''),
  }
}

export function previousTradingDay(dateStr) {
  const base = String(dateStr).slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return null
  const d = new Date(`${base}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) return null
  do {
    d.setUTCDate(d.getUTCDate() - 1)
  } while (d.getUTCDay() === 0 || d.getUTCDay() === 6)
  return d.toISOString().slice(0, 10)
}

export function buildDerived({ dgs10, dgs2, vix, vixeq }) {
  const t10y2y = []
  const d2 = new Map(dgs2.map((r) => [r.date, r.value]))
  for (const row of dgs10) {
    const leg = d2.get(row.date)
    if (leg != null) t10y2y.push({ date: row.date, value: Number((row.value - leg).toFixed(6)) })
  }
  const ratio = []
  const v = new Map(vix.map((r) => [r.date, r.close]))
  for (const row of vixeq) {
    const c = v.get(row.date)
    if (c) ratio.push({ date: row.date, value: Number((row.value / c).toFixed(6)) })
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

async function fetchCnbcUs2Y() {
  const json = await fetchJson(CNBC_US2Y_URL)
  const quote = parseCnbcQuote(json)
  if (!quote) return null
  const date = previousTradingDay(quote.lastTime)
  if (!date) return null
  return { date, value: quote.previousClose, exchange: quote.exchange, symbol: quote.symbol }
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

  const ohlc = new Map()
  for (const [file, indicatorId] of CBOE_OHLC) {
    try {
      const text = await fetchText(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`)
      ohlc.set(indicatorId, parseOhlcCsv(text))
      console.log(`cboe ${file} -> ${indicatorId} ${ohlc.get(indicatorId).length} rows`)
    } catch (err) {
      console.warn(`cboe ${file} failed: ${err instanceof Error ? err.message : err}`)
      ohlc.set(indicatorId, [])
    }
  }

  const close = new Map()
  for (const [file, indicatorId] of CBOE_CLOSE) {
    try {
      const text = await fetchText(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`)
      close.set(indicatorId, parseCloseCsv(text))
      console.log(`cboe ${file} -> ${indicatorId} ${close.get(indicatorId).length} rows`)
    } catch (err) {
      console.warn(`cboe ${file} failed: ${err instanceof Error ? err.message : err}`)
      close.set(indicatorId, [])
    }
  }

  let btcRows = []
  try {
    const json = await fetchJson('https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1D&limit=300')
    btcRows = parseOkxCandles(json)
    console.log(`okx BTC-USDT ${btcRows.length} rows`)
  } catch (err) {
    console.warn(`okx BTC-USDT failed: ${err instanceof Error ? err.message : err}`)
  }

  let cnbc = null
  try {
    cnbc = await fetchCnbcUs2Y()
    console.log(`cnbc US2Y ${cnbc?.date ?? 'n/a'} close=${cnbc?.value ?? '-'} (${cnbc?.exchange ?? '-'})`)
  } catch (err) {
    console.warn(`cnbc US2Y failed: ${err instanceof Error ? err.message : err}`)
  }

  // CNBC only fills the freshest gap; it never rewrites dates FRED already covers.
  const fredDgs2 = fredRows.get('dgs2') ?? []
  const fredDgs2Max = fredDgs2.map((r) => r.date).sort().at(-1) ?? ''
  const cnbcOverride = cnbc && cnbc.date > fredDgs2Max ? cnbc : null

  const derived = buildDerived({
    dgs10: fredRows.get('dgs10_fred') ?? [],
    dgs2: fredRows.get('dgs2') ?? [],
    vix: ohlc.get('vix_cboe') ?? [],
    vixeq: close.get('vixeq') ?? [],
  })

  const series1y = [
    ...series1yRows('dgs2', fredRows.get('dgs2') ?? []),
    ...series1yRows('dfii10', fredRows.get('dfii10') ?? []),
    ...series1yRows('t10yie', fredRows.get('t10yie') ?? []),
    ...series1yRows('t5yie', fredRows.get('t5yie') ?? []),
    ...series1yRows('hy_oas', fredRows.get('hy_oas') ?? []),
    ...series1yRows('ig_oas', fredRows.get('ig_oas') ?? []),
    ...series1yRows('vixeq', close.get('vixeq') ?? []),
    ...series1yRows('skew', close.get('skew') ?? []),
    ...series1yRows('dspx', close.get('dspx') ?? []),
    ...series1yRows('btc', btcRows.map((r) => ({ date: r.date, value: r.close }))),
    ...series1yRows('t10y2y', derived.t10y2y),
    ...series1yRows('vixeq_vix_ratio', derived.vixeq_vix_ratio),
  ]

  if (cnbcOverride) {
    series1y.push({ indicator_id: 'dgs2', date: cnbcOverride.date, value: cnbcOverride.value })
  }

  const seriesOhlc = [...seriesOhlcRows('btc', btcRows)]

  if (dryRun) {
    const latest = (rows) => (rows.length ? rows.map((r) => r.date).sort().at(-1) : 'none')
    for (const [ind, rows] of [...fredRows.entries()].filter(([i]) => i !== 'dgs10_fred')) {
      console.log(`dry-run ${ind} latest=${latest(rows)} n=${rows.length}`)
    }
    for (const [ind, rows] of close) console.log(`dry-run ${ind} latest=${latest(rows)} n=${rows.length}`)
    console.log(`dry-run btc latest=${latest(btcRows)} n=${btcRows.length}`)
    console.log(`dry-run t10y2y n=${derived.t10y2y.length} vixeq_vix_ratio n=${derived.vixeq_vix_ratio.length}`)
    console.log(
      `dry-run cnbc US2Y ${cnbc?.date ?? 'none'} close=${cnbc?.value ?? '-'} override=${cnbcOverride ? 'yes' : 'no'}`,
    )
    process.exit(0)
  }

  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  if (cnbcOverride) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('value')
      .eq('indicator_id', 'dgs10')
      .eq('date', cnbcOverride.date)
      .limit(1)
    if (error) throw new Error(`dgs10 lookup: ${error.message}`)
    const dgs10 = data?.[0]?.value
    if (dgs10 != null && Number.isFinite(Number(dgs10))) {
      const spread = Number((Number(dgs10) - cnbcOverride.value).toFixed(6))
      series1y.push({ indicator_id: 't10y2y', date: cnbcOverride.date, value: spread })
      console.log(`t10y2y override ${cnbcOverride.date} = ${dgs10} - ${cnbcOverride.value} = ${spread}`)
    } else {
      console.warn(`t10y2y override skipped: no dgs10 for ${cnbcOverride.date}`)
    }
  }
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
