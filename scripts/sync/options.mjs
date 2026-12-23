/**
 * Options-structure sync: implied-volatility term structure from FUTU MCP,
 * DSPX from Yahoo Finance (Cboe fallback), Cboe put/call ratios, and the
 * derived ratio series the 期权结构 page renders.
 *
 *   node scripts/sync/options.mjs [--dry-run] [--full] [--skip-pc]
 *                                 [--pc-concurrency=6] [--pc-days=21]
 *
 * Sources:
 *   FUTU MCP quote_history_kline: US..VIX / US..VIX9D / US..VIX3M / US..VVIX
 *   Yahoo Finance chart API: ^DSPX (Cboe DSPX_History.csv fallback)
 *   Cboe volume_and_call_put_ratios/{total,index,equity}pc.csv (2006 -> 2019)
 *   Cboe Daily Market Statistics page (2019-10 -> today, every trading day)
 *
 * Derived here (never stored by the HTTP stage):
 *   vix_vix3m_ratio = VIX / VIX3M
 *   vix9d_vix_ratio = VIX9D / VIX
 *
 * A ratio row is emitted only when both legs print on the same date and the
 * denominator is non-zero. Missing history is reported, never fabricated.
 */
import { createClient } from '@supabase/supabase-js'
import { loadEnvFile } from '../lib/env.mjs'

export { loadEnvFile }
import { pathToFileURL } from 'node:url'
import { incrementalUpsert } from '../lib/incremental-upsert.mjs'
import { normalizeFutuDate } from './futu-json.mjs'
import {
  resolveFutuAccessToken,
  DEFAULT_FUTU_OAUTH_CACHE,
  readOAuthCache,
  refreshFutuAccessToken,
  withFutuRefreshLock,
  applyTokenResponse,
  writeOAuthCache,
} from './futu-oauth.mjs'
import { createFutuMcpClient } from './futu-mcp.mjs'
import { ensureNetworkProxy } from '../lib/net-proxy.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

export const OPTIONS_HISTORY_YEARS = 10

/** FUTU wire symbol -> dashboard indicator id. */
export const FUTU_OPTION_SYMBOLS = Object.freeze([
  { request: 'US..VIX', id: 'vix' },
  { request: 'US..VIX9D', id: 'vix9d' },
  { request: 'US..VIX3M', id: 'vix3m' },
  { request: 'US..VVIX', id: 'vvix' },
])

/** Cboe put/call CSV -> indicator id. */
export const CBOE_PC_FILES = Object.freeze([
  { file: 'totalpc.csv', id: 'cboe_pc_total' },
  { file: 'indexpc.csv', id: 'cboe_pc_index' },
  { file: 'equitypc.csv', id: 'cboe_pc_equity' },
])

export const OPTIONS_INDICATOR_META = Object.freeze([
  {
    id: 'vix9d',
    name: 'VIX9D',
    category: 'vol',
    frequency: 'day',
    unit: 'index',
    source_hint: 'FUTU MCP US..VIX9D（9日波动率指数）',
  },
  {
    id: 'vix3m',
    name: 'VIX3M',
    category: 'vol',
    frequency: 'day',
    unit: 'index',
    source_hint: 'FUTU MCP US..VIX3M（3个月波动率指数；FUTU 已下架 .VX3MN 代码）',
  },
  {
    id: 'vvix',
    name: 'VVIX',
    category: 'vol',
    frequency: 'day',
    unit: 'index',
    source_hint: 'FUTU MCP US..VVIX（VIX 的波动率）',
  },
  {
    id: 'vix_vix3m_ratio',
    name: 'VIX/VIX3M',
    category: 'vol',
    frequency: 'day',
    unit: 'ratio',
    source_hint: '自建：VIX ÷ VIX3M（同源 FUTU 日线）',
  },
  {
    id: 'vix9d_vix_ratio',
    name: 'VIX9D/VIX',
    category: 'vol',
    frequency: 'day',
    unit: 'ratio',
    source_hint: '自建：VIX9D ÷ VIX（同源 FUTU 日线）',
  },
  {
    id: 'cboe_pc_total',
    name: '全市场 P/C',
    category: 'options_flow',
    frequency: 'day',
    unit: 'ratio',
    source_hint: 'Cboe Daily Market Statistics（全市场 Put/Call 成交量比）',
  },
  {
    id: 'cboe_pc_index',
    name: '指数 P/C',
    category: 'options_flow',
    frequency: 'day',
    unit: 'ratio',
    source_hint: 'Cboe Daily Market Statistics（指数期权 Put/Call）',
  },
  {
    id: 'cboe_pc_equity',
    name: '个股 P/C',
    category: 'options_flow',
    frequency: 'day',
    unit: 'ratio',
    source_hint: 'Cboe Daily Market Statistics（个股期权 Put/Call）',
  },
])


