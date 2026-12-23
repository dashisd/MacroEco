/**
 * Upsert ~5y daily bars for the 31-ticker US ETF universe into etf_prices.
 *
 * The legacy etf_ratio_series table was removed; this loader no longer writes
 * relative-strength ratios. A missing print is skipped. This script never
 * deletes rows.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/ingest-etf.mjs
 *   node scripts/ingest-etf.mjs --dry-run
 *   import { ingestEtfs } from "./scripts/ingest-etf.mjs"
 *
 * URL falls back to VITE_SUPABASE_URL. A local .env is loaded only to fill
 * variables that are not already set, and only when writing. Secrets are never
 * printed.
 */
import { createClient } from '@supabase/supabase-js'
import { loadEnvFile } from './lib/env.mjs'

export { loadEnvFile }
import { pathToFileURL } from 'node:url'
import { ETF_UNIVERSE, universeRows } from './lib/etf-universe.mjs'
import { incrementalUpsert } from './lib/incremental-upsert.mjs'
import { ensureNetworkProxy } from './lib/net-proxy.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

/** Trading days back from today; ~10y covers CQRI's 5Y rolling window plus a 200MA warm-up. */
export const DEFAULT_LOOKBACK_DAYS = 365 * 10 + 10

/** Yahoo answers 403 from some regions; flip this after the first block. */
let yahooDisabled = false

/** Reset per-run source state so repeated ingestEtfs() calls behave the same. */
export function resetSourceState() {
  yahooDisabled = false
}


function isoDaysAgo(days) {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

function addIsoDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function nyDate(unixSeconds) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(unixSeconds * 1000))
}

function num(value) {
  if (value == null || value === '') return null
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[$,]/g, ''))
  return Number.isFinite(n) ? n : null
}

function parseNasdaqDate(text) {
  const [m, d, y] = String(text).split('/').map(Number)
  if (!y || !m || !d) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

async function fetchYahoo(ticker, fromIso, toIso) {
  const period1 = Math.floor(Date.parse(`${fromIso}T00:00:00Z`) / 1000)
  const period2 = Math.floor(Date.parse(`${toIso}T00:00:00Z`) / 1000) + 86400
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}` +
    `?period1=${period1}&period2=${period2}&interval=1d&includeAdjustedClose=true&events=div%7Csplit`
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
  if (!res.ok) throw new Error(`yahoo ${ticker} http ${res.status}`)
  const body = await res.json()
  const result = body?.chart?.result?.[0]
  if (!result) {
    const msg = body?.chart?.error?.description || 'empty chart'
    throw new Error(`yahoo ${ticker} ${msg}`)
  }
  const timestamps = result.timestamp ?? []
  const quote = result.indicators?.quote?.[0] ?? {}
  const adj = result.indicators?.adjclose?.[0]?.adjclose ?? []
  const bars = []
  for (let i = 0; i < timestamps.length; i++) {
    const close = num(quote.close?.[i])
    const adjClose = num(adj[i])
    if (close == null && adjClose == null) continue
    bars.push({
      trade_date: nyDate(timestamps[i]),
      open: num(quote.open?.[i]),
      high: num(quote.high?.[i]),
      low: num(quote.low?.[i]),
      close,
      adj_close: adjClose,
      volume: num(quote.volume?.[i]),
    })
  }
  return bars
}

async function fetchNasdaqOnce(ticker, fromIso, toIso) {
  const url =
    `https://api.nasdaq.com/api/quote/${ticker}/historical` +
    `?assetclass=etf&fromdate=${fromIso}&todate=${toIso}&limit=10000`
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json',
      Referer: 'https://www.nasdaq.com/',
    },
  })
  if (!res.ok) throw new Error(`nasdaq ${ticker} http ${res.status}`)
  const body = await res.json()
  const table = body?.data?.tradesTable
  const rows = table?.rows
  if (!Array.isArray(rows)) throw new Error(`nasdaq ${ticker} missing tradesTable`)
  return {
    total: Number(body?.data?.totalRecords ?? rows.length),
    bars: rows.map((row) => ({
      trade_date: parseNasdaqDate(row.date),
      open: num(row.open),
      high: num(row.high),
      low: num(row.low),
      close: num(row.close),
      adj_close: null,
      volume: num(row.volume),
    })).filter((bar) => bar.trade_date && (bar.close != null || bar.adj_close != null)),
  }
}

async function fetchNasdaq(ticker, fromIso, toIso, depth = 0) {
  const { total, bars } = await fetchNasdaqOnce(ticker, fromIso, toIso)
  if (bars.length >= total || fromIso >= toIso || depth > 6) return bars
  const start = Date.parse(`${fromIso}T00:00:00Z`)
  const end = Date.parse(`${toIso}T00:00:00Z`)
  const mid = new Date((start + end) / 2).toISOString().slice(0, 10)
  const left = await fetchNasdaq(ticker, fromIso, mid, depth + 1)
  const rightFrom = addIsoDays(mid, 1)
  if (rightFrom > toIso) return dedupeBars(left)
  const right = await fetchNasdaq(ticker, rightFrom, toIso, depth + 1)
  return dedupeBars([...left, ...right])
}

