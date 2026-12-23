/**
 * FUTU MCP client over the Streamable HTTP transport.
 *
 * The FUTU quote server exposes an MCP endpoint (default
 * https://mcp.futunn.com/mcp) that speaks JSON-RPC 2.0. Codex talks to it with
 * an OAuth bearer token; this module lets a plain Node process reuse a token
 * from the environment so the daily sync no longer depends on a manual export.
 *
 *   FUTU_MCP_TOKEN=<bearer token>   # optional override; prefer `npm run auth:futu`
 *   FUTU_MCP_URL=https://mcp.futunn.com/mcp   # optional override
 *
 * The MCP kline envelope does not repeat the security code on every bar, so
 * the fetcher re-attaches `code` on the envelope. `parseFutuPayload` in
 * ./futu-json.mjs already inherits it, which keeps this file transport-only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { loadEnvFile } from '../lib/env.mjs'

export { loadEnvFile }

import { ETF_TICKERS } from '../lib/etf-universe.mjs'

export const DEFAULT_FUTU_MCP_URL = 'https://mcp.futunn.com/mcp'
export const DEFAULT_FUTU_CACHE_PATH = 'data/futu/latest.json'
export const DEFAULT_FUTU_NUM_BARS = 5
const MCP_PROTOCOL_VERSION = '2025-06-18'

/**
 * Symbols the dashboard renders. `request` is what FUTU expects on the wire,
 * `code` is echoed back on every envelope. FUTU indexes use a double dot
 * (US..SPX) while the normalizer collapses it to US.SPX.
 */
export const FUTU_QUOTE_TARGETS = Object.freeze([
  { request: 'US..SPX', code: 'US..SPX' },
  { request: 'US..IXIC', code: 'US..IXIC' },
  { request: 'US..DJI', code: 'US..DJI' },
  { request: 'US..VIX', code: 'US..VIX' },
  { request: 'US.GCmain', code: 'US.GCmain' },
  { request: 'US.CLmain', code: 'US.CLmain' },
  { request: 'US.BZmain', code: 'US.BZmain' },
  { request: 'FX.USDJPY', code: 'FX.USDJPY' },
  { request: 'JP..N225', code: 'JP..N225' },
  { request: 'FX.USDEUR', code: 'FX.USDEUR' },
  { request: 'FX.USDHKD', code: 'FX.USDHKD' },
  { request: 'HK.800000', code: 'HK.800000' },
  { request: 'FX.USDCNY', code: 'FX.USDCNY' },
  { request: 'SH.000300', code: 'SH.000300' },
])

/**
 * US ETF codes for etf_prices. Pulled with `autype: 1` (forward adjusted) so the
 * close matches the dashboard's adjusted series; indices keep the raw price.
 */
export const FUTU_ETF_TARGETS = Object.freeze(
  ETF_TICKERS.map((ticker) => ({ request: `US.${ticker}`, code: `US.${ticker}`, autype: 1 })),
)

/** Minimal .env reader: values already present in the environment win. */

/**
 * Parse an MCP response body. Streamable HTTP servers answer either with a
 * plain JSON document or with a single SSE frame carrying the JSON-RPC reply.
 */
export function parseMcpResponseBody(text, contentType = '') {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  if (!contentType.includes('text/event-stream')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      /* fall through to SSE parsing */
    }
  }
  const messages = []
  for (const block of trimmed.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n')
    if (!data) continue
    if (data === '[DONE]') continue
    try {
      messages.push(JSON.parse(data))
    } catch {
      /* ignore keep-alive fragments */
    }
  }
  if (messages.length) return messages.at(-1)
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/**
 * Create an initialized MCP session against the FUTU endpoint.
 * Returns `{ callTool, close }`.
 */
