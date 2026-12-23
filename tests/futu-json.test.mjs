import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FUTU_MARKET_MAP,
  buildFutuRows,
  canonicalFutuCode,
  normalizeFutuDate,
  parseFutuPayload,
} from '../scripts/sync/futu-json.mjs'

const NOW = '2026-12-01T00:00:00.000Z'

test('canonicalFutuCode collapses double-dot index codes', () => {
  assert.equal(canonicalFutuCode('us..spx'), 'US.SPX')
  assert.equal(canonicalFutuCode('US.SPY'), 'US.SPY')
  assert.equal(canonicalFutuCode('  hk.800000 '), 'HK.800000')
})

test('normalizeFutuDate accepts ISO, slash and epoch variants', () => {
  assert.equal(normalizeFutuDate('2026-11-30'), '2026-11-30')
  assert.equal(normalizeFutuDate('11/30/2026'), '2026-11-30')
  assert.equal(normalizeFutuDate('2026-11-30 15:00:00'), '2026-11-30')
  assert.equal(normalizeFutuDate('bogus'), null)
})

test('buildFutuRows maps indices, ETFs and normalizes SPY', () => {
  const payload = [
    { code: 'US..SPX', date: '2026-11-30', open: 7300, high: 7350, low: 7290, close: 7344.73 },
    { code: 'US..VIX', date: '2026-11-30', close: 21.96 },
    { symbol: 'US.SPY', date: '2026-12-01', close: 732.92, volume: 1000 },
    { code: 'SPY', date: '2026-11-28', close: 730.0 },
  ]
  const built = buildFutuRows(payload, { nowIso: NOW })

  const spx = built.series1y.find((row) => row.indicator_id === 'sp500')
  assert.ok(spx, 'sp500 row missing')
  assert.equal(spx.value, 7344.73)
  assert.equal(spx.date, '2026-11-30')
  assert.ok(built.seriesOhlc.find((row) => row.indicator_id === 'sp500' && row.close === 7344.73))

  assert.ok(built.series1y.find((row) => row.indicator_id === 'vix'))

  const spyDates = built.etfRows.filter((row) => row.ticker === 'SPY').map((row) => row.trade_date)
  assert.deepEqual(spyDates, ['2026-11-28', '2026-12-01'])
  for (const row of built.etfRows) {
    assert.equal(row.source, 'futu')
    assert.equal(row.adj_close, row.close)
    assert.equal(row.updated_at, NOW)
  }
  assert.equal(built.rejected.length, 0)
  assert.equal(built.latestDate, '2026-12-01')
})

test('buildFutuRows dedupes repeated code/date rows', () => {
  const payload = [
    { code: 'US.SPY', date: '2026-12-01', close: 700 },
    { code: 'US.SPY', date: '2026-12-01', close: 732.92 },
  ]
  const built = buildFutuRows(payload, { nowIso: NOW })
  assert.equal(built.etfRows.length, 1)
  assert.equal(built.etfRows[0].close, 732.92)
})

test('buildFutuRows rejects invalid and unknown rows without throwing', () => {
  const payload = [
    { code: 'US.GCMAIN', reason: 'permission_denied' },
    { code: 'US..DGS10', date: '2026-11-30', close: 4.5 },
    { code: 'US..DJI', date: 'not-a-date', close: 40000 },
    { code: 'US..IXIC', date: '2026-11-30' },
  ]
  const built = buildFutuRows(payload, { nowIso: NOW })
  assert.equal(built.etfRows.length, 0)
  assert.equal(built.series1y.length, 0)
  assert.deepEqual(
    built.rejected.map((row) => row.reason),
    ['permission_denied', 'unknown_code', 'invalid_date', 'invalid_close'],
  )
  assert.equal(built.latestDate, null)
})

