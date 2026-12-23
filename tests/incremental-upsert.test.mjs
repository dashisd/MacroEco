import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dedupeByNaturalKey, incrementalUpsert, naturalKey } from '../scripts/lib/incremental-upsert.mjs'

class FakeQuery {
  constructor(db, table) {
    this.db = db
    this.table = table
    this.filters = []
    this.orders = []
    this.rangeArgs = null
  }
  select(columns) {
    this.columns = columns
    return this
  }
  in(column, values) {
    this.filters.push((row) => values.includes(row[column]))
    return this
  }
  gte(column, value) {
    this.filters.push((row) => row[column] >= value)
    return this
  }
  lte(column, value) {
    this.filters.push((row) => row[column] <= value)
    return this
  }
  is(column, value) {
    this.filters.push((row) => (value === null ? row[column] == null : row[column] === value))
    return this
  }
  order(column) {
    this.orders.push(column)
    return this
  }
  async range(from, to) {
    const rows = (this.db.tables[this.table] ?? []).filter((row) => this.filters.every((fn) => fn(row)))
    rows.sort((a, b) => String(a[this.orders[0]]).localeCompare(String(b[this.orders[0]])))
    const page = rows.slice(from, to + 1)
    this.db.keyLookupPages.push(page.length)
    return { data: page.map((row) => Object.fromEntries(this.columns.split(',').map((c) => [c, row[c]]))), error: null }
  }
  async upsert(rows, options) {
    this.db.upserts.push({ table: this.table, rows: structuredClone(rows), options })
    return { error: null }
  }
}

function fakeDb(tables = {}) {
  return {
    tables,
    upserts: [],
    keyLookupPages: [],
    from(table) {
      return new FakeQuery(this, table)
    },
  }
}

test('natural key dedupes later duplicate rows', () => {
  const rows = [
    { indicator_id: 'dgs10', date: '2026-11-28', value: 4.1 },
    { indicator_id: 'dgs10', date: '2026-11-28', value: 4.2 },
    { indicator_id: 'dgs10', date: '2026-11-30', value: 4.3 },
  ]
  const unique = dedupeByNaturalKey(rows, ['indicator_id', 'date'])
  assert.equal(unique.length, 2)
  assert.equal(unique[0].row.value, 4.2)
  assert.equal(naturalKey(rows[0], ['indicator_id', 'date']), unique[0].key)
})

test('incrementalUpsert writes only missing natural keys', async () => {
  const db = fakeDb({
    series_1y: [
      { indicator_id: 'dgs10', date: '2026-11-28', value: 4.1 },
      { indicator_id: 'dgs10', date: '2026-11-29', value: 4.2 },
    ],
  })
  const result = await incrementalUpsert(db, {
    table: 'series_1y',
    onConflict: 'indicator_id,date',
    rows: [
      { indicator_id: 'dgs10', date: '2026-11-28', value: 4.1 },
      { indicator_id: 'dgs10', date: '2026-11-30', value: 4.3 },
      { indicator_id: 'dgs2', date: '2026-11-30', value: 3.7 },
    ],
    logger: { log() {} },
  })
  assert.equal(result.sourceRows, 3)
  assert.equal(result.alreadyPresent, 1)
  assert.equal(result.missingRows, 2)
  assert.equal(result.writtenRows, 2)
  assert.deepEqual(db.upserts[0].rows.map((row) => row.date), ['2026-11-30', '2026-11-30'])
  assert.deepEqual(result.gaps, [
    { key: 'dgs10', count: 1, from: '2026-11-30', to: '2026-11-30' },
    { key: 'dgs2', count: 1, from: '2026-11-30', to: '2026-11-30' },
  ])
})

test('incrementalUpsert paginates existing key lookups', async () => {
  const existing = Array.from({ length: 1205 }, (_, i) => ({
    indicator_id: 'sp500',
    date: `2025-${String(1 + Math.floor(i / 1000)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
  }))
  const db = fakeDb({ series_1y: existing })
  const result = await incrementalUpsert(db, {
    table: 'series_1y',
    onConflict: 'indicator_id,date',
    rows: existing,
    pageSize: 1000,
    logger: { log() {} },
  })
  assert.equal(result.missingRows, 0)
  assert.equal(db.upserts.length, 0)
  assert.deepEqual(db.keyLookupPages, [1000, 205])
})

test('incrementalUpsert preserves ignoreDuplicates and skips empty input', async () => {
  const db = fakeDb({ series_ohlc: [] })
  const result = await incrementalUpsert(db, {
    table: 'series_ohlc',
    onConflict: 'indicator_id,date',
    rows: [{ indicator_id: 'btc', date: '2026-11-30', close: 90000 }],
    ignoreDuplicates: true,
    logger: { log() {} },
  })
  assert.equal(result.writtenRows, 1)
  assert.equal(db.upserts[0].options.ignoreDuplicates, true)

  const empty = await incrementalUpsert(db, {
    table: 'series_ohlc',
    onConflict: 'indicator_id,date',
    rows: [],
    logger: { log() {} },
  })
  assert.equal(empty.writtenRows, 0)
  assert.equal(db.upserts.length, 1)
})

test('incrementalUpsert matches NULL values in the last key column', async () => {
  const db = fakeDb({
    observations: [
      { indicator_id: 'dgs10', as_of: '2026-11-18', reference_period: null, actual: 4.1 },
      { indicator_id: 'dgs10', as_of: '2026-11-18', reference_period: '2026-11-30', actual: 4.2 },
    ],
  })
  const result = await incrementalUpsert(db, {
    table: 'observations',
    onConflict: 'indicator_id,as_of,reference_period',
    rows: [
      { indicator_id: 'dgs10', as_of: '2026-11-18', reference_period: null, actual: 4.1 },
      { indicator_id: 'dgs10', as_of: '2026-11-18', reference_period: '2026-11-30', actual: 4.2 },
      { indicator_id: 'dgs10', as_of: '2026-11-18', reference_period: '2026-12-01', actual: 4.3 },
    ],
    logger: { log() {} },
  })
  assert.equal(result.alreadyPresent, 2)
  assert.equal(result.missingRows, 1)
  assert.equal(db.upserts.length, 1)
  assert.deepEqual(db.upserts[0].rows.map((row) => row.reference_period), ['2026-12-01'])
})