export async function createFutuMcpClient({
  url = DEFAULT_FUTU_MCP_URL,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
  clientName = 'macroeco-sync',
} = {}) {
  if (!token) {
    throw new Error(
      'FUTU bearer token was not provided; run `npm run auth:futu` (OAuth) or set FUTU_MCP_TOKEN, or pass --futu-file=<export.json>.',
    )
  }
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this runtime')

  let sessionId = null
  let nextId = 1
  let initialized = false

  async function post(message) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    }
    if (sessionId) headers['mcp-session-id'] = sessionId
    if (initialized) headers['mcp-protocol-version'] = MCP_PROTOCOL_VERSION
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const sid = res.headers?.get?.('mcp-session-id')
    if (sid) sessionId = sid
    if (res.status === 202 || res.status === 204) return null
    const text = await res.text()
    const payload = parseMcpResponseBody(text, res.headers?.get?.('content-type') ?? '')
    if (!res.ok) {
      const detail = text.slice(0, 300).trim()
      throw new Error(`FUTU MCP HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    if (payload?.error) {
      const err = payload.error
      throw new Error(`FUTU MCP ${err.code ?? 'error'}: ${err.message ?? JSON.stringify(err)}`)
    }
    return payload
  }

  async function rpc(method, params) {
    const reply = await post({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params,
    })
    if (!reply) throw new Error(`FUTU MCP ${method} returned an empty response`)
    return reply.result ?? reply
  }

  const initialize = await rpc('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: clientName, version: '0.1.0' },
  })
  initialized = true
  const server = initialize?.serverInfo?.name ?? null
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' })

  async function callTool(name, args) {
    const result = await rpc('tools/call', { name, arguments: args })
    const content = Array.isArray(result?.content) ? result.content : []
    const text = content
      .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim()
    if (result?.isError) {
      throw new Error(`FUTU tool ${name} failed: ${text || 'unknown error'}`)
    }
    if (!text) return result
    try {
      return JSON.parse(text)
    } catch {
      return { raw: text }
    }
  }

  return { callTool, server, url, get sessionId() { return sessionId } }
}

/**
 * FUTU's quote_history_kline rejects calls without `end`/`next_time`
 * ("at least one of 'end' or 'next_time' is required"), so a live pull must
 * always send an end date. Default to today in the dashboard timezone.
 */
export function futuEndDate(now = new Date(), timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const get = (type) => parts.find((part) => part.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/**
 * Pull daily klines for every dashboard symbol. Per-symbol failures never abort
 * the sweep: they are returned as `failures` and mirrored into the snapshot so
 * the normalizer can report them instead of silently dropping the series.
 */
export async function fetchFutuKlines({
  client,
  symbols = FUTU_QUOTE_TARGETS,
  num = DEFAULT_FUTU_NUM_BARS,
  ktype = 2,
  autype = 0,
  end = null,
  logger = null,
  now = new Date(),
} = {}) {
  if (!client || typeof client.callTool !== 'function') {
    throw new Error('fetchFutuKlines needs an initialized MCP client')
  }
  const envelopes = []
  const failures = []
  const effectiveEnd = end || futuEndDate(now)
  for (const target of symbols) {
    const request = typeof target === 'string' ? target : target.request
    const code = typeof target === 'string' ? target : (target.code ?? target.request)
    const targetAutype =
      typeof target === 'object' && target?.autype != null ? target.autype : autype
    try {
      const raw = await client.callTool('quote_history_kline', {
        symbol: request,
        num,
        ktype,
        autype: targetAutype,
        end: effectiveEnd,
      })
      const retCode = raw?.ret_code
      if (retCode != null && retCode !== 0) {
        const reason = raw?.ret_msg || `ret_code ${retCode}`
        failures.push({ code, reason })
        envelopes.push({ code, ret_code: retCode, ret_msg: raw?.ret_msg, reason })
        logger?.warn?.(`[futu] ${code}: ${reason}`)
        continue
      }
      // Keep the requested code authoritative: some servers echo a display
      // code that the normalizer would otherwise treat as a different symbol.
      envelopes.push({ ...raw, code })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      failures.push({ code, reason })
      envelopes.push({ code, reason })
      logger?.warn?.(`[futu] ${code}: ${reason}`)
    }
  }
  return {
    source: 'futu-mcp',
    fetchedAt: now.toISOString(),
    envelopes,
    failures,
  }
}

/** Snapshot shape understood by `parseFutuPayload` (top-level `quotes` list). */
export function buildFutuSnapshot(result) {
  return {
    source: result?.source ?? 'futu-mcp',
    fetched_at: result?.fetchedAt ?? new Date().toISOString(),
    quotes: Array.isArray(result?.envelopes) ? result.envelopes : [],
  }
}

export function writeFutuSnapshot(snapshot, path = DEFAULT_FUTU_CACHE_PATH) {
  const abs = resolve(path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  return abs
}

export function readFutuSnapshot(path = DEFAULT_FUTU_CACHE_PATH) {
  const abs = resolve(path)
  if (!existsSync(abs)) return null
  try {
    return JSON.parse(readFileSync(abs, 'utf8'))
  } catch {
    return null
  }
}
