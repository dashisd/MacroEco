/**
 * HTTP sync for non-FUTU daily series, upserting into public.series_1y and
 * public.series_ohlc through the service-role key.
 *
 *   node scripts/sync/http.mjs [--dry-run] [--full]
 *   import { syncHttp } from "./scripts/sync/http.mjs"
 *
 * Sources:
 *   U.S. Treasury daily par yield curve: 3M / 1Y / 2Y / 10Y / 30Y
 *   U.S. Treasury daily par real yield curve: 5Y / 10Y TIPS
 *   NY Fed Markets API: SOFR / EFFR
 *   NY Fed ACM term premium workbook: 10Y (ACMTP10)
 *   FRED: IORB, T10YIE, T5YIE, HY OAS, IG OAS
 *   Cboe: VIX / VIXEQ / SKEW / DSPX
 *   OKX: BTC-USDT
 *
 * Derived in-script, long end minus short end:
 *   t1y3m = dgs1 - dgs3m
 *   t2y1y = dgs2 - dgs1
 *   t10y2y = dgs10 - dgs2
 *   t30y10y = dgs30 - dgs10
 *   sofr_iorb = sofr - iorb
 *   sofr_effr = sofr - effr
 *   hy_ig = hy_oas - ig_oas
 *   vixeq_vix_ratio = VIXEQ / VIX
 *   fed_net_liq = WALCL/1000 - WTREGEN/1000 - RRPONTSYD (weekly sample)
 *
 * 10Y BEI stays on FRED T10YIE; it is deliberately not recomputed here.
 * Daily mode refreshes the current and previous Treasury year plus recent
 * NY Fed observations. --full backfills every source from 2008 onward.
 */
import { createClient } from '@supabase/supabase-js'
import { loadEnvFile } from '../lib/env.mjs'

export { loadEnvFile }
import { pathToFileURL } from 'node:url'
import * as XLSX from 'xlsx'
import { incrementalUpsert } from '../lib/incremental-upsert.mjs'
import { ensureNetworkProxy } from '../lib/net-proxy.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

const HISTORY_START = '2008-01-01'
const TREASURY_BASE =
  'https://home.treasury.gov/resource-center/data-chart-center/interest-rates'
const TREASURY_TYPES = {
  daily_treasury_yield_curve: {
    archivePath: 'par-yield-curve-rates',
    currentMonthPath: 'par-yield-curve',
  },
  daily_treasury_real_yield_curve: {
    archivePath: 'par-real-yield-curve-rates',
    currentMonthPath: 'par-real-yield-curve',
  },
}
const NY_FED_BASE = 'https://markets.newyorkfed.org/api/rates'
const ACM_URL =
  'https://www.newyorkfed.org/medialibrary/media/research/data_indicators/ACMTermPremium.xls'

// FRED series id -> dashboard indicator_id. 10Y BEI remains FRED T10YIE.
const FRED = [
  ['T10YIE', 't10yie'],
  ['T5YIE', 't5yie'],
  ['BAMLH0A0HYM2', 'hy_oas'],
  ['BAMLC0A0CM', 'ig_oas'],
  ['IORB', 'iorb'],
  // CQRI V1: Fed balance sheet, TGA, overnight reverse repo and USD/JPY.
  ['WALCL', 'walcl'], // millions of USD, weekly (Wednesday)
  ['WTREGEN', 'wdtgal'], // Treasury General Account, millions of USD, weekly
  ['RRPONTSYD', 'rrpontsyd'], // overnight reverse repo, billions of USD, daily
  ['DEXJPUS', 'usd_jpy'], // JPY per USD, daily
]

// Cboe daily history file -> dashboard indicator_id.
const CBOE_OHLC = [['VIX_History.csv', 'vix_cboe']] // Date,OPEN,HIGH,LOW,CLOSE
const CBOE_CLOSE = [
  ['VIXEQ_History.csv', 'vixeq'], // DATE,VALUE
  ['SKEW_History.csv', 'skew'],
  ['DSPX_History.csv', 'dspx'],
]

const TREASURY_PAR = [
  ['3 Mo', 'dgs3m'],
  ['1 Yr', 'dgs1'],
  ['2 Yr', 'dgs2'],
  ['10 Yr', 'dgs10'],
  ['30 Yr', 'dgs30'],
]

const TREASURY_REAL = [
  ['5 YR', 'dfii5'],
  ['10 YR', 'dfii10'],
]

const NY_FED_RATES = [
  ['secured/sofr', 'sofr'],
  ['unsecured/effr', 'effr'],
]

