import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CQRI_ENGINE_VERSION,
  CQRI_ETF_TICKERS,
  CQRI_SERIES_IDS,
  computeCqri,
  toCqriSnapshotPayload,
} from '../src/lib/cqri.ts'
import {
  CQRI_LOOKBACK_YEARS,
  buildCqriIndicatorRows,
  buildCqriScoreRow,
  buildCqriSnapshotRow,
  computeCqriScores,
  cqriInputSeriesIds,
  lookbackIso,
} from '../scripts/cqri/compute.mjs'
import { STAGE_ORDER } from '../scripts/orchestrator.mjs'

const silentLogger = { log() {}, info() {}, warn() {}, error() {} }

function businessDays(count, end = '2026-12-11') {
  const out = []
  const d = new Date(`${end}T00:00:00Z`)
  while (out.length < count) {
    const day = d.getUTCDay()
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return out.reverse()
}

function makeInputs(count = 300) {
  const dates = businessDays(count)
  const series = {}
  for (const id of cqriInputSeriesIds()) {
    series[id] = dates.map((date, i) => ({ date, value: 1 + i * 0.01 }))
  }
  const etf = {}
  for (const ticker of CQRI_ETF_TICKERS) {
    etf[ticker] = dates.map((date, i) => ({ date, close: 100 + i * 0.1, volume: 1_000_000 }))
  }
  return { series, etf }
}

function makeFakeClient({ series, etf }) {
  const writes = []
  const client = {
    from(table) {
      const filters = { eq: {}, gte: {} }
      const builder = {
        select() {
          return builder
        },
        eq(column, value) {
          filters.eq[column] = value
          return builder
        },
        gte(column, value) {
          filters.gte[column] = value
          return builder
        },
        order() {
          return builder
        },
        range(from, to) {
          let rows
          if (table === 'series_1y') {
            rows = (series[filters.eq.indicator_id] ?? [])
              .filter((row) => !filters.gte.date || row.date >= filters.gte.date)
              .map((row) => ({ date: row.date, value: row.value }))
          } else if (table === 'etf_prices') {
            rows = (etf[filters.eq.ticker] ?? [])
              .filter((row) => !filters.gte.trade_date || row.date >= filters.gte.trade_date)
              .map((row) => ({
                trade_date: row.date,
                close: row.close,
                adj_close: null,
                volume: row.volume ?? null,
              }))
          } else {
            rows = []
          }
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
        },
        upsert(rows, options) {
          writes.push({ table, rows, options })
          return Promise.resolve({ error: null })
        },
      }
      return builder
    },
  }
  return { client, writes }
}

test('lookbackIso steps back whole years from now', () => {
  assert.equal(CQRI_LOOKBACK_YEARS, 10)
  assert.equal(lookbackIso(new Date('2026-12-11T00:00:00Z')), '2016-12-11')
})

test('CQRI input series = CQRI_SERIES_IDS + usd_jpy', () => {
  const ids = cqriInputSeriesIds()
  assert.equal(ids.length, CQRI_SERIES_IDS.length + 1)
  assert.equal(ids.at(-1), 'usd_jpy')
})

test('cqri stage runs last in the fixed orchestrator order', () => {
  assert.deepEqual([...STAGE_ORDER], ['rates', 'etf', 'futu', 'options', 'observations', 'cqri'])
})

test('toCqriSnapshotPayload drops riskHistory and keeps everything else', () => {
  const { series, etf } = makeInputs()
  const result = computeCqri(series, etf)
  const payload = toCqriSnapshotPayload(result)

  assert.equal(payload.asOf, result.asOf)
  assert.equal(payload.cqri, result.cqri)
  assert.equal(payload.indicators.length, result.indicators.length)
  for (const indicator of payload.indicators) {
    assert.equal(Object.prototype.hasOwnProperty.call(indicator, 'riskHistory'), false)
  }
  const first = payload.indicators[0]
  assert.equal(first.id, result.indicators[0].id)
  assert.deepEqual(first.history, result.indicators[0].history)
  assert.ok(JSON.stringify(payload).length < JSON.stringify(result).length)
})

test('buildCqriSnapshotRow / ScoreRow / IndicatorRows map a real result', () => {
  const { series, etf } = makeInputs()
  const result = computeCqri(series, etf)
  const computedAt = '2026-12-11T01:02:03.000Z'

  const snapshot = buildCqriSnapshotRow(result, { computedAt })
  assert.equal(snapshot.as_of, result.asOf)
  assert.equal(snapshot.engine_version, CQRI_ENGINE_VERSION)
  assert.equal(snapshot.computed_at, computedAt)
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot.payload.indicators[0], 'riskHistory'), false)

  const score = buildCqriScoreRow(result, { computedAt })
  assert.equal(score.trade_date, result.asOf)
  assert.equal(score.cqri, result.cqri)
  assert.equal(score.raw_base, result.rawBase)
  assert.equal(score.calibrated_base, result.calibratedBase)
  assert.equal(score.base_percentile, result.basePercentile)
  assert.equal(score.insufficient, result.insufficient)
  assert.equal(score.penalty_micro, result.penalties.micro)
  assert.equal(score.penalty_macro_credit, result.penalties.macroCredit)
  assert.equal(score.penalty_total, result.penalties.total)
  assert.equal(score.band, result.band.label)
  assert.equal(score.engine_version, CQRI_ENGINE_VERSION)

  const rows = buildCqriIndicatorRows(result)
  assert.equal(rows.length, result.indicators.length)
  assert.equal(rows.length, 10)
  const first = rows.find((row) => row.indicator_id === result.indicators[0].id)
  assert.equal(first.trade_date, result.asOf)
  assert.equal(first.dimension, result.indicators[0].dimension)
  assert.equal(first.score, result.indicators[0].score)
  assert.equal(first.lamp, result.indicators[0].lamp)
})

