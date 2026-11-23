import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDerived,
  normalizeDate,
  parseCloseCsv,
  parseCnbcQuote,
  parseFredCsv,
  parseOhlcCsv,
  parseOkxCandles,
  previousTradingDay,
} from '../scripts/sync/http.mjs'

test('parseFredCsv skips missing (.) values', () => {
  const csv = 'observation_date,DGS2\n2026-11-18,5.10\n2026-11-19,.\n2026-11-20,4.92\n'
  const rows = parseFredCsv(csv)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], { date: '2026-11-18', value: 5.1 })
  assert.deepEqual(rows[1], { date: '2026-11-20', value: 4.92 })
})

test('normalizeDate converts MM/DD/YYYY to ISO', () => {
  assert.equal(normalizeDate('11/20/2026'), '2026-11-20')
  assert.equal(normalizeDate('2026-11-20'), '2026-11-20')
})

test('parseOhlcCsv maps Date/OPEN/HIGH/LOW/CLOSE', () => {
  const csv = 'Date,OPEN,HIGH,LOW,CLOSE\n11/20/2026,20.1,22.0,19.5,21.4\n'
  const rows = parseOhlcCsv(csv)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], { date: '2026-11-20', open: 20.1, high: 22, low: 19.5, close: 21.4 })
})

test('parseCloseCsv maps DATE,VALUE', () => {
  const csv = 'DATE,VIXEQ\n06/19/2014,20.78\n06/20/2014,20.44\n'
  const rows = parseCloseCsv(csv)
  assert.deepEqual(rows, [
    { date: '2014-06-19', value: 20.78 },
    { date: '2014-06-20', value: 20.44 },
  ])
})

test('parseOkxCandles maps OHLCV and reverses to ascending', () => {
  const d1 = Date.parse('2026-11-20T00:00:00Z')
  const d2 = Date.parse('2026-11-21T00:00:00Z')
  const json = {
    data: [
      [d2, '110', '115', '109', '114', '9'],
      [d1, '100', '105', '99', '104', '8'],
    ],
  }
  const rows = parseOkxCandles(json)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].date, '2026-11-20')
  assert.equal(rows[0].close, 104)
  assert.equal(rows[1].date, '2026-11-21')
  assert.equal(rows[1].close, 114)
})

test('buildDerived computes t10y2y and vixeq_vix_ratio', () => {
  const dgs10 = [{ date: '2026-11-20', value: 4.912 }]
  const dgs2 = [{ date: '2026-11-20', value: 4.5 }]
  const vix = [{ date: '2026-11-20', close: 30 }]
  const vixeq = [{ date: '2026-11-20', value: 24 }]
  const out = buildDerived({ dgs10, dgs2, vix, vixeq })
  assert.deepEqual(out.t10y2y, [{ date: '2026-11-20', value: 0.412 }])
  assert.deepEqual(out.vixeq_vix_ratio, [{ date: '2026-11-20', value: 0.8 }])
})

test('parseCnbcQuote extracts previous close yield', () => {
  const json = {
    QuickQuoteResult: {
      QuickQuote: [
        {
          symbol: 'US2Y',
          exchange: 'Tradeweb',
          previous_day_closing: '4.613',
          bond_prev_day_closing_price: '100.0195',
          last_time: '2026-11-23T02:36:52.000-0500',
        },
      ],
    },
  }
  assert.deepEqual(parseCnbcQuote(json), {
    symbol: 'US2Y',
    exchange: 'Tradeweb',
    previousClose: 4.613,
    lastTime: '2026-11-23T02:36:52.000-0500',
  })
  assert.equal(parseCnbcQuote({ QuickQuoteResult: { QuickQuote: [] } }), null)
  assert.equal(parseCnbcQuote({}), null)
})

test('previousTradingDay skips weekends', () => {
  assert.equal(previousTradingDay('2026-11-23'), '2026-11-20') // Mon -> Fri
  assert.equal(previousTradingDay('2026-11-24'), '2026-11-23') // Tue -> Mon
  assert.equal(previousTradingDay('2026-11-22'), '2026-11-20') // Sun -> Fri
  assert.equal(previousTradingDay('2026-11-23T02:36:52.000-0500'), '2026-11-20')
  assert.equal(previousTradingDay('not-a-date'), null)
})