const INDICATOR_META = [
  {
    id: 'dgs3m',
    name: '3M 国债收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Yield Curve (3 Mo)',
  },
  {
    id: 'dgs1',
    name: '1Y 国债收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Yield Curve (1 Yr)',
  },
  {
    id: 'dgs2',
    name: '2Y 国债收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Yield Curve (2 Yr)',
  },
  {
    id: 'dgs10',
    name: '10Y 国债收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Yield Curve (10 Yr)',
  },
  {
    id: 'dgs30',
    name: '30Y 国债收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Yield Curve (30 Yr)',
  },
  {
    id: 'dfii5',
    name: '5Y TIPS 实际收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Real Yield Curve (5 Yr)',
  },
  {
    id: 'dfii10',
    name: '10Y TIPS 实际收益率',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'U.S. Treasury Daily Par Real Yield Curve (10 Yr)',
  },
  {
    id: 'acmtp10',
    name: '10Y 期限溢价',
    category: 'rates',
    frequency: 'day',
    unit: '%',
    source_hint: 'NY Fed ACM Term Premium (ACMTP10)',
  },
  {
    id: 't1y3m',
    name: '1Y-3M 利差',
    category: 'rates',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：1Y UST - 3M UST',
  },
  {
    id: 't2y1y',
    name: '2Y-1Y 利差',
    category: 'rates',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：2Y UST - 1Y UST',
  },
  {
    id: 't10y2y',
    name: '10Y-2Y 利差',
    category: 'rates',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：10Y UST - 2Y UST',
  },
  {
    id: 't30y10y',
    name: '30Y-10Y 利差',
    category: 'rates',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：30Y UST - 10Y UST',
  },
  {
    id: 'sofr',
    name: 'SOFR',
    category: 'liquidity',
    frequency: 'day',
    unit: '%',
    source_hint: 'NY Fed Markets API (SOFR)',
  },
  {
    id: 'effr',
    name: 'EFFR',
    category: 'liquidity',
    frequency: 'day',
    unit: '%',
    source_hint: 'NY Fed Markets API (EFFR)',
  },
  {
    id: 'iorb',
    name: 'IORB',
    category: 'liquidity',
    frequency: 'day',
    unit: '%',
    source_hint: 'Federal Reserve H.15 via FRED (IORB)',
  },
  {
    id: 'sofr_iorb',
    name: 'SOFR-IORB',
    category: 'liquidity',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：SOFR - IORB',
  },
  {
    id: 'sofr_effr',
    name: 'SOFR-EFFR',
    category: 'liquidity',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：SOFR - EFFR',
  },
  {
    id: 't10yie',
    name: '10Y BEI',
    category: 'inflation',
    frequency: 'day',
    unit: '%',
    source_hint: 'FRED T10YIE（保持不变）',
  },
  {
    id: 't5yie',
    name: '5Y BEI',
    category: 'inflation',
    frequency: 'day',
    unit: '%',
    source_hint: 'FRED T5YIE',
  },
  {
    id: 'hy_oas',
    name: 'HY OAS',
    category: 'credit',
    frequency: 'day',
    unit: '%',
    source_hint: 'FRED BAMLH0A0HYM2（FRED 公开窗口 2023-11-27 起）',
  },
  {
    id: 'ig_oas',
    name: 'IG OAS',
    category: 'credit',
    frequency: 'day',
    unit: '%',
    source_hint: 'FRED BAMLC0A0CM（FRED 公开窗口 2023-11-27 起）',
  },
  {
    id: 'hy_ig',
    name: 'HY-IG OAS 利差',
    category: 'credit',
    frequency: 'day',
    unit: 'pp',
    source_hint: '自建：HY OAS - IG OAS（FRED 公开窗口）',
  },
  {
    id: 'walcl',
    name: '美联储总资产 WALCL',
    category: 'liquidity',
    frequency: 'week',
    unit: '百万美元',
    source_hint: 'FRED WALCL（周度，周三）',
  },
  {
    id: 'wdtgal',
    name: '财政部一般账户 TGA',
    category: 'liquidity',
    frequency: 'week',
    unit: '百万美元',
    source_hint: 'FRED WTREGEN（周度，周三）',
  },
  {
    id: 'rrpontsyd',
    name: '隔夜逆回购 RRP',
    category: 'liquidity',
    frequency: 'day',
    unit: '十亿美元',
    source_hint: 'FRED RRPONTSYD（日度）',
  },
  {
    id: 'fed_net_liq',
    name: '美联储净流动性',
    category: 'liquidity',
    frequency: 'week',
    unit: '十亿美元',
    source_hint: '自建：WALCL/1000 - WTREGEN/1000 - RRPONTSYD',
  },
  {
    id: 'usd_jpy',
    name: 'USD/JPY',
    category: 'market',
    frequency: 'day',
    unit: 'JPY',
    source_hint: 'FRED DEXJPUS（日本央行统计，日度）',
  },
]

