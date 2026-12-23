/**
 * Normalize a FUTU MCP snapshot export and upsert it into Supabase.
 *
 * FUTU data reaches this normalizer either live from scripts/orchestrator.mjs
 * (FUTU_MCP_TOKEN) or as an exported JSON snapshot:
 *
 *   node scripts/sync/futu-json.mjs --file=futu.json --dry-run
 *   node scripts/sync/futu-json.mjs --file=futu.json
 *
 * Accepted inputs:
 *   - a top-level quote array
 *   - { data|items|quotes: [...] }
 *   - { "<futu code>": { ...quote... } }
 *   - one quote object (code/symbol/ticker + OHLC aliases)
 *
 * Only shared-universe ETFs and the explicitly mapped market indicators are
 * written. FUTU is never allowed to write rates such as dgs10/dgs30.
 */
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnvFile } from '../lib/env.mjs'
import { pathToFileURL } from 'node:url'
import { incrementalUpsert } from '../lib/incremental-upsert.mjs'
import { isKnownEtf, normalizeTicker } from '../lib/etf-universe.mjs'

export const FUTU_MARKET_MAP = Object.freeze({
  'US.SPX': 'sp500',
  'US.IXIC': 'nasdaq',
  'US.DJI': 'dji',
  'US.VIX': 'vix',
  'US.GCMAIN': 'gold_comex',
  'US.CLMAIN': 'wti',
  'US.BZMAIN': 'brent',
  'FX.USDJPY': 'usd_jpy',
  'JP.N225': 'n225',
  'FX.USDEUR': 'usd_eur',
  'FX.USDHKD': 'usd_hkd',
  'HK.800000': 'hsi',
  'FX.USDCNY': 'usd_cny',
  'SH.000300': 'csi300',
})

