import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendCloseOnlyBar, parseNasdaqStamp, upsertBatches } from '../scripts/ingest-etf.mjs'

const base = [
  {
    trade_date: '2026-12-01',
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    adj_close: 100.5,
    volume: 1000,
    source: 'nasdaq',
    quality_flag: 'single_source',
  },
]

test('parseNasdaqStamp parses Nasdaq info date without timezone drift', () => {
  assert.equal(parseNasdaqStamp('Dec 2, 2026'), '2026-12-02')
  assert.equal(parseNasdaqStamp('Dec. 2, 2026'), '2026-12-02')
  assert.equal(parseNasdaqStamp('  Nov 30, 2026 '), '2026-11-30')
  assert.equal(parseNasdaqStamp('n/a'), null)
  assert.equal(parseNasdaqStamp(null), null)
})

test('appendCloseOnlyBar appends the quote date when market is Closed', () => {
  const bars = appendCloseOnlyBar(
    base,
    { marketStatus: 'Closed', lastSalePrice: 101.25, quoteDate: '2026-12-02' },
    '2026-12-03',
  )
  assert.equal(bars.length, 2)
  assert.deepEqual(bars[1], {
    trade_date: '2026-12-02',
    open: null,
    high: null,
    low: null,
    close: 101.25,
    adj_close: null,
    volume: null,
    source: 'nasdaq_quote',
    quality_flag: 'close_only',
  })
})

test('appendCloseOnlyBar skips when market is not closed', () => {
  const bars = appendCloseOnlyBar(
    base,
    { marketStatus: 'Open', lastSalePrice: 101.25, quoteDate: '2026-12-03' },
    '2026-12-03',
  )
  assert.equal(bars, base)
})

test('appendCloseOnlyBar skips stale, duplicate and invalid quotes', () => {
  const cases = [
    { marketStatus: 'Closed', lastSalePrice: 101.25, quoteDate: '2026-12-01' },
    { marketStatus: 'Closed', lastSalePrice: 101.25, quoteDate: '2026-11-30' },
    { marketStatus: 'Closed', lastSalePrice: 0, quoteDate: '2026-12-02' },
    { marketStatus: 'Closed', lastSalePrice: null, quoteDate: '2026-12-02' },
    { marketStatus: 'Closed', lastSalePrice: 101.25, quoteDate: null },
    { marketStatus: 'Closed', lastSalePrice: 101.25, quoteDate: '2026-12-04' },
  ]
  for (const quote of cases) {
    assert.equal(appendCloseOnlyBar(base, quote, '2026-12-03'), base, JSON.stringify(quote))
  }
})

function fakeDbWithQualityCheck() {
  const state = { rows: [], upserts: [], rejectCloseOnly: true }
  const query = {
    filters: [],
    columns: '',
    select(columns) {
      this.columns = columns
      return this
    },
    in(column, values) {
      this.filters.push((row) => values.includes(row[column]))
      return this
    },
    gte() {
      return this
    },
    lte() {
      return this
    },
    is() {
      return this
    },
    order() {
      return this
    },
    async range(from, to) {
      const rows = state.rows.filter((row) => this.filters.every((fn) => fn(row)))
      return { data: rows.slice(from, to + 1), error: null }
    },
    async upsert(rows) {
      if (state.rejectCloseOnly && rows.some((row) => row.quality_flag === 'close_only')) {
        return { error: { message: 'new row violates check constraint "etf_prices_quality_flag_check"' } }
      }
      state.upserts.push(...rows)
      state.rows.push(...rows)
      return { error: null }
    },
  }
  return {
    state,
    from() {
      return query
    },
    logger: { log() {}, warn() {} },
  }
}

test('upsertBatches retries close_only rows as single_source when migration 007 is pending', async () => {
  const db = fakeDbWithQualityCheck()
  const rows = [
    {
      ticker: 'SPY',
      trade_date: '2026-12-02',
      close: 101.25,
      quality_flag: 'close_only',
    },
  ]
  const stats = await upsertBatches(db, 'etf_prices', rows, 'ticker,trade_date', db.logger)
  assert.equal(stats.writtenRows, 1)
  assert.equal(db.state.upserts.length, 1)
  assert.equal(db.state.upserts[0].quality_flag, 'single_source')
})