function numeric(value) {
  const text = String(value ?? '').trim().replace(/,/g, '')
  if (!text || text === '.' || /^n\/?a$/i.test(text)) return null
  const n = Number(text)
  return Number.isFinite(n) ? n : null
}

/** Accepts 2006-11-01, 11/1/2006 and 20261130 (already covered by FUTU). */
export function parseUsDate(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(text)
  if (m) {
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3])
    return `${year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
  }
  return null
}

export function isoDaysAgo(days, base = new Date()) {
  const d = new Date(base.getTime())
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

export function tenYearStart(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  d.setUTCFullYear(d.getUTCFullYear() - OPTIONS_HISTORY_YEARS)
  return d.toISOString().slice(0, 10)
}

export function todayIso(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    .toISOString()
    .slice(0, 10)
}

/** Every weekday in [start, end]; exchange holidays are filtered by the parser. */
export function weekdayDates(start, end) {
  const out = []
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86400000) {
    const d = new Date(t).getUTCDay()
    if (d !== 0 && d !== 6) out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}

export function buildPcDailyUrl(date) {
  return `https://www.cboe.com/markets/us/options/market-statistics/daily?dt=${date}`
}

/**
 * The daily page is a Next.js RSC document. The three headline ratios live in
 * the `optionsData.ratios` flight payload, e.g.
 *   \"name\":\"TOTAL PUT/CALL RATIO\",\"value\":\"0.91\"
 * Weekends/holidays render the shell with no ratios, so nulls are meaningful.
 */
export function parseCboeDailyPc(html) {
  const text = String(html ?? '').replace(/\\"/g, '"').replace(/&quot;/g, '"')
  const grab = (name) => {
    const m = new RegExp(`"name":"${name}","value":"([^"]+)"`).exec(text)
    return m ? numeric(m[1]) : null
  }
  return {
    total: grab('TOTAL PUT/CALL RATIO'),
    index: grab('INDEX PUT/CALL RATIO'),
    equity: grab('EQUITY PUT/CALL RATIO'),
  }
}

/** Cboe's public P/C CSV: a prose block, a title row, a header, then data. */
export function parseCboePcCsv(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/)
  const headerIdx = lines.findIndex((line) => /^date\s*,/i.test(line.trim()))
  if (headerIdx < 0) return []
  const header = lines[headerIdx].split(',').map((cell) => cell.trim().toUpperCase())
  const dateIdx = header.findIndex((cell) => cell === 'DATE')
  // Header text varies between exports: "P/C RATIO" and "PUT/CALL RATIO".
  const ratioIdx = header.findIndex((cell) => /P\/C|PUT\/CALL/.test(cell))
  const rows = []
  for (const line of lines.slice(headerIdx + 1)) {
    const cells = line.split(',')
    const date = parseUsDate(cells[dateIdx])
    const ratio = numeric(cells[ratioIdx])
    if (!date || ratio == null) continue
    rows.push({ date, value: ratio })
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date))
}

/** Yahoo chart API payload -> [{ date, value }]. */
export function parseYahooChart(json) {
  const result = json?.chart?.result?.[0]
  const timestamps = result?.timestamp
  const closes = result?.indicators?.quote?.[0]?.close
  if (!Array.isArray(timestamps) || !Array.isArray(closes)) return []
  const rows = []
  for (let i = 0; i < timestamps.length; i += 1) {
    const value = closes[i]
    if (value == null || !Number.isFinite(Number(value))) continue
    rows.push({ date: new Date(Number(timestamps[i]) * 1000).toISOString().slice(0, 10), value: Number(value) })
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date))
}