const MONTHS = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
}


function isoDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function normalizeDate(d) {
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    return d.toISOString().slice(0, 10)
  }
  if (typeof d === 'number' && Number.isFinite(d)) {
    const parsed = XLSX.SSF.parse_date_code(d)
    if (parsed) return isoDate(parsed.y, parsed.m, parsed.d)
  }
  const s = String(d ?? '').trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s)
  if (m) {
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3])
    return isoDate(year, Number(m[1]), Number(m[2]))
  }
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s)
  if (m) {
    const month = MONTHS[m[2].toLowerCase()]
    if (month) return isoDate(Number(m[3]), Number(month), Number(m[1]))
  }
  return s
}

export function splitCsvLine(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (c === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"'
        i += 1
      } else {
        quoted = !quoted
      }
    } else if (c === ',' && !quoted) {
      out.push(cur.trim())
      cur = ''
    } else {
      cur += c
    }
  }
  out.push(cur.trim())
  return out
}

function numericValue(raw) {
  const value = String(raw ?? '').trim()
  if (!value || value === '.' || /^n\/?a$/i.test(value)) return null
  const n = Number(value.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

export function parseFredCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = splitCsvLine(lines[0])
  const dateIdx = header.findIndex((h) => /date/i.test(h))
  if (dateIdx < 0) return []
  const valIdx = dateIdx === 0 ? 1 : header.findIndex((h, i) => i !== dateIdx && h)
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line)
    const date = normalizeDate(cols[dateIdx])
    const value = numericValue(cols[valIdx])
    if (!date || value == null) continue
    rows.push({ date, value })
  }
  return rows
}

export function parseTreasuryCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = splitCsvLine(lines[0])
  const dateIdx = header.findIndex((h) => /^date$/i.test(h))
  if (dateIdx < 0) return []
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line)
    const date = normalizeDate(cols[dateIdx])
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    const row = { date }
    for (let i = 0; i < header.length; i += 1) {
      if (i === dateIdx) continue
      row[header[i]] = numericValue(cols[i])
    }
    rows.push(row)
  }
  rows.sort((a, b) => a.date.localeCompare(b.date))
  return rows
}

export function extractTreasuryColumn(rows, column) {
  if (!rows.length) return []
  const target = column.toLowerCase().replace(/\s+/g, ' ').trim()
  const key = Object.keys(rows[0]).find(
    (candidate) =>
      candidate !== 'date' &&
      candidate.toLowerCase().replace(/\s+/g, ' ').trim() === target,
  )
  if (!key) return []
  return rows
    .filter((row) => row[key] != null)
    .map((row) => ({ date: row.date, value: Number(row[key]) }))
    .filter((row) => Number.isFinite(row.value))
}

export function parseOhlcCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = splitCsvLine(lines[0]).map((h) => h.trim().toUpperCase())
  const find = (names) => names.map((n) => header.indexOf(n)).find((i) => i >= 0)
  const di = find(['DATE'])
  const oi = find(['OPEN'])
  const hi = find(['HIGH'])
  const li = find(['LOW'])
  const ci = find(['CLOSE'])
  if (di < 0 || ci < 0) return []
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line)
    const date = normalizeDate(cols[di])
    const close = numericValue(cols[ci])
    if (!date || close == null) continue
    const num = (i) => (i >= 0 ? numericValue(cols[i]) : null)
    rows.push({ date, open: num(oi), high: num(hi), low: num(li), close })
  }
  return rows
}

export function parseCloseCsv(text) {
  const lines = String(text).trim().split(/\r?\n/)
  if (lines.length < 2) return []
  const header = splitCsvLine(lines[0]).map((h) => h.trim().toUpperCase())
  const di = header.findIndex((h) => /DATE/.test(h))
  const vi = di === 0 ? 1 : header.findIndex((h, i) => i !== di && h)
  if (di < 0 || vi < 0) return []
  const rows = []
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line)
    const date = normalizeDate(cols[di])
    const value = numericValue(cols[vi])
    if (!date || value == null) continue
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

