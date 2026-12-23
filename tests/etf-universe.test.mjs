import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ETF_UNIVERSE,
  ETF_TICKERS,
  isKnownEtf,
  normalizeTicker,
  universeRows,
} from '../scripts/lib/etf-universe.mjs'

test('ETF universe holds the 36 dashboard tickers', () => {
  assert.equal(ETF_UNIVERSE.length, 36)
  assert.equal(ETF_TICKERS.length, 36)
  assert.equal(new Set(ETF_TICKERS).size, 36)
  for (const ticker of [
    'SPY',
    'RSP',
    'QQQ',
    'IWM',
    'HYG',
    'LQD',
    'TLT',
    'SGOV',
    'MAGS',
    // CQRI V1 additions.
    'XLRE',
    'VLUE',
    'DBMF',
    'KMLM',
    'DBC',
  ]) {
    assert.ok(ETF_TICKERS.includes(ticker), `missing ${ticker}`)
  }
})

test('normalizeTicker trims and upper-cases', () => {
  assert.equal(normalizeTicker(' spy '), 'SPY')
  assert.equal(normalizeTicker(null), '')
})

test('isKnownEtf only accepts universe tickers', () => {
  assert.equal(isKnownEtf('SPY'), true)
  assert.equal(isKnownEtf(' spy '), true)
  assert.equal(isKnownEtf('US.SPY'), false)
  assert.equal(isKnownEtf('NOPE'), false)
})

test('universeRows returns detached copies in upsert shape', () => {
  const rows = universeRows()
  assert.equal(rows.length, 36)
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'group_id',
    'issuer',
    'name',
    'sort_order',
    'ticker',
  ])
  rows[0].name = 'mutated'
  assert.notEqual(ETF_UNIVERSE[0].name, 'mutated')
})
