import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDerived,
  parseBinanceKlines,
  parseCboeCsv,
  parseFredCsv,
} from '../scripts/sync/http.mjs'

test('parseFredCsv skips missing (.) values', () => {
  const csv = 'observation_date,DGS2\n2026-11-18,5.10\n2026-11-19,.\n2026-11-20,4.92\n'
  const rows = parseFredCsv(csv)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], { date: '2026-11-18', value: 5.1 })
  assert.deepEqual(rows[1], { date: '2026-11-20', value: 4.92 })
})

test('parseCboeCsv maps Date/OPEN/HIGH/LOW/CLOSE', () => {
  const csv = 'Date,OPEN,HIGH,LOW,CLOSE\n11/20/2026,20.1,22.0,19.5,21.4\n'
  const rows = parseCboeCsv(csv)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], { date: '11/20/2026', open: 20.1, high: 22, low: 19.5, close: 21.4 })
})

test('parseBinanceKlines maps OHLCV and ms timestamp', () => {
  const ts = Date.parse('2026-11-20T00:00:00Z')
  const klines = [[ts, '100', '105', '99', '104', '1234.5']]
  const rows = parseBinanceKlines(klines)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].date, '2026-11-20')
  assert.equal(rows[0].close, 104)
  assert.equal(rows[0].volume, 1234.5)
})

test('buildDerived computes t10y2y and vixeq_vix_ratio', () => {
  const dgs10 = [{ date: '2026-11-20', value: 4.912 }]
  const dgs2 = [{ date: '2026-11-20', value: 4.5 }]
  const vix = [{ date: '2026-11-20', close: 30 }]
  const vixeq = [{ date: '2026-11-20', close: 24 }]
  const out = buildDerived({ dgs10, dgs2, vix, vixeq })
  assert.deepEqual(out.t10y2y, [{ date: '2026-11-20', value: 0.412 }])
  assert.deepEqual(out.vixeq_vix_ratio, [{ date: '2026-11-20', value: 0.8 }])
})