export function parseNyFedRates(json) {
  const items = json?.refRates
  if (!Array.isArray(items)) return []
  return items
    .map((item) => ({
      date: normalizeDate(item?.effectiveDate),
      value: Number(item?.percentRate),
    }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number.isFinite(row.value))
    .sort((a, b) => a.date.localeCompare(b.date))
}

export function parseAcmWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true })
  const sheet =
    workbook.Sheets['ACM Daily'] ??
    workbook.Sheets[
      workbook.SheetNames.find((name) => /daily/i.test(name)) ?? workbook.SheetNames[0]
    ]
  if (!sheet) return []
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null })
  let headerIdx = -1
  let dateIdx = -1
  let valueIdx = -1
  for (let i = 0; i < Math.min(rows.length, 40); i += 1) {
    const upper = (rows[i] ?? []).map((cell) => String(cell ?? '').trim().toUpperCase())
    const d = upper.indexOf('DATE')
    const v = upper.indexOf('ACMTP10')
    if (d >= 0 && v >= 0) {
      headerIdx = i
      dateIdx = d
      valueIdx = v
      break
    }
  }
  if (headerIdx < 0) return []
  const out = []
  for (let i = headerIdx + 1; i < rows.length; i += 1) {
    const row = rows[i] ?? []
    const date = normalizeDate(row[dateIdx])
    const value = Number(row[valueIdx])
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value)) continue
    out.push({ date, value })
  }
  out.sort((a, b) => a.date.localeCompare(b.date))
  return out
}

export function differenceSeries(left, right) {
  const rightByDate = new Map(right.map((row) => [row.date, row.value]))
  const out = []
  for (const row of left) {
    const rv = rightByDate.get(row.date)
    if (row.value == null || rv == null) continue
    const value = Number(row.value) - Number(rv)
    if (Number.isFinite(value)) out.push({ date: row.date, value: Number(value.toFixed(6)) })
  }
  out.sort((a, b) => a.date.localeCompare(b.date))
  return out
}


/**
 * Fed net liquidity in billions USD, sampled on WALCL's weekly dates:
 *   WALCL / 1000 - WTREGEN / 1000 - RRPONTSYD
 * FRED units are WALCL/WTREGEN in millions and RRPONTSYD in billions. Weekly
 * balance-sheet/TGA observations are carried forward onto each WALCL date, and
 * carry-forward RRP is taken as of that date. Sampling on weekly dates keeps
 * repeated daily values out of the rolling percentiles.
 */
export function buildFedNetLiquidity(walcl = [], tga = [], rrp = []) {
  const weekly = [...walcl].sort((a, b) => a.date.localeCompare(b.date))
  const tgaRows = [...tga].sort((a, b) => a.date.localeCompare(b.date))
  const rrpRows = [...rrp].sort((a, b) => a.date.localeCompare(b.date))
  const out = []
  let tgaIdx = 0
  let rrpIdx = 0
  let tgaLast = null
  let rrpLast = null
  for (const row of weekly) {
    while (tgaIdx < tgaRows.length && tgaRows[tgaIdx].date <= row.date) {
      tgaLast = tgaRows[tgaIdx].value
      tgaIdx += 1
    }
    while (rrpIdx < rrpRows.length && rrpRows[rrpIdx].date <= row.date) {
      rrpLast = rrpRows[rrpIdx].value
      rrpIdx += 1
    }
    if (row.value == null || tgaLast == null || rrpLast == null) continue
    const value = row.value / 1000 - tgaLast / 1000 - rrpLast
    if (Number.isFinite(value)) out.push({ date: row.date, value: Number(value.toFixed(3)) })
  }
  return out
}

export function buildSpreads({
  dgs3m = [],
  dgs1 = [],
  dgs2 = [],
  dgs10 = [],
  dgs30 = [],
  hy_oas = [],
  ig_oas = [],
  sofr = [],
  effr = [],
  iorb = [],
}) {
  return {
    t1y3m: differenceSeries(dgs1, dgs3m),
    t2y1y: differenceSeries(dgs2, dgs1),
    t10y2y: differenceSeries(dgs10, dgs2),
    t30y10y: differenceSeries(dgs30, dgs10),
    hy_ig: differenceSeries(hy_oas, ig_oas),
    sofr_iorb: differenceSeries(sofr, iorb),
    sofr_effr: differenceSeries(sofr, effr),
  }
}

function since(rows, start = HISTORY_START) {
  return rows.filter((row) => row.date >= start)
}

function series1yRows(indicatorId, rows) {
  return rows.map((r) => ({ indicator_id: indicatorId, date: r.date, value: r.value }))
}

function seriesOhlcRows(indicatorId, rows) {
  return rows
    .filter((r) => r.close != null)
    .map((r) => ({
      indicator_id: indicatorId,
      date: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
    }))
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err)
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