function dedupeBars(bars) {
  const byDate = new Map()
  for (const bar of bars) byDate.set(bar.trade_date, bar)
  return [...byDate.values()].sort((a, b) => a.trade_date.localeCompare(b.trade_date))
}

const NASDAQ_MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

/** Nasdaq info stamps look like "Dec 2, 2026". Parse them without timezone drift. */
export function parseNasdaqStamp(text) {
  const match = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(String(text ?? '').trim())
  if (!match) return null
  const month = NASDAQ_MONTHS[match[1].toLowerCase()]
  if (!month) return null
  const day = Number(match[2])
  if (!(day >= 1 && day <= 31)) return null
  return `${match[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

async function fetchNasdaqInfo(ticker) {
  const url = `https://api.nasdaq.com/api/quote/${ticker}/info?assetclass=etf`
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.nasdaq.com/' },
  })
  if (!res.ok) throw new Error(`nasdaq info ${ticker} http ${res.status}`)
  const body = await res.json()
  const data = body?.data
  if (!data) throw new Error(`nasdaq info ${ticker} empty payload`)
  return {
    marketStatus: String(data.marketStatus ?? '').trim(),
    lastSalePrice: num(data.primaryData?.lastSalePrice),
    quoteDate: parseNasdaqStamp(data.primaryData?.lastTradeTimestamp),
  }
}

/**
 * Nasdaq's historical table can lag the last completed session by a day. When
 * the quote endpoint confirms the market is closed and reports a newer
 * settlement date, append a close-only bar so the dashboard is not stuck on
 * yesterday. OHLC stays null and the row is tagged quality_flag=close_only.
 */
export function appendCloseOnlyBar(bars, quote, toIso) {
  const { marketStatus, lastSalePrice, quoteDate } = quote ?? {}
  if (marketStatus !== 'Closed') return bars
  if (!quoteDate || lastSalePrice == null || !(lastSalePrice > 0)) return bars
  if (toIso && quoteDate > toIso) return bars
  const last = bars.at(-1)?.trade_date ?? ''
  if (quoteDate <= last) return bars
  return [
    ...bars,
    {
      trade_date: quoteDate,
      open: null,
      high: null,
      low: null,
      close: lastSalePrice,
      adj_close: null,
      volume: null,
      source: 'nasdaq_quote',
      quality_flag: 'close_only',
    },
  ]
}

function isYahooBlocked(message) {
  return /\bhttp (403|429)\b/.test(message)
}

/**
 * Nasdaq stays primary; Yahoo is the backup. Some networks block Yahoo for the
 * machine's direct egress IP: the same URL returns 403 from Node/curl while a
 * browser behind the system proxy gets 200. scripts/lib/net-proxy.mjs fixes the
 * routing, so a 403 here is a configuration hint, not a dead source. Yahoo is
 * still disabled for the rest of the run after the first block so 31 tickers do
 * not each wait on the same rejection.
 */
async function fetchTicker(ticker, fromIso, toIso, logger) {
  const order = ['nasdaq', 'yahoo']
  const failures = []

  for (const source of order) {
    if (source === 'yahoo' && yahooDisabled) {
      failures.push('yahoo skipped (disabled after earlier 403/429)')
      continue
    }
    try {
      if (source === 'nasdaq') {
        const bars = dedupeBars(await fetchNasdaq(ticker, fromIso, toIso))
        if (!bars.length) {
          failures.push('nasdaq returned no bars')
          logger.warn(`${ticker}: nasdaq returned no bars`)
          continue
        }
        let quote = null
        try {
          quote = await fetchNasdaqInfo(ticker)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn(`${ticker}: nasdaq info failed (${message}); close-only backfill skipped`)
        }
        const filled = appendCloseOnlyBar(bars, quote, toIso)
        if (filled.length > bars.length) {
          logger.log(`${ticker}: appended close-only bar ${filled.at(-1)?.trade_date} from nasdaq quote`)
        }
        return { source: 'nasdaq', bars: filled }
      }

      const bars = dedupeBars(await fetchYahoo(ticker, fromIso, toIso))
      if (bars.length) return { source: 'yahoo', bars }
      failures.push('yahoo returned no bars')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (source === 'yahoo') {
        if (isYahooBlocked(message)) {
          yahooDisabled = true
          logger.warn(
            `${ticker}: yahoo failed (${message}); Yahoo rejects this host's direct egress. ` +
              'Set HTTPS_PROXY (or let scripts/lib/net-proxy.mjs pick up the system proxy) and retry.',
          )
        } else {
          logger.warn(`${ticker}: yahoo failed (${message})`)
        }
      } else {
        logger.warn(`${ticker}: nasdaq failed (${message})`)
      }
      failures.push(`${source} ${message}`)
    }
  }

  throw new Error(failures.join('; '))
}

