import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildFutuRows } from '../scripts/sync/futu-json.mjs'
import {
  buildFutuSnapshot,
  createFutuMcpClient,
  fetchFutuKlines,
  parseMcpResponseBody,
} from '../scripts/sync/futu-mcp.mjs'

const NOW = new Date('2026-12-01T00:00:00.000Z')

test('parseMcpResponseBody decodes plain JSON and SSE frames', () => {
  const plain = parseMcpResponseBody(
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }),
  )
  assert.equal(plain.result.ok, true)

  const sse = parseMcpResponseBody(
    'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n',
    'text/event-stream; charset=utf-8',
  )
  assert.equal(sse.id, 2)
  assert.equal(sse.result.ok, true)
  assert.equal(parseMcpResponseBody('', 'text/plain'), null)
})

test('fetchFutuKlines reattaches requested codes and isolates failures', async () => {
  const seen = []
  const client = {
    async callTool(name, args) {
      assert.equal(name, 'quote_history_kline')
      seen.push(args.symbol)
      // quote_history_kline rejects calls without end/next_time.
      assert.equal(args.end, '2026-12-01')
      if (args.symbol === 'US..VIX') {
        return { ret_code: -1, ret_msg: 'no quote permission' }
      }
      return {
        // A server-side display code must not overwrite the requested code.
        code: 'SERVER.ALIAS',
        ret_code: 0,
        data: {
          kline_list: [
            { date: 20261128, open: 7300, high: 7360, low: 7280, close: 7340, volume: 100 },
            { date: 20261130, open: 7328.27, high: 7372.7, low: 7304.94, close: 7344.73, volume: 120 },
          ],
        },
      }
    },
  }

  const result = await fetchFutuKlines({
    client,
    now: NOW,
    symbols: [
      { request: 'US..SPX', code: 'US..SPX' },
      { request: 'US..VIX', code: 'US..VIX' },
    ],
  })

  assert.deepEqual(seen, ['US..SPX', 'US..VIX'])
  assert.equal(result.envelopes[0].code, 'US..SPX')
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].code, 'US..VIX')

  const snapshot = buildFutuSnapshot(result)
  assert.equal(snapshot.fetched_at, NOW.toISOString())
  assert.equal(snapshot.quotes.length, 2)

  const built = buildFutuRows(snapshot, { nowIso: NOW.toISOString() })
  assert.equal(built.series1y.length, 2)
  assert.ok(built.series1y.find((row) => row.indicator_id === 'sp500' && row.value === 7344.73))
  assert.equal(built.rejected.length, 1)
  assert.equal(built.rejected[0].reason, 'no quote permission')
  assert.equal(built.latestDate, '2026-11-30')
})

test('createFutuMcpClient initializes a session and parses tool text JSON', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    const message = JSON.parse(init.body)
    requests.push({ url, message, headers: init.headers })
    if (message.method === 'initialize') {
      return {
        ok: true,
        status: 200,
        headers: {
          get(name) {
            if (name.toLowerCase() === 'mcp-session-id') return 'session-1'
            if (name.toLowerCase() === 'content-type') return 'application/json'
            return null
          },
        },
        async text() {
          return JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { serverInfo: { name: 'mock-futu' } },
          })
        },
      }
    }
    if (message.method === 'notifications/initialized') {
      return {
        ok: true,
        status: 202,
        headers: { get: () => null },
        async text() { return '' },
      }
    }
    if (message.method === 'tools/call') {
      return {
        ok: true,
        status: 200,
        headers: {
          get(name) {
            return name.toLowerCase() === 'content-type' ? 'text/event-stream' : null
          },
        },
        async text() {
          const body = {
            ret_code: 0,
            data: { kline_list: [{ date: 20261130, close: 7344.73 }] },
          }
          return `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: JSON.stringify(body) }] },
          })}\n\n`
        },
      }
    }
    throw new Error(`unexpected method ${message.method}`)
  }

  const client = await createFutuMcpClient({
    url: 'https://example.test/mcp',
    token: 'test-token',
    fetchImpl,
  })
  assert.equal(client.server, 'mock-futu')
  assert.equal(client.sessionId, 'session-1')
  assert.equal(requests[0].headers.authorization, 'Bearer test-token')
  const quote = await client.callTool('quote_history_kline', { symbol: 'US..SPX', num: 1 })
  assert.equal(requests[2].headers['mcp-session-id'], 'session-1')
  assert.equal(quote.ret_code, 0)
  assert.equal(quote.data.kline_list[0].close, 7344.73)
})

test('createFutuMcpClient refuses to run without a bearer token', async () => {
  await assert.rejects(
    () => createFutuMcpClient({ token: '' }),
    /run `npm run auth:futu`/,
  )
})

test('FUTU_ETF_TARGETS request forward-adjusted ETF klines', async () => {
  const seen = []
  const client = {
    async callTool(name, args) {
      seen.push({ name, args })
      return {
        ret_code: 0,
        data: { kline_list: [{ date: 20261130, open: 100, high: 101, low: 99, close: 100.5, volume: 5 }] },
      }
    },
  }
  const { FUTU_ETF_TARGETS } = await import('../scripts/sync/futu-mcp.mjs')
  assert.equal(FUTU_ETF_TARGETS.length, 36)
  const result = await fetchFutuKlines({
    client,
    now: NOW,
    symbols: FUTU_ETF_TARGETS.slice(0, 2),
  })
  assert.deepEqual(seen.map((call) => call.args.symbol), ['US.SPY', 'US.RSP'])
  assert.equal(seen[0].args.autype, 1)
  assert.equal(result.envelopes[0].code, 'US.SPY')
  assert.equal(result.failures.length, 0)
})