async function fetchBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } })
  if (!res.ok) throw new Error(`http ${res.status} ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

function yearRange(from, to) {
  const years = []
  for (let year = from; year <= to; year += 1) years.push(year)
  return years
}

function isoDaysAgo(days, base = new Date()) {
  const d = new Date(base.getTime())
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/**
 * Treasury publishes an annual archive CSV plus a "current month" CSV. The
 * annual archive lags the current month by a few business days (and the old
 * daily-treasury-rates.csv endpoint we used to call now 404s), so we always
 * fetch both and let the current-month rows win on duplicate dates.
 */
export function mergeTreasuryRows(...rowSets) {
  const byDate = new Map()
  for (const rows of rowSets) {
    for (const row of rows ?? []) {
      if (!row?.date) continue
      byDate.set(row.date, row)
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Treasury CSV is fetched one calendar year at a time. A single bad year must
 * not sink the whole curve, so failures are recorded and the loop continues.
 * Core failures (no usable rows, or a configured tenor column coming back
 * empty) surface as status 'error' so the orchestrator can fail loudly.
 */
async function fetchTreasurySeries(type, specs, years, { logger, failedSources, now = new Date() }) {
  const cfg = TREASURY_TYPES[type]
  if (!cfg) throw new Error(`unknown treasury type ${type}`)

  const archiveSets = []
  let archiveSuccess = 0
  let archiveFailed = 0
  for (const year of years) {
    const url = `${TREASURY_BASE}/daily-treasury-rate-archives/${cfg.archivePath}-${year}.csv`
    try {
      const rows = parseTreasuryCsv(await fetchText(url))
      if (!rows.length) throw new Error('no rows parsed')
      archiveSets.push(rows)
      archiveSuccess += 1
      logger.log(`treasury ${type} ${year} ${rows.length} rows`)
    } catch (err) {
      archiveFailed += 1
      const message = errorMessage(err)
      failedSources.push({ name: `treasury:${type}:${year}`, reason: message })
      logger.warn(`treasury ${type} ${year} failed: ${message}`)
    }
  }

  let currentMonthRows = []
  if (years.includes(now.getUTCFullYear())) {
    const url = `${TREASURY_BASE}/current-month/${cfg.currentMonthPath}/csv/current-month.csv`
    try {
      const rows = parseTreasuryCsv(await fetchText(url))
      if (!rows.length) throw new Error('no rows parsed')
      currentMonthRows = rows
      logger.log(`treasury ${type} current-month ${rows.length} rows`)
    } catch (err) {
      const message = errorMessage(err)
      failedSources.push({ name: `treasury:${type}:current-month`, reason: message })
      logger.warn(`treasury ${type} current-month failed: ${message}`)
    }
  }

  const merged = mergeTreasuryRows(...archiveSets, currentMonthRows)
  const series = {}
  const missingColumns = []
  for (const [column, indicatorId] of specs) {
    const values = since(extractTreasuryColumn(merged, column))
    series[indicatorId] = values
    if (!values.length) missingColumns.push(column)
  }

  const noSource = archiveSuccess === 0 && currentMonthRows.length === 0
  if (noSource) {
    logger.error(`treasury ${type} has no usable source rows`)
    failedSources.push({ name: `treasury:${type}`, reason: 'no usable source rows' })
  }
  for (const column of missingColumns) {
    logger.error(`treasury ${type} column "${column}" produced no values`)
    failedSources.push({ name: `treasury:${type}:column:${column}`, reason: 'no values' })
  }

  const status = noSource || missingColumns.length ? 'error' : 'ok'
  return {
    series,
    status,
    rows: merged.length,
    missingColumns,
    archiveSuccess,
    archiveFailed,
    currentMonthRows: currentMonthRows.length,
  }
}

async function fetchNyFedRates(startDate, endDate, { logger, failedSources }) {
  const out = {}
  for (const [path, indicatorId] of NY_FED_RATES) {
    try {
      const query = new URLSearchParams({ startDate, endDate })
      const json = await fetchJson(`${NY_FED_BASE}/${path}/search.json?${query}`)
      out[indicatorId] = since(parseNyFedRates(json))
      logger.log(`nyfed ${indicatorId} ${out[indicatorId].length} rows`)
    } catch (err) {
      const message = errorMessage(err)
      out[indicatorId] = []
      failedSources.push({ name: `nyfed:${indicatorId}`, reason: message })
      logger.warn(`nyfed ${indicatorId} failed: ${message}`)
    }
  }
  return out
}

async function fetchFredSeries({ logger, failedSources }) {
  const out = new Map()
  for (const [seriesId, indicatorId] of FRED) {
    try {
      const text = await fetchText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`)
      out.set(indicatorId, parseFredCsv(text))
      logger.log(`fred ${seriesId} -> ${indicatorId} ${out.get(indicatorId).length} rows`)
    } catch (err) {
      const message = errorMessage(err)
      failedSources.push({ name: `fred:${seriesId}`, reason: message })
      logger.warn(`fred ${seriesId} failed: ${message}`)
      out.set(indicatorId, [])
    }
  }
  return out
}