test('builders refuse a result without an as_of date', () => {
  const empty = computeCqri({}, {})
  assert.equal(empty.asOf, null)
  assert.throws(() => buildCqriSnapshotRow(empty), /as_of/)
  assert.throws(() => buildCqriScoreRow(empty), /as_of/)
  assert.throws(() => buildCqriIndicatorRows(empty), /as_of/)
})

test('computeCqriScores writes snapshot + score + 10 indicator rows (idempotent upsert)', async () => {
  const inputs = makeInputs()
  const { client, writes } = makeFakeClient(inputs)
  const summary = await computeCqriScores({
    supabase: client,
    logger: silentLogger,
    now: new Date('2026-12-11T00:00:00Z'),
    computedAt: '2026-12-11T01:02:03.000Z',
  })

  assert.equal(summary.status, 'ok')
  assert.equal(summary.rows, 12)
  assert.ok(summary.latestDate)
  assert.equal(summary.engineVersion, CQRI_ENGINE_VERSION)

  const tables = writes.map((write) => write.table)
  assert.deepEqual(tables, ['cqri_snapshots', 'cqri_scores', 'cqri_indicator_daily'])
  assert.equal(writes[0].rows.as_of, summary.latestDate)
  assert.equal(writes[0].options.onConflict, 'as_of')
  assert.equal(writes[1].options.onConflict, 'trade_date')
  assert.equal(writes[2].options.onConflict, 'trade_date,indicator_id')
  assert.equal(writes[2].rows.length, 10)
})

test('computeCqriScores dry-run reads inputs but never writes', async () => {
  const inputs = makeInputs()
  const { client, writes } = makeFakeClient(inputs)
  const summary = await computeCqriScores({
    dryRun: true,
    supabase: client,
    logger: silentLogger,
    now: new Date('2026-12-11T00:00:00Z'),
  })
  assert.equal(summary.status, 'ok')
  assert.equal(writes.length, 0)
})