export const FUTU_INDICATOR_META = Object.freeze({
  sp500: { name: 'S&P 500', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU US..SPX' },
  nasdaq: { name: '纳斯达克综合指数', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU US..IXIC' },
  dji: { name: '道琼斯工业平均指数', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU US..DJI' },
  vix: { name: 'VIX', category: 'volatility', frequency: 'day', unit: 'index', source_hint: 'FUTU US..VIX' },
  gold_comex: { name: 'COMEX 黄金', category: 'commodity', frequency: 'day', unit: 'USD/oz', source_hint: 'FUTU US.GCmain' },
  wti: { name: 'WTI 原油', category: 'commodity', frequency: 'day', unit: 'USD/bbl', source_hint: 'FUTU US.CLmain' },
  brent: { name: 'Brent 原油', category: 'commodity', frequency: 'day', unit: 'USD/bbl', source_hint: 'FUTU US.BZmain' },
  usd_jpy: { name: 'USD/JPY', category: 'fx', frequency: 'day', unit: 'JPY', source_hint: 'FUTU FX.USDJPY' },
  n225: { name: '日经225', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU JP..N225' },
  usd_eur: { name: 'USD/EUR', category: 'fx', frequency: 'day', unit: 'EUR', source_hint: 'FUTU FX.USDEUR' },
  usd_hkd: { name: 'USD/HKD', category: 'fx', frequency: 'day', unit: 'HKD', source_hint: 'FUTU FX.USDHKD' },
  hsi: { name: '恒生指数', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU HK.800000' },
  usd_cny: { name: 'USD/CNY', frequency: 'day', category: 'fx', unit: 'CNY', source_hint: 'FUTU FX.USDCNY' },
  csi300: { name: '沪深300', category: 'market', frequency: 'day', unit: 'points', source_hint: 'FUTU SH.000300' },
})

const DATE_KEYS = [
  'date',
  'time_key',
  'trade_date',
  'tradeDate',
  'data_date',
  'dataDate',
  'update_time',
  'updateTime',
  'timestamp',
  'time',
]

const FIELD_ALIASES = {
  open: ['open', 'open_price', 'openPrice', 'price_open'],
  high: ['high', 'high_price', 'highPrice', 'price_high'],
  low: ['low', 'low_price', 'lowPrice', 'price_low'],
  close: ['close', 'close_price', 'closePrice', 'last', 'last_price', 'lastPrice', 'cur_price', 'price'],
  volume: ['volume', 'vol', 'turnover_volume'],
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function finiteNumber(value) {
  if (value == null || value === '') return null
  if (typeof value === 'string' && /^(?:-|n\/?a|null)$/i.test(value.trim())) return null
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[$,%]/g, '').trim())
  return Number.isFinite(n) ? n : null
}

function normalizeCompactDate(text) {
  if (!/^\d{8}$/.test(text)) return null
  const year = Number(text.slice(0, 4))
  const month = Number(text.slice(4, 6))
  const day = Number(text.slice(6, 8))
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const candidate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return Number.isNaN(Date.parse(`${candidate}T00:00:00Z`)) ? null : candidate
}

export function normalizeFutuDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // FUTU OpenD / MCP klines use YYYYMMDD integers such as 20261130.
    if (Number.isInteger(value) && value >= 10000000 && value <= 99999999) {
      return normalizeCompactDate(String(value))
    }
    const ms = value > 1e11 ? value : value * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
  }
  const text = String(value ?? '').trim()
  if (!text) return null
  if (/^\d{8}$/.test(text)) return normalizeCompactDate(text)
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  if (match) {
    const month = Number(match[2])
    const day = Number(match[3])
    const candidate = `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return Number.isNaN(Date.parse(`${candidate}T00:00:00Z`)) ? null : candidate
  }
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text)
  if (match) {
    return normalizeFutuDate(`${match[3]}-${match[1]}-${match[2]}`)
  }
  if (/^\d{10,13}$/.test(text)) return normalizeFutuDate(Number(text))
  return null
}

export function canonicalFutuCode(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/^([A-Z]+)\.\./, '$1.')
}

function firstAlias(source, aliases) {
  for (const key of aliases) {
    if (source[key] != null && source[key] !== '') return source[key]
  }
  return null
}

function normalizeQuote(item, fallbackCode = null) {
  const source = { ...(asObject(item?.data) ?? {}), ...(asObject(item) ?? {}) }
  const rawCode =
    source.code ?? source.symbol ?? source.ticker ?? source.quote?.code ?? fallbackCode ?? null
  const dateValue = firstAlias(source, DATE_KEYS)
  return {
    code: rawCode == null ? '' : String(rawCode),
    date: normalizeFutuDate(dateValue),
    open: finiteNumber(firstAlias(source, FIELD_ALIASES.open)),
    high: finiteNumber(firstAlias(source, FIELD_ALIASES.high)),
    low: finiteNumber(firstAlias(source, FIELD_ALIASES.low)),
    close: finiteNumber(firstAlias(source, FIELD_ALIASES.close)),
    volume: finiteNumber(firstAlias(source, FIELD_ALIASES.volume)),
    reason: source.reason ?? source.message ?? source.error ?? null,
    raw: source,
  }
}

const NESTED_LIST_KEYS = ['kline_list', 'klines', 'items', 'quotes', 'snapshots']

function looksLikeQuote(value) {
  const obj = asObject(value)
  if (!obj) return false
  return Boolean(obj.code ?? obj.symbol ?? obj.ticker ?? obj.quote?.code)
}

function hasClosePrice(value) {
  const obj = asObject(value)
  if (!obj) return false
  return FIELD_ALIASES.close.some((key) => obj[key] != null && obj[key] !== '')
}

/**
 * Walk one or more FUTU MCP result envelopes.
 *
 * MCP kline responses look like:
 *   { code: 'US..SPX', ret_code: 0, data: { kline_list: [{ date: 20261130, ... }] } }
 *
 * The security code only exists on the envelope, so it is inherited by every
 * bar underneath it.
 */
function collectQuotes(value, depth = 0, inheritedCode = null) {
  if (!value || depth > 6) return []
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectQuotes(item, depth + 1, inheritedCode))
  }
  const obj = asObject(value)
  if (!obj) return []
  const code = obj.code ?? obj.symbol ?? obj.ticker ?? obj.quote?.code ?? inheritedCode ?? null

  for (const key of NESTED_LIST_KEYS) {
    if (Array.isArray(obj[key])) {
      return obj[key].flatMap((item) => collectQuotes(item, depth + 1, code))
    }
  }
  if (Array.isArray(obj.data)) return collectQuotes(obj.data, depth + 1, code)
  if (code != null && hasClosePrice(obj)) return [normalizeQuote(obj, code)]
  for (const key of ['data', 'result']) {
    const nested = collectQuotes(obj[key], depth + 1, code)
    if (nested.length) return nested
  }
  if (code != null) return [normalizeQuote(obj, code)]
  return []
}

function entriesFromKeyedObject(value, depth = 0) {
  if (!value || depth > 4) return []
  const obj = asObject(value)
  if (!obj) return []
  if (looksLikeQuote(obj)) return [normalizeQuote(obj)]
  const direct = Object.entries(obj)
    .filter(([key, item]) => /^[A-Z]{2,}\./i.test(key) && item && typeof item === 'object')
    .map(([key, item]) => normalizeQuote(item, key))
  if (direct.length) return direct
  for (const key of ['data', 'items', 'quotes', 'snapshots', 'result']) {
    if (obj[key]) {
      const nested = entriesFromKeyedObject(obj[key], depth + 1)
      if (nested.length) return nested
    }
  }
  return []
}

export function parseFutuPayload(payload) {
  let value = payload
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  const collected = collectQuotes(value).filter((quote) => quote.code)
  if (collected.length) return collected
  return entriesFromKeyedObject(value).filter((quote) => quote.code)
}

function indicatorRows(indicatorIds) {
  return [...new Set(indicatorIds)]
    .filter((id) => FUTU_INDICATOR_META[id])
    .map((id) => ({ id, ...FUTU_INDICATOR_META[id] }))
}

/**
 * Pure parser: FUTU payload -> table rows. Unknown codes, invalid dates and
 * non-finite closes are reported in `rejected`, never emitted.
 */
export function buildFutuRows(payload, { nowIso = new Date().toISOString() } = {}) {
  const quotes = parseFutuPayload(payload)
  const etfByKey = new Map()
  const seriesByKey = new Map()
  const rejected = []
  const acceptedMarketIds = new Set()

  for (const quote of quotes) {
    const rawCode = quote.code
    const code = canonicalFutuCode(rawCode)
    if (quote.reason && quote.close == null) {
      rejected.push({ code: rawCode, reason: String(quote.reason) })
      continue
    }
    if (!quote.date) {
      rejected.push({ code: rawCode, reason: 'invalid_date' })
      continue
    }
    if (quote.close == null) {
      rejected.push({ code: rawCode, reason: quote.reason ? String(quote.reason) : 'invalid_close' })
      continue
    }

    const indicatorId = FUTU_MARKET_MAP[code]
    if (indicatorId) {
      acceptedMarketIds.add(indicatorId)
      const ohlc = {
        indicator_id: indicatorId,
        date: quote.date,
        open: quote.open,
        high: quote.high,
        low: quote.low,
        close: quote.close,
      }
      // volume is `numeric` in Supabase, so index turnover above int4 is safe.
      // Only send it when FUTU actually returned a value: omitting the key lets
      // an upsert keep any previously stored volume instead of nulling it.
      if (quote.volume != null) ohlc.volume = quote.volume
      seriesByKey.set(`${indicatorId}|${quote.date}`, {
        indicator_id: indicatorId,
        date: quote.date,
        value: quote.close,
        __kind: 'market',
        __ohlc: ohlc,
      })
      continue
    }

    const bareTicker = normalizeTicker(String(rawCode).split('.').at(-1))
    if (isKnownEtf(bareTicker)) {
      const row = {
        ticker: bareTicker,
        trade_date: quote.date,
        open: quote.open,
        high: quote.high,
        low: quote.low,
        close: quote.close,
        adj_close: quote.close,
        volume: quote.volume,
        source: 'futu',
        quality_flag: 'single_source',
        updated_at: nowIso,
      }
      etfByKey.set(`${bareTicker}|${quote.date}`, row)
      continue
    }

    rejected.push({ code: rawCode, reason: quote.reason ? String(quote.reason) : 'unknown_code' })
  }

  const etfRows = [...etfByKey.values()].sort(
    (a, b) => a.ticker.localeCompare(b.ticker) || a.trade_date.localeCompare(b.trade_date),
  )
  const marketRows = [...seriesByKey.values()].sort(
    (a, b) => a.indicator_id.localeCompare(b.indicator_id) || a.date.localeCompare(b.date),
  )
  const series1y = marketRows.map((row) => ({
    indicator_id: row.indicator_id,
    date: row.date,
    value: row.value,
  }))
  const seriesOhlc = marketRows.map((row) => row.__ohlc)
  const latestDate = [...etfRows.map((row) => row.trade_date), ...series1y.map((row) => row.date)]
    .filter(Boolean)
    .sort()
    .at(-1) ?? null

  return {
    etfRows,
    series1y,
    seriesOhlc,
    indicators: indicatorRows(acceptedMarketIds),
    rejected,
    latestDate,
  }
}


async function upsertBatches(supabase, table, rows, onConflict, logger) {
  return incrementalUpsert(supabase, { table, rows, onConflict, logger })
}

export async function syncFutuJson({
  payload,
  file,
  dryRun = false,
  supabase: injectedSupabase,
  logger = console,
  nowIso = new Date().toISOString(),
} = {}) {
  const started = Date.now()
  loadEnvFile()
  let body = payload
  if (body == null) {
    if (!file) throw new Error('FUTU stage needs --futu-file=<path> or an injected payload')
    body = JSON.parse(readFileSync(resolve(file), 'utf8'))
  }

  const built = buildFutuRows(body, { nowIso })
  const accepted = built.etfRows.length + built.series1y.length
  if (!accepted) {
    const sample = built.rejected.slice(0, 3).map((row) => `${row.code}:${row.reason}`).join(', ')
    throw new Error(`FUTU payload produced no recognized rows${sample ? ` (${sample})` : ''}`)
  }

  if (!dryRun) {
    let supabase = injectedSupabase
    if (!supabase) {
      const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY
      if (!url || !key) throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
      supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    }
    if (built.indicators.length) {
      const ids = built.indicators.map((row) => row.id)
      const { data: existing, error: readError } = await supabase
        .from('indicators')
        .select('id')
        .in('id', ids)
      if (readError) throw new Error(`indicators: ${readError.message}`)
      const known = new Set((existing ?? []).map((row) => row.id))
      const missing = built.indicators.filter((row) => !known.has(row.id))
      if (missing.length) {
        const { error } = await supabase.from('indicators').insert(missing)
        if (error) throw new Error(`indicators: ${error.message}`)
      }
    }
    await upsertBatches(supabase, 'series_ohlc', built.seriesOhlc, 'indicator_id,date', logger)
    await upsertBatches(supabase, 'series_1y', built.series1y, 'indicator_id,date', logger)
    await upsertBatches(supabase, 'etf_prices', built.etfRows, 'ticker,trade_date', logger)
  }

  const rows = built.etfRows.length + built.series1y.length + built.seriesOhlc.length
  logger.log(
    `FUTU ${dryRun ? 'dry-run' : 'write'}: etf=${built.etfRows.length} market=${built.series1y.length} rejected=${built.rejected.length}`,
  )
  return {
    status: built.rejected.length ? 'partial' : 'ok',
    rows,
    etfRows: built.etfRows.length,
    marketRows: built.series1y.length,
    rejected: built.rejected,
    latestDate: built.latestDate,
    durationMs: Date.now() - started,
  }
}

function parseCli(argv) {
  const flags = { file: null, dryRun: false }
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') flags.dryRun = true
    else if (arg.startsWith('--file=')) flags.file = arg.slice('--file='.length)
    else if (arg === '--file') flags.file = argv[++i]
  }
  return flags
}

async function main() {
  const flags = parseCli(process.argv)
  if (!flags.file) {
    console.error('usage: node scripts/sync/futu-json.mjs --file=futu.json [--dry-run]')
    process.exitCode = 1
    return
  }
  const result = await syncFutuJson(flags)
  console.log(JSON.stringify(result))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}