async function fetchAcmRows({ logger, failedSources }) {
  try {
    const buffer = await fetchBuffer(ACM_URL)
    const rows = parseAcmWorkbook(buffer)
    logger.log(`nyfed acmtp10 ${rows.length} rows`)
    return since(rows)
  } catch (err) {
    const message = errorMessage(err)
    failedSources.push({ name: 'nyfed:acmtp10', reason: message })
    logger.warn(`nyfed acmtp10 failed: ${message}`)
    return []
  }
}

async function fetchCboe({ logger, failedSources }) {
  const ohlc = new Map()
  for (const [file, indicatorId] of CBOE_OHLC) {
    try {
      const text = await fetchText(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`)
      ohlc.set(indicatorId, parseOhlcCsv(text))
      logger.log(`cboe ${file} -> ${indicatorId} ${ohlc.get(indicatorId).length} rows`)
    } catch (err) {
      const message = errorMessage(err)
      failedSources.push({ name: `cboe:${file}`, reason: message })
      logger.warn(`cboe ${file} failed: ${message}`)
      ohlc.set(indicatorId, [])
    }
  }
  const close = new Map()
  for (const [file, indicatorId] of CBOE_CLOSE) {
    try {
      const text = await fetchText(`https://cdn.cboe.com/api/global/us_indices/daily_prices/${file}`)
      close.set(indicatorId, parseCloseCsv(text))
      logger.log(`cboe ${file} -> ${indicatorId} ${close.get(indicatorId).length} rows`)
    } catch (err) {
      const message = errorMessage(err)
      failedSources.push({ name: `cboe:${file}`, reason: message })
      logger.warn(`cboe ${file} failed: ${message}`)
      close.set(indicatorId, [])
    }
  }
  return { ohlc, close }
}

async function fetchBtc({ logger, failedSources }) {
  // Primary: OKX BTC-USDT daily candles (real OHLC). OKX is blocked on some
  // networks, so on failure fall back to FRED CBBTCUSD (Coinbase Bitcoin, close
  // only, 2014+) which stays reachable and keeps the btc series fresh.
  try {
    const json = await fetchJson(
      'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1D&limit=300',
    )
    const rows = parseOkxCandles(json)
    if (rows.length) {
      logger.log(`okx BTC-USDT ${rows.length} rows`)
      return rows
    }
    logger.warn('okx BTC-USDT returned no rows; trying FRED CBBTCUSD fallback')
  } catch (err) {
    logger.warn(`okx BTC-USDT failed: ${errorMessage(err)}; trying FRED CBBTCUSD fallback`)
  }
  try {
    const text = await fetchText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=CBBTCUSD')
    const rows = parseFredCsv(text).map((r) => ({
      date: r.date,
      open: null,
      high: null,
      low: null,
      close: r.value,
    }))
    if (!rows.length) throw new Error('empty FRED CBBTCUSD series')
    logger.log(`fred CBBTCUSD ${rows.length} rows (close-only fallback)`)
    return rows.slice(-300)
  } catch (err) {
    const message = errorMessage(err)
    failedSources.push({ name: 'btc', reason: `okx and FRED fallback failed: ${message}` })
    logger.warn(`btc failed (okx + FRED fallback): ${message}`)
    return []
  }
}

async function upsertBatches(supabase, table, rows, onConflict, logger, options = {}) {
  return incrementalUpsert(supabase, {
    table,
    rows,
    onConflict,
    logger,
    ignoreDuplicates: options.ignoreDuplicates === true,
  })
}

async function ensureIndicators(supabase, logger) {
  const { error } = await supabase.from('indicators').upsert(INDICATOR_META, { onConflict: 'id' })
  if (error) throw new Error(`indicators: ${error.message}`)
  logger.log(`upserted indicators ${INDICATOR_META.length}`)
}

export function resolveSupabaseClient() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/**
 * Fetch every HTTP source and (unless dryRun) upsert into series_1y /
 * series_ohlc. Never throws for a single failed source; the caller inspects
 * `failedSources` and `status`.
 */
export async function syncHttp({
  dryRun = false,
  full = false,
  logger = console,
  supabase: injectedSupabase = null,
  now = new Date(),
} = {}) {
  const started = Date.now()
  const failedSources = []

  const currentYear = now.getUTCFullYear()
  const years = full ? yearRange(2008, currentYear) : yearRange(currentYear - 1, currentYear)
  const nyFedStart = full ? HISTORY_START : isoDaysAgo(45, now)
  const endDate = now.toISOString().slice(0, 10)

  const treasuryParResult = await fetchTreasurySeries(
    'daily_treasury_yield_curve',
    TREASURY_PAR,
    years,
    { logger, failedSources, now },
  )
  const treasuryRealResult = await fetchTreasurySeries(
    'daily_treasury_real_yield_curve',
    TREASURY_REAL,
    years,
    { logger, failedSources, now },
  )
  const treasuryPar = treasuryParResult.series
  const treasuryReal = treasuryRealResult.series
  const treasuryStatus =
    treasuryParResult.status === 'error' || treasuryRealResult.status === 'error'
      ? 'error'
      : 'ok'
  const nyFed = await fetchNyFedRates(nyFedStart, endDate, { logger, failedSources })
  const fredRows = await fetchFredSeries({ logger, failedSources })
  const acmtp10 = await fetchAcmRows({ logger, failedSources })
  const cboe = await fetchCboe({ logger, failedSources })
  const btcRows = await fetchBtc({ logger, failedSources })

  const hyOas = since(fredRows.get('hy_oas') ?? [])
  const igOas = since(fredRows.get('ig_oas') ?? [])
  const iorb = since(fredRows.get('iorb') ?? [])
  const t10yie = fredRows.get('t10yie') ?? []
  const t5yie = fredRows.get('t5yie') ?? []
  if (hyOas[0]?.date && hyOas[0].date > HISTORY_START) {
    logger.warn(
      `fred hy_oas starts ${hyOas[0].date}; FRED currently exposes this series only from 2023-11-27`,
    )
  }
  if (igOas[0]?.date && igOas[0].date > HISTORY_START) {
    logger.warn(
      `fred ig_oas starts ${igOas[0].date}; FRED currently exposes this series only from 2023-11-27`,
    )
  }

  const spreads = buildSpreads({
    dgs3m: treasuryPar.dgs3m,
    dgs1: treasuryPar.dgs1,
    dgs2: treasuryPar.dgs2,
    dgs10: treasuryPar.dgs10,
    dgs30: treasuryPar.dgs30,
    hy_oas: hyOas,
    ig_oas: igOas,
    sofr: nyFed.sofr,
    effr: nyFed.effr,
    iorb,
  })

  const walcl = since(fredRows.get('walcl') ?? [])
  const wdtgal = since(fredRows.get('wdtgal') ?? [])
  const rrpontsyd = since(fredRows.get('rrpontsyd') ?? [])
  const usdJpy = fredRows.get('usd_jpy') ?? []
  const fedNetLiq = buildFedNetLiquidity(walcl, wdtgal, rrpontsyd)

  const vixeq = cboe.close.get('vixeq') ?? []
  const vix = cboe.ohlc.get('vix_cboe') ?? []
  const vixeqVixRatio = []
  const vixByDate = new Map(vix.map((row) => [row.date, row.close]))
  for (const row of vixeq) {
    const close = vixByDate.get(row.date)
    if (close) {
      vixeqVixRatio.push({ date: row.date, value: Number((row.value / close).toFixed(6)) })
    }
  }

  const series1y = [
    ...series1yRows('dgs3m', treasuryPar.dgs3m),
    ...series1yRows('dgs1', treasuryPar.dgs1),
    ...series1yRows('dgs2', treasuryPar.dgs2),
    ...series1yRows('dgs10', treasuryPar.dgs10),
    ...series1yRows('dgs30', treasuryPar.dgs30),
    ...series1yRows('dfii5', treasuryReal.dfii5),
    ...series1yRows('dfii10', treasuryReal.dfii10),
    ...series1yRows('acmtp10', acmtp10),
    ...series1yRows('sofr', nyFed.sofr),
    ...series1yRows('effr', nyFed.effr),
    ...series1yRows('iorb', iorb),
    ...series1yRows('t1y3m', spreads.t1y3m),
    ...series1yRows('t2y1y', spreads.t2y1y),
    ...series1yRows('t10y2y', spreads.t10y2y),
    ...series1yRows('t30y10y', spreads.t30y10y),
    ...series1yRows('sofr_iorb', spreads.sofr_iorb),
    ...series1yRows('sofr_effr', spreads.sofr_effr),
    ...series1yRows('hy_oas', hyOas),
    ...series1yRows('ig_oas', igOas),
    ...series1yRows('hy_ig', spreads.hy_ig),
    ...series1yRows('t10yie', t10yie),
    ...series1yRows('t5yie', t5yie),
    ...series1yRows('vixeq', vixeq),
    ...series1yRows('skew', cboe.close.get('skew') ?? []),
    ...series1yRows('dspx', cboe.close.get('dspx') ?? []),
    ...series1yRows('btc', btcRows.map((r) => ({ date: r.date, value: r.close }))),
    ...series1yRows('vixeq_vix_ratio', vixeqVixRatio),
    ...series1yRows('walcl', walcl),
    ...series1yRows('wdtgal', wdtgal),
    ...series1yRows('rrpontsyd', rrpontsyd),
    ...series1yRows('fed_net_liq', fedNetLiq),
    ...series1yRows('usd_jpy', usdJpy),
  ]
  const seriesOhlc = [...seriesOhlcRows('btc', btcRows)]

  const latestDate =
    [...series1y.map((r) => r.date), ...seriesOhlc.map((r) => r.date)].sort().at(-1) ?? null
  const status =
    treasuryStatus === 'error' ? 'error' : failedSources.length ? 'partial' : 'ok'
  const rows = series1y.length + seriesOhlc.length

  if (dryRun) {
    logger.log(`dry-run mode=${full ? 'full' : 'incremental'} years=${years.join(',')}`)
    for (const [id, series] of [
      ['dgs3m', treasuryPar.dgs3m],
      ['dgs1', treasuryPar.dgs1],
      ['dgs2', treasuryPar.dgs2],
      ['dgs10', treasuryPar.dgs10],
      ['dgs30', treasuryPar.dgs30],
      ['dfii5', treasuryReal.dfii5],
      ['dfii10', treasuryReal.dfii10],
      ['acmtp10', acmtp10],
      ['sofr', nyFed.sofr],
      ['effr', nyFed.effr],
      ['iorb', iorb],
      ['t1y3m', spreads.t1y3m],
      ['t2y1y', spreads.t2y1y],
      ['t10y2y', spreads.t10y2y],
      ['t30y10y', spreads.t30y10y],
      ['sofr_iorb', spreads.sofr_iorb],
      ['sofr_effr', spreads.sofr_effr],
      ['hy_oas', hyOas],
      ['ig_oas', igOas],
      ['hy_ig', spreads.hy_ig],
      ['t10yie', t10yie],
      ['t5yie', t5yie],
      ['walcl', walcl],
      ['wdtgal', wdtgal],
      ['rrpontsyd', rrpontsyd],
      ['fed_net_liq', fedNetLiq],
      ['usd_jpy', usdJpy],
    ]) {
      logger.log(`dry-run ${id} latest=${series.at(-1)?.date ?? 'none'} n=${series.length}`)
    }
    logger.log(
      `dry-run rows series_1y=${series1y.length} series_ohlc=${seriesOhlc.length} latest=${latestDate ?? 'none'} treasury=${treasuryStatus} failed=${failedSources.length}`,
    )
    return { status, rows, latestDate, durationMs: Date.now() - started, failedSources, series1y: series1y.length, seriesOhlc: seriesOhlc.length }
  }

  const supabase = injectedSupabase ?? resolveSupabaseClient()
  await ensureIndicators(supabase, logger)
  await upsertBatches(supabase, 'series_1y', series1y, 'indicator_id,date', logger)
  // The FRED CBBTCUSD fallback is close-only. Use insert-if-absent so these
  // rows keep the btc series fresh without nulling OKX's real OHLC history.
  const btcCloseOnly = btcRows.length > 0 && btcRows.every((r) => r.open == null)
  if (btcCloseOnly && seriesOhlc.length) {
    logger.log('btc close-only fallback: inserting missing dates without overwriting OHLC')
  }
  await upsertBatches(supabase, 'series_ohlc', seriesOhlc, 'indicator_id,date', logger, {
    ignoreDuplicates: btcCloseOnly,
  })
  logger.log(`http sync complete rows=${rows} latest=${latestDate ?? 'none'}`)

  return { status, rows, latestDate, durationMs: Date.now() - started, failedSources, series1y: series1y.length, seriesOhlc: seriesOhlc.length }
}

async function main() {
  const argv = process.argv.slice(2)
  loadEnvFile()
  ensureNetworkProxy(import.meta.url)
  const result = await syncHttp({
    dryRun: argv.includes('--dry-run'),
    full: argv.includes('--full'),
  })
  console.log(JSON.stringify(result))
  if (result.status === 'error') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}