test('FUTU cannot write rates series', () => {
  for (const code of ['US.DGS10', 'US.DGS30', 'US..DGS2', 'US.TNX']) {
    assert.equal(FUTU_MARKET_MAP[canonicalFutuCode(code)], undefined)
  }
  assert.equal(FUTU_MARKET_MAP['US.SPX'], 'sp500')
})

test('parseFutuPayload accepts keyed objects and bare arrays', () => {
  assert.equal(parseFutuPayload([{ code: 'US.SPY', date: '2026-12-01', close: 1 }]).length, 1)
  assert.equal(
    parseFutuPayload({ data: [{ code: 'US.SPY', date: '2026-12-01', close: 1 }] }).length,
    1,
  )
  const keyed = parseFutuPayload({ 'US.SPX': { date: '2026-11-30', close: 7344.73 } })
  assert.equal(keyed.length, 1)
  assert.equal(keyed[0].code, 'US.SPX')
  assert.equal(parseFutuPayload('not json').length, 0)
})

test('keyed snapshot with data_date/last_price shape is accepted', () => {
  const built = buildFutuRows(
    { code: 'US..SPX', data_date: '2026-11-30', last_price: 7344.73 },
    { nowIso: NOW },
  )
  assert.equal(built.series1y.length, 1)
  assert.equal(built.series1y[0].value, 7344.73)
})


test('normalizeFutuDate accepts FUTU YYYYMMDD integers and strings', () => {
  assert.equal(normalizeFutuDate(20261130), '2026-11-30')
  assert.equal(normalizeFutuDate('20261130'), '2026-11-30')
  assert.equal(normalizeFutuDate(20260101), '2026-01-01')
  assert.equal(normalizeFutuDate(20261301), null)
  assert.equal(normalizeFutuDate('20261301'), null)
})

test('parseFutuPayload expands FUTU MCP kline_list envelopes', () => {
  const envelope = {
    code: 'US..SPX',
    ret_code: 0,
    data: {
      kline_list: [
        { date: 20261128, open: 7300, high: 7360, low: 7280, close: 7340, volume: 100 },
        { date: 20261130, open: 7328.27, high: 7372.7, low: 7304.94, close: 7344.73, volume: 120 },
      ],
    },
  }
  // Without a security code the bars are unusable, so they are ignored.
  assert.equal(parseFutuPayload([{ ret_code: 0, data: envelope.data }]).length, 0)

  const parsed = parseFutuPayload([envelope])
  assert.equal(parsed.length, 2)
  assert.deepEqual(
    parsed.map((quote) => quote.date),
    ['2026-11-28', '2026-11-30'],
  )

  const built = buildFutuRows([envelope], { nowIso: NOW })
  assert.equal(built.series1y.length, 2)
  assert.equal(built.series1y[1].value, 7344.73)
  assert.equal(built.seriesOhlc[1].date, '2026-11-30')
  assert.equal(built.seriesOhlc[1].high, 7372.7)
  assert.equal(built.seriesOhlc[1].volume, 120)
  assert.equal(built.rejected.length, 0)
})

test('parseFutuPayload reads a top-level kline_list with its own code', () => {
  const parsed = parseFutuPayload({
    code: 'US..VIX',
    data: { kline_list: [{ date: 20261130, close: 21.96 }] },
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].code, 'US..VIX')
  assert.equal(parsed[0].date, '2026-11-30')
})

test('market OHLC carries volume above int4 and omits it when absent', () => {
  const payload = [
    { code: 'US..SPX', date: '2026-11-30', open: 7328.27, high: 7372.7, low: 7304.94, close: 7344.73, volume: 4610455222 },
    { code: 'US..VIX', date: '2026-11-30', close: 21.21 },
  ]
  const built = buildFutuRows(payload, { nowIso: NOW })
  const spx = built.seriesOhlc.find((row) => row.indicator_id === 'sp500')
  assert.equal(spx.volume, 4610455222)
  const vix = built.seriesOhlc.find((row) => row.indicator_id === 'vix')
  assert.equal(Object.prototype.hasOwnProperty.call(vix, 'volume'), false)
})