function priceRows(ticker, source, bars, nowIso) {
  return bars.map((bar) => ({
    ticker,
    trade_date: bar.trade_date,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    adj_close: bar.adj_close,
    volume: bar.volume,
    source: bar.source ?? source,
    quality_flag: bar.quality_flag ?? 'single_source',
    updated_at: nowIso,
  }))
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  async function worker() {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      out[index] = await fn(items[index], index)
    }
  }
  const workers = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return out
}

export async function upsertBatches(supabase, table, rows, onConflict, logger = console) {
  try {
    return await incrementalUpsert(supabase, { table, rows, onConflict, logger })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Migration 007 adds 'close_only' to the etf_prices quality_flag check.
    // If it has not been applied yet, fall back to the already-allowed
    // 'single_source' flag: the bar still comes from one official Nasdaq
    // endpoint, only its OHLC columns are null.
    if (table === 'etf_prices' && /quality_flag/i.test(message)) {
      logger.warn(`etf_prices: quality_flag check rejects close_only (migration 007 pending?); retrying as single_source`)
      const patched = rows.map((row) => (row.quality_flag === 'close_only' ? { ...row, quality_flag: 'single_source' } : row))
      return incrementalUpsert(supabase, { table, rows: patched, onConflict, logger })
    }
    throw err
  }
}

function resolveClient(injected) {
  if (injected) return injected
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/**
 * Fetch the ETF universe and (unless dryRun) upsert etf_universe + etf_prices.
 *
 * A single ticker failure never aborts the stage; if every ticker fails the
 * stage throws. Writes are impossible in dry-run mode, which also means no
 * Supabase credentials are required.
 */
export async function ingestEtfs({
  dryRun = false,
  fromIso = null,
  toIso = null,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  logger = console,
  supabase: injectedSupabase = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const started = Date.now()
  resetSourceState()
  const end = toIso ?? nowIso.slice(0, 10)
  const start = fromIso ?? isoDaysAgo(lookbackDays)

  const fetched = await mapPool(ETF_UNIVERSE, 4, async (row) => {
    const { ticker } = row
    try {
      const result = await fetchTicker(ticker, start, end, logger)
      logger.log(
        `${ticker} ${result.source} ${result.bars.length} bars ${result.bars[0]?.trade_date} -> ${result.bars.at(-1)?.trade_date}`,
      )
      return { ticker, ...result, error: null }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`${ticker} failed: ${message}`)
      return { ticker, source: null, bars: [], error: message }
    }
  })

  const failures = fetched
    .filter((row) => row.error)
    .map((row) => ({ ticker: row.ticker, error: row.error }))
  const prices = fetched.flatMap((row) =>
    row.bars.length ? priceRows(row.ticker, row.source, row.bars, nowIso) : [],
  )
  const latestDate = prices.map((row) => row.trade_date).sort().at(-1) ?? null

  if (!prices.length) {
    throw new Error(`etf ingest produced no rows (${failures.length} ticker failures)`)
  }
  const status = failures.length ? 'partial' : 'ok'

  if (!dryRun) {
    const supabase = resolveClient(injectedSupabase)
    const universe = universeRows()
    const { error: universeError } = await supabase
      .from('etf_universe')
      .upsert(universe, { onConflict: 'ticker' })
    if (universeError) throw new Error(`etf_universe upsert: ${universeError.message}`)
    logger.log(`upserted etf_universe ${universe.length}`)
    await upsertBatches(supabase, 'etf_prices', prices, 'ticker,trade_date', logger)
  }

  logger.log(
    `ETF ${dryRun ? 'dry-run' : 'write'}: rows=${prices.length} latest=${latestDate ?? 'none'} failures=${failures.length}`,
  )
  return {
    status,
    rows: prices.length,
    latestDate,
    durationMs: Date.now() - started,
    failures,
  }
}

function parseCli(argv) {
  const flags = { dryRun: false, fromIso: null, toIso: null }
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') flags.dryRun = true
    else if (arg.startsWith('--from=')) flags.fromIso = arg.slice('--from='.length)
    else if (arg.startsWith('--to=')) flags.toIso = arg.slice('--to='.length)
  }
  return flags
}

async function main() {
  const flags = parseCli(process.argv)
  // .env may carry MACRO_ECO_PROXY; read it before proxy detection re-launches.
  loadEnvFile()
  ensureNetworkProxy(import.meta.url)
  const result = await ingestEtfs(flags)
  console.log(JSON.stringify(result))
  if (result.status !== 'ok') process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