/** Cboe DSPX CSV has a simple DATE,<VALUE> header (with a short preamble). */
export function parseCboeCloseCsv(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/)
  const headerIdx = lines.findIndex((line) => /^date\s*,/i.test(line.trim()))
  if (headerIdx < 0) return []
  const header = lines[headerIdx].split(',').map((cell) => cell.trim().toUpperCase())
  const dateIdx = header.findIndex((cell) => cell === 'DATE')
  const valueIdx = dateIdx === 0 ? 1 : header.findIndex((cell, i) => i !== dateIdx && cell)
  const rows = []
  for (const line of lines.slice(headerIdx + 1)) {
    const cells = line.split(',')
    const date = parseUsDate(cells[dateIdx])
    const value = numeric(cells[valueIdx])
    if (!date || value == null) continue
    rows.push({ date, value })
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Same-date ratio. Missing legs and zero denominators are dropped, so the
 * series never carries an implied 0 or a forward-filled denominator.
 */
export function computeRatioSeries(numerator, denominator) {
  const den = new Map()
  for (const row of denominator ?? []) {
    if (row?.value == null) continue
    const value = Number(row.value)
    if (Number.isFinite(value) && value !== 0) den.set(row.date, value)
  }
  const out = []
  for (const row of numerator ?? []) {
    if (row?.value == null) continue
    const value = Number(row.value)
    const base = den.get(row.date)
    if (!Number.isFinite(value) || base == null) continue
    out.push({ date: row.date, value: Number((value / base).toFixed(6)) })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

function barDate(bar) {
  return normalizeFutuDate(bar?.date ?? bar?.time_key ?? bar?.time)
}

/**
 * Walk FUTU's backward kline pagination (`pagination.next_page_token`) until
 * `start` is reached. A page with no bars or no token ends the walk.
 */
export async function fetchFutuHistoryPages({
  client,
  symbol,
  start,
  end,
  num = 370,
  maxPages = 40,
  full = true,
}) {
  const bars = new Map()
  let pageToken = null
  let pages = 0
  for (; pages < maxPages; pages += 1) {
    const args = { symbol, num, ktype: 2, autype: 0, end }
    if (pageToken) args.page_token = pageToken
    const raw = await client.callTool('quote_history_kline', args)
    const code = raw?.ret_code
    if (code != null && code !== 0) throw new Error(raw?.ret_msg || `ret_code ${code}`)
    const list = raw?.data?.kline_list ?? raw?.kline_list ?? []
    let oldest = null
    for (const bar of list) {
      const date = barDate(bar)
      const close = Number(bar?.close)
      if (!date || !Number.isFinite(close)) continue
      bars.set(date, { date, value: close })
      if (!oldest || date < oldest) oldest = date
    }
    if (!full) break
    if (!raw?.pagination?.has_more) break
    if (oldest && oldest <= start) break
    const next = raw.pagination.next_page_token
    if (!next) break
    pageToken = next
  }
  const rows = [...bars.values()]
    .filter((row) => row.date >= start && row.date <= end)
    .sort((a, b) => a.date.localeCompare(b.date))
  return { rows, pages: pages + 1 }
}

function coverage(rows) {
  if (!rows?.length) return { first: null, last: null, count: 0 }
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date))
  return { first: sorted[0].date, last: sorted.at(-1).date, count: sorted.length }
}

async function fetchText(url, { attempts = 3 } = {}) {
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } })
      if (!res.ok) throw new Error(`http ${res.status} ${url}`)
      return await res.text()
    } catch (err) {
      lastError = err
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 400 * attempt))
    }
  }
  throw lastError
}

