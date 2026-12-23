import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OBSERVATION_BATCH_SIZE,
  OBSERVATION_IDS,
  buildObservationRows,
} from '../scripts/sync/observations.mjs'
import { seriesByIndicator } from '../src/lib/observations.ts'

const NOW = '2026-12-01T00:00:00.000Z'
const REPORT = '2026-11-18'

test('observation whitelist has 41 unique ids', () => {
  assert.equal(OBSERVATION_IDS.length, 41)
  assert.equal(new Set(OBSERVATION_IDS).size, 41)
  for (const id of ['sp500', 'dgs10', 't10y2y', 'hy_ig', 't10yie', 'vixeq_vix_ratio']) {
    assert.ok(OBSERVATION_IDS.includes(id), `missing ${id}`)
  }
})

test('batch size stays within the 400-row upsert limit', () => {
  assert.equal(OBSERVATION_BATCH_SIZE, 400)
})

test('buildObservationRows crosses report date with latest series point', () => {
  const built = buildObservationRows({
    indicators: [
      { id: 'sp500', unit: 'points' },
      { id: 'dgs10', unit: '%' },
    ],
    latestByIndicator: new Map([
      ['sp500', { date: '2026-11-27', value: 7297.49 }],
      ['dgs10', { date: '2026-11-27', value: 4.94 }],
    ]),
    reportDate: REPORT,
    nowIso: NOW,
    allowedIds: ['sp500', 'dgs10'],
  })
  assert.equal(built.rows.length, 2)
  assert.equal(built.missing.length, 0)
  const spx = built.rows.find((row) => row.indicator_id === 'sp500')
  assert.deepEqual(spx, {
    indicator_id: 'sp500',
    as_of: REPORT,
    reference_period: '2026-11-27',
    actual: 7297.49,
    unit: 'points',
    evidence_grade: 'E2',
    data_quality: 'OK',
    updated_at: NOW,
  })
  assert.equal(Object.prototype.hasOwnProperty.call(spx, 'source_url'), false)
})

test('buildObservationRows reports indicator_missing and series_missing', () => {
  const built = buildObservationRows({
    indicators: [{ id: 'sp500', unit: 'points' }],
    latestByIndicator: new Map(),
    reportDate: REPORT,
    allowedIds: ['sp500', 'dgs10'],
  })
  assert.equal(built.rows.length, 0)
  assert.deepEqual(
    built.missing.map((row) => [row.indicator_id, row.reason]),
    [
      ['sp500', 'series_missing'],
      ['dgs10', 'indicator_missing'],
    ],
  )
})

test('buildObservationRows treats null and non-finite values as invalid', () => {
  const built = buildObservationRows({
    indicators: [
      { id: 'sp500', unit: 'points' },
      { id: 'dgs10', unit: '%' },
    ],
    latestByIndicator: new Map([
      ['sp500', { date: '2026-11-27', value: null }],
      ['dgs10', { date: '2026-11-27', value: 'oops' }],
    ]),
    reportDate: REPORT,
    allowedIds: ['sp500', 'dgs10'],
  })
  assert.equal(built.rows.length, 0)
  assert.deepEqual(
    built.missing.map((row) => row.reason),
    ['series_invalid', 'series_invalid'],
  )
})

test('buildObservationRows dedupes repeated ids in the whitelist', () => {
  const built = buildObservationRows({
    indicators: [{ id: 'sp500', unit: 'points' }],
    latestByIndicator: new Map([['sp500', { date: '2026-11-27', value: 7297.49 }]]),
    reportDate: REPORT,
    allowedIds: ['sp500', 'sp500'],
  })
  assert.equal(built.rows.length, 1)
})

test('buildObservationRows rejects an invalid report date', () => {
  assert.throws(() => buildObservationRows({ reportDate: 'nope' }), /invalid report_date/)
  assert.throws(() => buildObservationRows({ reportDate: null }), /invalid report_date/)
})

test('seriesByIndicator groups non-null points once per series identity', () => {
  const series = [
    { indicator_id: 'sp500', date: '2026-11-26', value: 100 },
    { indicator_id: 'dgs10', date: '2026-11-26', value: 4.2 },
    { indicator_id: 'sp500', date: '2026-11-27', value: null },
    { indicator_id: 'sp500', date: '2026-11-28', value: 101 },
  ]
  const grouped = seriesByIndicator(series)
  assert.deepEqual(
    grouped.get('sp500').map((point) => point.date),
    ['2026-11-26', '2026-11-28'],
  )
  assert.equal(grouped.get('dgs10').length, 1)
  assert.equal(grouped.has('vix'), false)
  assert.equal(seriesByIndicator(series), grouped, 'same array identity reuses the cache')
})
