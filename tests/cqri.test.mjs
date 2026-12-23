import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildBreadthSeries,
  buildCtaCrowding,
  buildMomentumCrash,
  buildRelativeMomentum,
  buildQuarterMarkers,

  calibrateScore,
  changeOver,
  computeCqri,
  curveLamp,
  curveRiskSeries,
  formatDeltaValue,
  percentileRank,
  riskBand,
  SECTOR_TICKERS,
} from '../src/lib/cqri.ts'
import { buildFedNetLiquidity } from '../scripts/sync/http.mjs'

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function businessDays(count, end = '2026-12-11') {
  const out = []
  const d = new Date(end + 'T00:00:00Z')
  while (out.length < count) {
    const day = d.getUTCDay()
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return out.reverse()
}

function seriesFrom(dates, fn) {
  return dates.map((date, i) => ({ date, value: fn(i, date) }))
}

/* ------------------------------------------------------------------ */
/* Percentile & calibration                                            */
/* ------------------------------------------------------------------ */

test('percentileRank uses mid-rank for ties', () => {
  assert.equal(percentileRank([1, 2, 3, 4], 3), 62.5)
  assert.equal(percentileRank([1, 2, 3, 4], 0), 0)
  assert.equal(percentileRank([1, 2, 3, 4], 5), 100)
  assert.equal(percentileRank([], 5), 0)
})

test('calibrateScore is monotone and preserves 0/35/60/80/100 anchors', () => {
  assert.equal(calibrateScore(0), 0)
  assert.equal(calibrateScore(60), 36)
  assert.equal(calibrateScore(85), 61)
  assert.equal(calibrateScore(97), 81)
  assert.equal(calibrateScore(100), 100)
  let previous = -Infinity
  for (let p = 0; p <= 100; p += 1) {
    const score = calibrateScore(p)
    assert.ok(score >= previous, `non-monotone at ${p}`)
    previous = score
  }
})

test('riskBand honors the 35/60/80 boundaries', () => {
  assert.equal(riskBand(0).level, 'green')
  assert.equal(riskBand(35).level, 'green')
  assert.equal(riskBand(36).level, 'yellow')
  assert.equal(riskBand(60).level, 'yellow')
  assert.equal(riskBand(61).level, 'orange')
  assert.equal(riskBand(80).level, 'orange')
  assert.equal(riskBand(81).level, 'red')
  assert.equal(riskBand(100).level, 'red')
  assert.equal(riskBand(null).label, '数据不足')
})

/* ------------------------------------------------------------------ */
/* T10Y2Y state machine (pp thresholds ≈ bps/100)                      */
/* ------------------------------------------------------------------ */

test('curveRiskSeries flags deep inversion and rapid steepening', () => {
  const points = [
    { date: '2026-01-01', value: -0.5 },
    { date: '2026-01-02', value: 0.3 },
  ]
  const risk = curveRiskSeries(points)
  assert.equal(risk[0].value, 100)
  assert.equal(risk[1].value, 92)
})

test('curveLamp: inversion is yellow, >40bps 20D slope is red', () => {
  const inverted = seriesFrom(businessDays(30), (i) => -0.3 - i * 0.001)
  assert.equal(curveLamp(inverted), 'yellow')

  // +0.4pp (40bps) over 20 observations with no inversion => red.
  const steepening = seriesFrom(businessDays(30), (i) => Math.max(0, (i - 9) * 0.025))
  assert.equal(curveLamp(steepening), 'red')

  // Inversion then back above +0.20pp within a year => red.
  const recovery = seriesFrom(businessDays(300), (i) => (i < 280 ? -0.4 : 0.3))
  assert.equal(curveLamp(recovery), 'red')
})

test('changeOver returns pp difference', () => {
  const rows = [
    { date: '2026-01-01', value: 0.1 },
    { date: '2026-01-02', value: 0.5 },
  ]
  assert.ok(Math.abs(changeOver(rows, 1) - 0.4) < 1e-9)
})

/* ------------------------------------------------------------------ */
/* Fed net liquidity                                                   */
/* ------------------------------------------------------------------ */

test('buildFedNetLiquidity converts FRED units and carries TGA/RRP forward', () => {
  const walcl = [
    { date: '2026-01-01', value: 7_000_000 },
    { date: '2026-01-08', value: 7_100_000 },
  ]
  const tga = [{ date: '2025-12-31', value: 800_000 }]
  const rrp = [{ date: '2025-12-31', value: 400 }]
  const out = buildFedNetLiquidity(walcl, tga, rrp)
  assert.equal(out.length, 2)
  assert.equal(out[0].value, 5800) // 7000 - 800 - 400
  assert.equal(out[1].value, 5900) // 7100 - 800 - 400
})

/* ------------------------------------------------------------------ */
/* Breadth proxy                                                       */
/* ------------------------------------------------------------------ */

function sectorEtf(dates, direction) {
  const etf = {}
  for (const ticker of SECTOR_TICKERS) {
    etf[ticker] = dates.map((date, i) => ({
      date,
      close: direction > 0 ? 100 + i * 0.5 : 300 - i * 0.5,
      volume: 1_000_000,
    }))
  }
  return etf
}

test('buildBreadthSeries = share of sectors above their 200MA', () => {
  const dates = businessDays(260)
  const up = buildBreadthSeries(sectorEtf(dates, 1))
  assert.equal(up.at(-1).value, 100)
  const down = buildBreadthSeries(sectorEtf(dates, -1))
  assert.equal(down.at(-1).value, 0)
})

test('buildRelativeMomentum reports RSP/SPY 20D return', () => {
  const dates = businessDays(60)
  const etf = {
    SPY: dates.map((date) => ({ date, close: 100, volume: 1 })),
    RSP: dates.map((date, i) => ({ date, close: 100 + i, volume: 1 })),
  }
  const mom = buildRelativeMomentum(etf)
  assert.ok(mom.length > 0)
  assert.ok(mom.at(-1).value > 0)
})

/* ------------------------------------------------------------------ */
/* Momentum crash & CTA                                               */
/* ------------------------------------------------------------------ */

test('buildMomentumCrash detects reversal + 2x volume event', () => {
  const dates = businessDays(60)
  const last = dates.length - 1
  const etf = {
    MTUM: dates.map((date, i) => ({ date, close: i === last ? 98 : 100, volume: i === last ? 3_000_000 : 1_000_000 })),
    VLUE: dates.map((date, i) => ({ date, close: i === last ? 103 : 100, volume: 1_000_000 })),
    IWM: dates.map((date) => ({ date, close: 100, volume: 1_000_000 })),
  }
  const result = buildMomentumCrash(etf)
  assert.equal(result.lastEventDate, dates[last])
  assert.equal(result.eventInLast, 0)
})

test('buildCtaCrowding measures cross-asset alignment and DBMF drawdown', () => {
  const dates = businessDays(160)
  const up = (date, i) => ({ date, close: 100 + i, volume: 1 })
  const etf = {
    SPY: dates.map(up),
    TLT: dates.map(up),
    DBC: dates.map(up),
    DBMF: dates.map((date, i) => ({ date, close: i >= 155 ? 100 - (i - 154) * 3 : 100, volume: 1 })),
    KMLM: dates.map((date) => ({ date, close: 100, volume: 1 })),
  }
  const usdJpy = seriesFrom(dates, (i) => 140 + i)
  const result = buildCtaCrowding(etf, usdJpy)
  assert.ok(result.alignment.length > 0)
  assert.equal(result.alignment.at(-1).value, 100)
  assert.ok(result.dbmfDrawdown5d != null && result.dbmfDrawdown5d < -4.5)
})

/* ------------------------------------------------------------------ */
/* Missing-data rules                                                 */
/* ------------------------------------------------------------------ */

test('computeCqri suppresses the score when completeness < 80%', () => {
  const dates = businessDays(400)
  const series = {
    t10y2y: seriesFrom(dates, (i) => 0.1 + i * 0.001),
    hy_oas: seriesFrom(dates, (i) => 3.0 + i * 0.002),
  }
  const result = computeCqri(series, {})
  assert.ok(result.completeness < 0.8)
  assert.equal(result.insufficient, true)
  assert.equal(result.cqri, null)
})

test('computeCqri halves weight for 1-3 year history', () => {
  const dates = businessDays(500) // ~2 trading years
  const series = { t10y2y: seriesFrom(dates, (i) => 0.1 + i * 0.001) }
  const result = computeCqri(series, {})
  const t = result.indicators.find((item) => item.id === 't10y2y')
  assert.ok(t)
  assert.ok(Math.abs(t.appliedWeight - t.weight * 0.5) < 1e-9)
})

/* ------------------------------------------------------------------ */
/* End-to-end: history retention, penalties, 100 cap                   */
/* ------------------------------------------------------------------ */

function fullDataset() {
  const dates = businessDays(1300)
  const n = dates.length
  const last = n - 1
  const series = {
    t10y2y: seriesFrom(dates, (i) => (i < n - 200 ? -0.4 : -0.4 + ((i - (n - 200)) / 200) * 0.8)),
    fed_net_liq: seriesFrom(dates, (i) => (i >= last - 8 ? 6000 - (i - (last - 8)) * 200 : 6200)),
    hy_oas: seriesFrom(dates, (i) => (i >= last - 10 ? 5.4 + (i - (last - 10)) * 0.12 : 3.8)),
    sofr_iorb: seriesFrom(dates, () => 0.6),
    vix_vix3m_ratio: seriesFrom(dates, (i) => (i === last ? 1.25 : 0.95)),
    vvix: seriesFrom(dates, () => 140),
    skew: seriesFrom(dates, () => 160),
    usd_jpy: seriesFrom(dates, (i) => 140 + i * 0.01),
  }
  const etf = {}
  const trend = (start) => (date, i) => ({ date, close: start + i * 0.1, volume: 1_000_000 })
  for (const ticker of SECTOR_TICKERS) etf[ticker] = dates.map(trend(100))
  etf.SPY = dates.map(trend(100))
  etf.RSP = dates.map(trend(100))
  etf.TLT = dates.map(trend(100))
  etf.DBC = dates.map(trend(100))
  etf.IWM = dates.map((date) => ({ date, close: 100, volume: 1_000_000 }))
  etf.MTUM = dates.map((date, i) => ({
    date,
    close: i === last ? 98 : 100,
    volume: i === last ? 3_000_000 : 1_000_000,
  }))
  etf.VLUE = dates.map((date, i) => ({ date, close: i === last ? 103 : 100, volume: 1_000_000 }))
  etf.DBMF = dates.map((date, i) => ({ date, close: i >= last - 4 ? 100 - (i - (last - 5)) * 3 : 100, volume: 1 }))
  etf.KMLM = dates.map((date) => ({ date, close: 100, volume: 1 }))
  return { series, etf }
}

test('computeCqri keeps full 5Y risk history but slices display history', () => {
  const { series, etf } = fullDataset()
  const result = computeCqri(series, etf)
  const t = result.indicators.find((item) => item.id === 't10y2y')
  assert.ok(t.riskHistory.length > 520, 'risk history must not be truncated to display window')
  assert.ok(t.riskHistory.length >= t.observations - 1)
  assert.ok(t.history.length <= 520)
})

test('computeCqri triggers both resonance penalties and caps at 100', () => {
  const { series, etf } = fullDataset()
  const result = computeCqri(series, etf)
  assert.equal(result.penalties.micro, true)
  assert.equal(result.penalties.macroCredit, true)
  assert.equal(result.penalties.total, 22)
  assert.ok(result.cqri != null, 'a fully covered dataset must publish a CQRI score')
  assert.ok(result.cqri <= 100)
})

test('formatDeltaValue renders each declared delta unit correctly', () => {
  assert.equal(formatDeltaValue(0.12, 'bps'), '+12 bps')
  assert.equal(formatDeltaValue(-0.13, 'bps'), '-13 bps')
  assert.equal(formatDeltaValue(2.301, 'pct'), '+2.3%')
  assert.equal(formatDeltaValue(-45.46, 'pp'), '-45.5pp')
  assert.equal(formatDeltaValue(4.86, 'pts'), '+4.9 pts')
  assert.equal(formatDeltaValue(null, 'raw'), '—')
  assert.equal(formatDeltaValue(-0.455, 'raw'), '-0.46')
})

test('every CQRI indicator declares a supported delta unit that formats cleanly', () => {
  const { series, etf } = fullDataset()
  const result = computeCqri(series, etf)
  const allowed = new Set(['bps', 'pct', 'pp', 'pts', 'raw'])
  for (const indicator of result.indicators) {
    assert.ok(allowed.has(indicator.deltaUnit), `${indicator.id}: bad deltaUnit ${indicator.deltaUnit}`)
    const formatted = formatDeltaValue(indicator.displayDelta ?? 1.5, indicator.deltaUnit)
    assert.ok(formatted && !/NaN|undefined|null/.test(formatted), `${indicator.id} → "${formatted}"`)
  }
})

test('buildQuarterMarkers labels quarter boundaries and flags year starts', () => {
  const points = [
    '2024-11-29',
    '2024-12-30',
    '2025-01-02',
    '2025-02-28',
    '2025-03-31',
    '2025-04-01',
    '2025-06-30',
    '2025-07-01',
  ].map((date) => ({ date, value: 1 }))
  const markers = buildQuarterMarkers(points)
  assert.deepEqual(
    markers.map((m) => [m.index, m.label, m.isYearStart]),
    [
      [2, '25Q1', true],
      [5, '25Q2', false],
      [7, '25Q3', false],
    ],
  )
})

test('buildQuarterMarkers skips malformed dates and returns nothing for a single quarter', () => {
  const flat = ['2025-01-02', '2025-02-03', '2025-03-04'].map((date) => ({ date, value: 1 }))
  assert.deepEqual(buildQuarterMarkers(flat), [])
  const messy = [
    { date: '2025-03-28', value: 1 },
    { date: 'bad', value: 1 },
    { date: '2025-04-02', value: 1 },
  ]
  const markers = buildQuarterMarkers(messy)
  assert.equal(markers.length, 1)
  assert.equal(markers[0].label, '25Q2')
})