async function fetchYahooDspx({ start, end, logger, failedSources }) {
  const period1 = Math.floor(Date.parse(`${start}T00:00:00Z`) / 1000)
  const period2 = Math.floor(Date.parse(`${end}T23:59:59Z`) / 1000)
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/%5EDSPX` +
    `?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplits`
  let yahoo = []
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
    if (!res.ok) throw new Error(`http ${res.status}`)
    yahoo = parseYahooChart(await res.json())
    if (!yahoo.length) throw new Error('no rows parsed')
    logger.log(`yahoo DSPX ${yahoo.length} rows (${yahoo[0].date} -> ${yahoo.at(-1).date})`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    failedSources.push({ name: 'dspx:yahoo', reason: message })
    logger.warn(`yahoo DSPX failed: ${message}; using Cboe archive`)
  }

  // Yahoo ^DSPX only serves a rolling ~2.5y window, so the Cboe DSPX history
  // CSV backfills the older decade. Yahoo values win where both print.
  let cboe = []
  try {
    const text = await fetchText('https://cdn.cboe.com/api/global/us_indices/daily_prices/DSPX_History.csv')
    cboe = parseCboeCloseCsv(text).filter((row) => row.date >= start && row.date <= end)
    if (!cboe.length) throw new Error('no rows parsed')
    logger.log(`cboe DSPX archive ${cboe.length} rows (${cboe[0].date} -> ${cboe.at(-1).date})`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    failedSources.push({ name: 'dspx:cboe', reason: message })
    logger.warn(`cboe DSPX archive failed: ${message}`)
  }

  const merged = new Map()
  for (const row of cboe) merged.set(row.date, row)
  for (const row of yahoo) merged.set(row.date, row)
  const rows = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))

  let source = 'none'
  if (yahoo.length && cboe.length) source = 'yahoo+cboe'
  else if (yahoo.length) source = 'yahoo'
  else if (cboe.length) source = 'cboe-fallback'
  if (rows.length) {
    logger.log(`dspx merged ${rows.length} rows (${rows[0].date} -> ${rows.at(-1).date}) source=${source}`)
  }
  return { rows, source }
}

async function fetchCboePcCsv({ start, logger, failedSources }) {
  const out = {}
  for (const { file, id } of CBOE_PC_FILES) {
    try {
      const text = await fetchText(
        `https://cdn.cboe.com/resources/options/volume_and_call_put_ratios/${file}`,
      )
      const rows = parseCboePcCsv(text).filter((row) => row.date >= start)
      out[id] = rows
      logger.log(`cboe ${file} -> ${id} ${rows.length} rows (${rows[0]?.date ?? '-'} -> ${rows.at(-1)?.date ?? '-'})`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      out[id] = []
      failedSources.push({ name: `cboe:${file}`, reason: message })
      logger.warn(`cboe ${file} failed: ${message}`)
    }
  }
  return out
}

/**
 * Fetch one Cboe daily page per candidate date, bounded concurrency. Pages for
 * holidays return no ratios and are simply skipped.
 */
export async function fetchCboePcDaily({
  dates,
  concurrency = 6,
  logger = null,
  failedDates = [],
}) {
  const out = new Map()
  const queue = [...dates]
  let done = 0
  async function worker() {
    for (;;) {
      const date = queue.shift()
      if (!date) return
      try {
        const html = await fetchText(buildPcDailyUrl(date), { attempts: 2 })
        const ratios = parseCboeDailyPc(html)
        if (ratios.total != null || ratios.index != null || ratios.equity != null) out.set(date, ratios)
      } catch (err) {
        failedDates.push({ date, reason: err instanceof Error ? err.message : String(err) })
      }
      done += 1
      if (logger && done % 100 === 0) logger.log(`cboe daily p/c ${done}/${dates.length}`)
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length || 1)) }, worker)
  await Promise.all(workers)
  return out
}

function seriesRows(id, rows) {
  return (rows ?? []).map((row) => ({ indicator_id: id, date: row.date, value: row.value }))
}

/**
 * Refresh an OAuth access token after FUTU rejects a cached one with 401. A
 * cached token can look fresh by `expires_at` yet already be revoked, so the
 * sync retries once with a token minted from the stored refresh_token.
 */
async function refreshFutuToken({ cachePath, logger, fetchImpl }) {
  // Hold the same single-flight lock the orchestrator uses: two processes
  // redeeming one refresh token makes FUTU revoke the whole token family.
  return withFutuRefreshLock(
    cachePath,
    async () => {
      const cache = readOAuthCache(cachePath)
      if (!cache?.refresh_token) {
        throw new Error('FUTU access token rejected and no refresh_token cached; run `npm run auth:futu`')
      }
      logger?.log?.('[futu] cached token rejected (401); refreshing via refresh_token')
      const payload = await refreshFutuAccessToken({
        tokenEndpoint: cache.token_endpoint,
        clientId: cache.client_id,
        refreshToken: cache.refresh_token,
        resource: cache.resource ?? 'https://mcp.futunn.com',
        fetchImpl,
      })
      const next = applyTokenResponse(cache, payload)
      try {
        writeOAuthCache(cachePath, next)
      } catch (err) {
        logger?.warn?.(`[futu] could not persist refreshed token: ${err instanceof Error ? err.message : err}`)
      }
      return next.access_token
    },
    { logger },
  )
}

async function readExistingDates(supabase, indicatorId) {
  const dates = new Set()
  const pageSize = 1000
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('series_1y')
      .select('date')
      .eq('indicator_id', indicatorId)
      .order('date', { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) throw new Error(`series_1y dates: ${error.message}`)
    for (const row of data ?? []) dates.add(row.date)
    if (!data || data.length < pageSize) break
  }
  return dates
}

export function pickPcDates({ start, end, csvDates, existing = new Set(), full = false, refreshDays = 21 }) {
  const all = weekdayDates(start, end).filter((date) => !csvDates.has(date))
  if (full) return all.filter((date) => !existing.has(date))
  const since = isoDaysAgo(refreshDays, new Date(`${end}T00:00:00Z`))
  return all.filter((date) => date >= since && !existing.has(date))
}

function mergeDated(base, extra) {
  const map = new Map()
  for (const row of base ?? []) map.set(row.date, row)
  for (const row of extra ?? []) map.set(row.date, row)
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export async function syncOptions({
  dryRun = false,
  full = false,
  supabase: injectedSupabase,
  logger = console,
  now = new Date(),
  futuClient = null,
  futuToken = process.env.FUTU_MCP_TOKEN ?? null,
  oauthCachePath = DEFAULT_FUTU_OAUTH_CACHE,
  pcConcurrency = 6,
  pcDays = 21,
  skipPc = false,
  skipFutu = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const started = Date.now()
  const start = tenYearStart(now)
  const end = todayIso(now)
  const failedSources = []
  const failedDates = []

  const futu = {}
  if (skipFutu) {
    for (const target of FUTU_OPTION_SYMBOLS) futu[target.id] = []
  } else {
    let client = futuClient
    let closeClient = null
    const openClient = async (forceRefresh) => {
      if (client) return client
      let token = null
      if (forceRefresh) token = await refreshFutuToken({ cachePath: oauthCachePath, logger, fetchImpl })
      else token = futuToken
      if (!token) {
        const resolved = await resolveFutuAccessToken({ cachePath: oauthCachePath, logger, fetchImpl })
        token = resolved.token
      }
      if (!token) throw new Error('FUTU token missing: run `npm run auth:futu` or set FUTU_MCP_TOKEN')
      client = await createFutuMcpClient({ token, fetchImpl })
      closeClient = client.close ?? null
      return client
    }
    const resetClient = async () => {
      if (closeClient) {
        try {
          await closeClient()
        } catch {
          /* ignore close errors on a rejected client */
        }
      }
      closeClient = null
      client = null
    }
    try {
      for (const target of FUTU_OPTION_SYMBOLS) {
        try {
          let c = await openClient(false)
          let result
          try {
            result = await fetchFutuHistoryPages({ client: c, symbol: target.request, start, end, full })
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            const rejected = !futuClient && /401|invalid_token|re-authorize/i.test(message)
            if (!rejected) throw err
            await resetClient()
            c = await openClient(true)
            result = await fetchFutuHistoryPages({ client: c, symbol: target.request, start, end, full })
          }
          const { rows, pages } = result
          futu[target.id] = rows
          logger.log(`futu ${target.request} -> ${target.id} ${rows.length} rows / ${pages} page(s) (${rows[0]?.date ?? '-'} -> ${rows.at(-1)?.date ?? '-'})`)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          futu[target.id] = []
          failedSources.push({ name: `futu:${target.request}`, reason: message })
          logger.warn(`futu ${target.request} failed: ${message}`)
        }
      }
    } finally {
      if (closeClient) await closeClient()
    }
  }

  const dspx = await fetchYahooDspx({ start, end, logger, failedSources })
  const provided = await fetchCboePcCsv({ start, logger, failedSources })

  let supabase = injectedSupabase
  if (!dryRun && !supabase) {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
    supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  }

  const pc = { ...provided }
  if (!skipPc) {
    const csvDates = new Set()
    for (const rows of Object.values(provided)) for (const row of rows) csvDates.add(row.date)
    const existing = new Set()
    if (supabase) {
      try {
        for (const date of await readExistingDates(supabase, 'cboe_pc_total')) existing.add(date)
      } catch (err) {
        logger.warn(`read existing cboe_pc_total dates failed: ${err instanceof Error ? err.message : err}`)
      }
    }
    const csvLast = [...csvDates].sort().at(-1) ?? start
    const dailyStart = csvLast < start ? start : isoDaysAgo(-1, new Date(`${csvLast}T00:00:00Z`))
    const dates = pickPcDates({ start: dailyStart, end, csvDates, existing, full, refreshDays: pcDays })
    logger.log(`cboe daily p/c candidates ${dates.length} (${dailyStart} -> ${end}, full=${full})`)
    if (dates.length) {
      const daily = await fetchCboePcDaily({ dates, concurrency: pcConcurrency, logger, failedDates })
      const total = []
      const index = []
      const equity = []
      for (const [date, row] of daily) {
        if (row.total != null) total.push({ date, value: row.total })
        if (row.index != null) index.push({ date, value: row.index })
        if (row.equity != null) equity.push({ date, value: row.equity })
      }
      pc.cboe_pc_total = mergeDated(pc.cboe_pc_total, total)
      pc.cboe_pc_index = mergeDated(pc.cboe_pc_index, index)
      pc.cboe_pc_equity = mergeDated(pc.cboe_pc_equity, equity)
      logger.log(`cboe daily p/c filled ${daily.size} trading days`)
    }
    if (failedDates.length) failedSources.push({ name: 'cboe:daily', reason: `${failedDates.length} date(s) failed` })
  }

  const vix = futu.vix ?? []
  const series = {
    vix,
    vix9d: futu.vix9d ?? [],
    vix3m: futu.vix3m ?? [],
    vvix: futu.vvix ?? [],
    dspx: dspx.rows,
    vix_vix3m_ratio: computeRatioSeries(futu.vix ?? [], futu.vix3m ?? []),
    vix9d_vix_ratio: computeRatioSeries(futu.vix9d ?? [], futu.vix ?? []),
    cboe_pc_total: pc.cboe_pc_total ?? [],
    cboe_pc_index: pc.cboe_pc_index ?? [],
    cboe_pc_equity: pc.cboe_pc_equity ?? [],
  }

  const series1y = Object.entries(series).flatMap(([id, rows]) => seriesRows(id, rows))
  const latestDate = series1y.map((row) => row.date).sort().at(-1) ?? null
  const coverageById = Object.fromEntries(
    Object.entries(series).map(([id, rows]) => [id, coverage(rows)]),
  )
  const missing = OPTIONS_INDICATOR_META.map((meta) => meta.id).filter((id) => !series[id]?.length)

  logger.log(
    `options ${dryRun ? 'dry-run' : 'write'}: rows=${series1y.length} latest=${latestDate ?? 'none'} ` +
      `dspxSource=${dspx.source} failedSources=${failedSources.length} failedDates=${failedDates.length}`,
  )
  for (const [id, cov] of Object.entries(coverageById)) {
    logger.log(`coverage ${id.padEnd(18)} ${cov.first ?? '-'} -> ${cov.last ?? '-'} n=${cov.count}`)
  }

  if (!dryRun) {
    const { error } = await supabase.from('indicators').upsert(OPTIONS_INDICATOR_META, { onConflict: 'id' })
    if (error) throw new Error(`indicators: ${error.message}`)
    await incrementalUpsert(supabase, {
      table: 'series_1y',
      rows: series1y,
      onConflict: 'indicator_id,date',
      logger,
    })
  }

  const status = missing.length ? (missing.length >= OPTIONS_INDICATOR_META.length ? 'error' : 'partial') : failedSources.length ? 'partial' : 'ok'
  return {
    status,
    rows: series1y.length,
    latestDate,
    durationMs: Date.now() - started,
    window: { start, end },
    coverage: coverageById,
    dspxSource: dspx.source,
    failedSources,
    failedDates,
    missing,
  }
}

function parseCli(argv) {
  const flags = {
    dryRun: false,
    full: false,
    skipPc: false,
    pcConcurrency: 6,
    pcDays: 21,
  }
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') flags.dryRun = true
    else if (arg === '--full') flags.full = true
    else if (arg === '--skip-pc') flags.skipPc = true
    else if (arg.startsWith('--pc-concurrency=')) flags.pcConcurrency = Number(arg.split('=')[1]) || 6
    else if (arg.startsWith('--pc-days=')) flags.pcDays = Number(arg.split('=')[1]) || 21
  }
  return flags
}

async function main() {
  const flags = parseCli(process.argv)
  loadEnvFile('.')
  ensureNetworkProxy(import.meta.url)
  const result = await syncOptions(flags)
  console.log(JSON.stringify(result))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
