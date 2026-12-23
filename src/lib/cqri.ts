/**
 * CQRI V1 — Core Quantitative Risk Index.
 *
 * Pure scoring/data-shaping helpers behind the 美股风险指数 page. Everything here
 * is deterministic so the calibration and risk bands can be unit-tested without
 * a browser or Supabase connection.
 *
 * V1 proxies (labelled in the UI):
 *   - SOFR-IORB stands in for 3M SOFR-OIS.
 *   - 11 sector ETFs above their own 200MA stands in for S&P 500 constituent
 *     breadth; RSP/SPY 20D relative momentum is an auxiliary signal.
 */

export interface DatedValue {
  date: string
  value: number
}

export type SeriesMap = Record<string, DatedValue[]>

export interface EtfBarLite {
  date: string
  close: number
  volume: number | null
}

export type EtfBarMap = Record<string, EtfBarLite[]>

export type RiskLamp = 'green' | 'yellow' | 'orange' | 'red'
export type IndicatorLamp = 'normal' | 'yellow' | 'red'
export type DimensionId = 'macro' | 'credit' | 'options' | 'breadth' | 'crowding'

export interface IndicatorDefinition {
  id: string
  name: string
  shortName: string
  dimension: DimensionId
  weight: number
  unit: 'pp' | '%' | 'pts' | 'ratio' | 'index' | 'bn'
  deltaUnit: 'bps' | 'pct' | 'pp' | 'pts' | 'raw'
  formula: string
  source: string
  proxy?: string
  thresholds: { yellow: string; red: string }
  riskType: string
  deltaLabel: string
}

export interface IndicatorResult extends IndicatorDefinition {
  rawValue: number | null
  displayDelta: number | null
  levelPercentile: number | null
  velocityPercentile: number | null
  score: number | null
  appliedWeight: number
  normalizedWeight: number
  lamp: IndicatorLamp
  observations: number
  history: DatedValue[]
  riskHistory: DatedValue[]
  note: string | null
}

export interface DimensionSummary {
  id: DimensionId
  label: string
  weight: number
  score: number | null
  worstLamp: IndicatorLamp
  indicatorIds: string[]
}

export interface CqriHistoryPoint {
  date: string
  score: number
}

export interface CqriPenalties {
  micro: boolean
  macroCredit: boolean
  total: number
}

export interface CqriResult {
  asOf: string | null
  cqri: number | null
  rawBase: number | null
  calibratedBase: number | null
  basePercentile: number | null
  penalties: CqriPenalties
  band: ReturnType<typeof riskBand>
  completeness: number
  insufficient: boolean
  indicators: IndicatorResult[]
  dimensions: DimensionSummary[]
  history: CqriHistoryPoint[]
  notes: string[]
}

/**
 * CQRI engine version, written to `cqri_snapshots.engine_version`.
 * Bump it whenever the scoring math changes: the hook falls back to local
 * computation when the stored snapshot came from a different version.
 */
export const CQRI_ENGINE_VERSION = 'cqri-v1'

/**
 * Snapshot payload stored in `cqri_snapshots.payload`: a `CqriResult` with the
 * per-indicator `riskHistory` dropped (never rendered by the page; it is about
 * two thirds of the serialized bytes). `useCqriData` revives it to a full
 * `CqriResult` by filling `riskHistory: []`.
 */
export type CqriSnapshotIndicator = Omit<IndicatorResult, 'riskHistory'>
export type CqriSnapshotPayload = Omit<CqriResult, 'indicators'> & {
  indicators: CqriSnapshotIndicator[]
}

/** Strip the unrendered per-indicator `riskHistory` before persisting a snapshot. */
export function toCqriSnapshotPayload(result: CqriResult): CqriSnapshotPayload {
  return {
    ...result,
    indicators: result.indicators.map(({ riskHistory: _riskHistory, ...rest }) => rest),
  }
}

export const CQRI_WEIGHTS: Record<string, number> = {
  t10y2y: 0.075,
  fed_net_liq: 0.075,
  hy_oas: 0.15,
  sofr_iorb: 0.1,
  vix_vix3m_ratio: 0.1,
  vvix: 0.075,
  skew: 0.075,
  breadth_200ma: 0.1,
  momentum_crash: 0.125,
  cta_reversal: 0.125,
}

export const DIMENSION_LABELS: Record<DimensionId, string> = {
  macro: '宏观流动性',
  credit: '信用与融资',
  options: '期权微观',
  breadth: '市场广度',
  crowding: '量化拥挤',
}

export const SECTOR_TICKERS = [
  'XLK',
  'XLF',
  'XLI',
  'XLE',
  'XLV',
  'XLP',
  'XLU',
  'XLY',
  'XLC',
  'XLB',
  'XLRE',
] as const

export const CQRI_SERIES_IDS = [
  't10y2y',
  'fed_net_liq',
  'hy_oas',
  'sofr_iorb',
  'vix_vix3m_ratio',
  'vvix',
  'skew',
] as const

export const CQRI_ETF_TICKERS = [
  ...SECTOR_TICKERS,
  'SPY',
  'RSP',
  'MTUM',
  'VLUE',
  'IWM',
  'TLT',
  'DBC',
  'DBMF',
  'KMLM',
] as const

export const CQRI_DEFINITIONS: IndicatorDefinition[] = [
  {
    id: 't10y2y',
    name: '美债 10Y-2Y 利差',
    shortName: '10Y-2Y',
    dimension: 'macro',
    weight: CQRI_WEIGHTS.t10y2y,
    unit: 'pp',
    deltaUnit: 'bps',
    formula: 'Y10Y − Y2Y；20 日斜率变化',
    source: 'FRED T10Y2Y / 财政部日度收益率（自建差值）',
    thresholds: { yellow: '< 0%（深度倒挂）', red: '倒挂后转正 > +0.20pp 或 Δ20D > +40bps' },
    riskType: '衰退落地与政策失误：倒挂预示紧缩过度；倒挂后迅速转正（牛市陡峭化）意味着硬着陆已触发。',
    deltaLabel: '20D 变化',
  },
  {
    id: 'fed_net_liq',
    name: '美联储净流动性',
    shortName: '净流动性',
    dimension: 'macro',
    weight: CQRI_WEIGHTS.fed_net_liq,
    unit: 'bn',
    deltaUnit: 'pct',
    formula: 'WALCL − WTREGEN − RRPONTSYD（十亿美元，周度）',
    source: 'FRED WALCL / WTREGEN / RRPONTSYD',
    thresholds: { yellow: '连续 4 周下降', red: '季度缩水 > 8% 或单周 < −2.5%' },
    riskType: '基础货币抽水与回购枯竭：发债吸金且逆回购缓冲耗尽，准备金跌破安全线会引发隔夜融资休克。',
    deltaLabel: '周度环比',
  },
  {
    id: 'hy_oas',
    name: '高收益债信用利差',
    shortName: 'HY OAS',
    dimension: 'credit',
    weight: CQRI_WEIGHTS.hy_oas,
    unit: '%',
    deltaUnit: 'bps',
    formula: '美国垃圾债 OAS；监控 10 日扩张速度',
    source: 'FRED BAMLH0A0HYM2',
    thresholds: { yellow: '> 4.50%', red: '> 6.00% 或 Δ10D > +75bps' },
    riskType: '企业再融资冻结与违约潮：低评级企业借新还旧通道关闭，信用紧缩向裁员和股市传导。',
    deltaLabel: '10D 变化',
  },
  {
    id: 'sofr_iorb',
    name: '担保隔夜融资利差',
    shortName: 'SOFR-IORB',
    dimension: 'credit',
    weight: CQRI_WEIGHTS.sofr_iorb,
    unit: '%',
    deltaUnit: 'bps',
    formula: 'SOFR − IORB；监控 5 日跳升',
    source: 'NY Fed SOFR + FRED IORB（自建差值）',
    proxy: 'V1 代理：以 SOFR-IORB 近似 3M SOFR-OIS 利差',
    thresholds: { yellow: '> 0.25%', red: '> 0.50% 或 Δ5D > +15bps' },
    riskType: '交易商资产负债表堵塞：抵押品融资成本飙升，基差交易等杠杆基金面临强制平仓。',
    deltaLabel: '5D 变化',
  },
  {
    id: 'vix_vix3m_ratio',
    name: 'VIX 期限结构比率',
    shortName: 'VIX/VIX3M',
    dimension: 'options',
    weight: CQRI_WEIGHTS.vix_vix3m_ratio,
    unit: 'ratio',
    deltaUnit: 'pct',
    formula: '30 日隐含波动率 / 90 日隐含波动率；监控单日跳升',
    source: 'Cboe VIX / VIX3M（自建比率）',
    thresholds: { yellow: '> 1.00（期限倒挂）', red: '> 1.15 或 Δ1D > +12%' },
    riskType: '短期恐慌溢价与流动性折价：波动率卖方全面爆仓并被迫买入现货对冲。',
    deltaLabel: '1D 变化',
  },
  {
    id: 'vvix',
    name: '波动率之波动率',
    shortName: 'VVIX',
    dimension: 'options',
    weight: CQRI_WEIGHTS.vvix,
    unit: 'index',
    deltaUnit: 'pct',
    formula: 'VIX 期权隐含波动率；监控 5 日涨幅',
    source: 'Cboe VVIX',
    thresholds: { yellow: '> 110', red: '> 130 或 Δ5D > +20%' },
    riskType: '做市商 Gamma/Vanna 踩踏：对冲模型失效，顺周期抛售指数期货放大闪崩。',
    deltaLabel: '5D 变化',
  },
  {
    id: 'skew',
    name: 'CBOE 偏度指数',
    shortName: 'SKEW',
    dimension: 'options',
    weight: CQRI_WEIGHTS.skew,
    unit: 'index',
    deltaUnit: 'pts',
    formula: '虚值看跌与虚值看涨隐波偏度；监控 10 日变化',
    source: 'Cboe SKEW',
    thresholds: { yellow: '> 145', red: '> 155 或 Δ10D > +10pts' },
    riskType: '机构隐蔽尾部对冲：指数表面平静但机构不计成本买入深度虚值 Put，黑天鹅脆弱性高。',
    deltaLabel: '10D 变化',
  },
  {
    id: 'breadth_200ma',
    name: '标普 200 日均线广度',
    shortName: '200MA 广度',
    dimension: 'breadth',
    weight: CQRI_WEIGHTS.breadth_200ma,
    unit: '%',
    deltaUnit: 'pp',
    formula: '11 个行业 ETF 收盘价高于自身 200MA 的占比；RSP/SPY 20D 相对动量辅助',
    source: 'Yahoo/ETF 日线（SPY、RSP 与 11 个行业 ETF）',
    proxy: 'V1 代理：11 行业 ETF 广度，非标普 500 成分股精确广度',
    thresholds: { yellow: '< 45%', red: '< 25% 或 Δ20D < −20pp' },
    riskType: '头部抱团瓦解与系统性抛售：少数权重股掩盖多数股票下跌，一旦补跌会引发无差别抛售。',
    deltaLabel: '20D 变化',
  },
  {
    id: 'momentum_crash',
    name: '动量崩溃与因子拥挤',
    shortName: '动量崩溃',
    dimension: 'crowding',
    weight: CQRI_WEIGHTS.momentum_crash,
    unit: '%',
    deltaUnit: 'pp',
    formula: 'MTUM−VLUE 20 日价差年化波动率；反转日 + MTUM 放量确认',
    source: 'ETF 日线：MTUM / VLUE / IWM',
    thresholds: { yellow: '20D 价差年化波动率 > 18%', red: 'VLUE 或 IWM 单日跑赢 MTUM > 2.5pp 且 MTUM 量 > 2×20D 均量' },
    riskType: '量化多空去杠杆与空头挤压：因子持仓同质化，反转时空头暴涨、多头被抛售补保证金。',
    deltaLabel: '5D 变化',
  },
  {
    id: 'cta_reversal',
    name: 'CTA 趋势拥挤与反转',
    shortName: 'CTA 反转',
    dimension: 'crowding',
    weight: CQRI_WEIGHTS.cta_reversal,
    unit: '%',
    deltaUnit: 'pp',
    formula: '股/债/商品/汇 20D/60D/120D 趋势同向度；DBMF 回撤与夏普骤降',
    source: 'ETF 日线：SPY / TLT / DBC / DBMF（KMLM 交叉验证）+ FRED USD/JPY',
    thresholds: { yellow: '跨资产趋势同向度 > 80%', red: 'DBMF 单周回撤 > 4.5% 或 5 日夏普骤降 > 1.5σ' },
    riskType: '系统性趋势止损踩踏：CTA 在单一方向仓位打满，击穿关键均线后触发跨资产连锁抛售。',
    deltaLabel: '5D 变化',
  },
]

/* ------------------------------------------------------------------ */
/* Small numeric / series helpers                                      */
/* ------------------------------------------------------------------ */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function percentileRank(history: number[], value: number): number {
  const clean = history.filter((v) => Number.isFinite(v))
  if (!clean.length || !Number.isFinite(value)) return 0
  let below = 0
  let equal = 0
  for (const v of clean) {
    if (v < value) below += 1
    else if (v === value) equal += 1
  }
  return ((below + 0.5 * equal) / clean.length) * 100
}

export function sortSeries<T extends { date: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.date.localeCompare(b.date))
}

export function changeOver(series: DatedValue[], back: number): number | null {
  if (series.length <= back) return null
  const last = series[series.length - 1]!.value
  const prev = series[series.length - 1 - back]!.value
  return last - prev
}

export function pctOver(series: DatedValue[], back: number): number | null {
  if (series.length <= back) return null
  const last = series[series.length - 1]!.value
  const prev = series[series.length - 1 - back]!.value
  if (!prev) return null
  return ((last - prev) / Math.abs(prev)) * 100
}

/** Difference of two as-of aligned date series. */
export function differenceSeries(left: DatedValue[], right: DatedValue[]): DatedValue[] {
  const byDate = new Map(right.map((row) => [row.date, row.value]))
  const out: DatedValue[] = []
  for (const row of left) {
    const other = byDate.get(row.date)
    if (other == null || !Number.isFinite(other)) continue
    out.push({ date: row.date, value: row.value - other })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/** Ratio of two as-of aligned series; used for RSP/SPY and MTUM/VLUE. */
export function ratioSeries(numerator: DatedValue[], denominator: DatedValue[]): DatedValue[] {
  const byDate = new Map(denominator.map((row) => [row.date, row.value]))
  const out: DatedValue[] = []
  for (const row of numerator) {
    const other = byDate.get(row.date)
    if (other == null || !other) continue
    out.push({ date: row.date, value: row.value / other })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/** Daily percent returns over a value series. */
export function pctReturns(series: DatedValue[]): DatedValue[] {
  const out: DatedValue[] = []
  for (let i = 1; i < series.length; i += 1) {
    const prev = series[i - 1]!.value
    if (!prev) continue
    out.push({
      date: series[i]!.date,
      value: ((series[i]!.value - prev) / prev) * 100,
    })
  }
  return out
}

/** Binary search: last index whose date <= target, or -1. */
export function lastIndexAtOrBefore(rows: { date: string }[], date: string): number {
  let lo = 0
  let hi = rows.length - 1
  let answer = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid]!.date <= date) {
      answer = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return answer
}

/* ------------------------------------------------------------------ */
/* T10Y2Y state machine                                                */
/* ------------------------------------------------------------------ */

/**
 * Map the 10Y-2Y curve onto a monotone risk series. A deep inversion is risk;
 * the dangerous recovery is a rapid return above +0.20pp within a year of
 * inversion (bull steepening / hard-landing signal).
 */
export function curveRiskSeries(points: DatedValue[]): DatedValue[] {
  const source = sortSeries(points)
  const out: DatedValue[] = []
  let lastInversion = -Infinity
  source.forEach((point, index) => {
    let risk = 15
    if (point.value < 0) {
      risk = 60 + Math.min(40, -point.value * 100)
      lastInversion = index
    } else if (index - lastInversion <= 252) {
      risk = point.value > 0.2 ? 92 : 70
    } else {
      risk = point.value < 0.2 ? 30 : 15
    }
    out.push({ date: point.date, value: Number(risk.toFixed(3)) })
  })
  return out
}

/** Explicit yellow/red state for T10Y2Y using the 20D slope change. */
export function curveLamp(points: DatedValue[]): IndicatorLamp {
  if (!points.length) return 'normal'
  const sorted = sortSeries(points)
  const latest = sorted[sorted.length - 1]!.value
  let lastInversion = -1
  sorted.forEach((point, index) => {
    if (point.value < 0) lastInversion = index
  })
  const recentInversion = lastInversion >= 0 && sorted.length - 1 - lastInversion <= 252
  const slope = changeOver(sorted, 20)
  if ((recentInversion && latest > 0.2) || (slope != null && slope > 0.4)) return 'red'
  if (latest < 0) return 'yellow'
  return 'normal'
}

/* ------------------------------------------------------------------ */
/* Derived indicators                                                  */
/* ------------------------------------------------------------------ */

function barsToCloses(bars: EtfBarLite[]): DatedValue[] {
  return bars
    .filter((bar) => Number.isFinite(bar.close) && bar.close > 0)
    .map((bar) => ({ date: bar.date, value: bar.close }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

function sma(values: number[], index: number, window: number): number | null {
  if (index + 1 < window) return null
  let sum = 0
  for (let i = index + 1 - window; i <= index; i += 1) sum += values[i]!
  return sum / window
}

/**
 * Percentage of sector ETFs above their own 200MA, sampled on the union of
 * sector trading dates. Requires at least 8 sectors present on a date.
 */
export function buildBreadthSeries(etf: EtfBarMap): DatedValue[] {
  const perTicker: { rows: { date: string }[]; dates: string[]; above: (0 | 1 | null)[] }[] = []
  const allDates = new Set<string>()
  for (const ticker of SECTOR_TICKERS) {
    const bars = (etf[ticker] ?? []).filter((bar) => Number.isFinite(bar.close) && bar.close > 0)
    if (bars.length < 200) continue
    const values = bars.map((bar) => bar.close)
    const above: (0 | 1 | null)[] = values.map((value, index) => {
      const mean = sma(values, index, 200)
      if (mean == null) return null
      return value > mean ? 1 : 0
    })
    const dates = bars.map((bar) => bar.date)
    const rows = dates.map((date) => ({ date }))
    for (const date of dates) allDates.add(date)
    perTicker.push({ rows, dates, above })
  }
  if (perTicker.length < 8) return []
  const out: DatedValue[] = []
  for (const date of [...allDates].sort()) {
    let present = 0
    let count = 0
    for (const ticker of perTicker) {
      const idx = lastIndexAtOrBefore(ticker.rows, date)
      if (idx < 0) continue
      // Ignore stale samples older than 10 calendar days.
      const age = (Date.parse(date) - Date.parse(ticker.dates[idx]!)) / 86400000
      if (age > 10) continue
      const flag = ticker.above[idx]
      if (flag == null) continue
      present += 1
      count += flag
    }
    if (present >= 8) out.push({ date, value: Number(((count / present) * 100).toFixed(2)) })
  }
  return out
}

/** 20D percent change of the RSP/SPY ratio (auxiliary breadth signal). */
export function buildRelativeMomentum(etf: EtfBarMap, lookback = 20): DatedValue[] {
  const rsp = ratioSeries(barsToCloses(etf.RSP ?? []), barsToCloses(etf.SPY ?? []))
  const out: DatedValue[] = []
  for (let i = lookback; i < rsp.length; i += 1) {
    const prev = rsp[i - lookback]!.value
    if (!prev) continue
    out.push({
      date: rsp[i]!.date,
      value: Number((((rsp[i]!.value - prev) / prev) * 100).toFixed(3)),
    })
  }
  return out
}

export interface MomentumCrashResult {
  vol: DatedValue[]
  lastEventDate: string | null
  eventInLast: number
}

/** How many momentum observations after the last event still count as "recent". */
export const MOMENTUM_EVENT_WINDOW = 10

/**
 * MTUM-VLUE 20D spread annualised volatility plus the reversal+volume event:
 * VLUE or IWM beats MTUM by >2.5pp on a day while MTUM volume > 2x its 20D
 * average.
 */
export function buildMomentumCrash(etf: EtfBarMap): MomentumCrashResult {
  const mtum = barsToCloses(etf.MTUM ?? [])
  const vlue = barsToCloses(etf.VLUE ?? [])
  const iwm = barsToCloses(etf.IWM ?? [])
  const spread = ratioSeries(mtum, vlue)
  const spreadReturns = pctReturns(spread)
  const vol: DatedValue[] = []
  for (let i = 19; i < spreadReturns.length; i += 1) {
    const window = spreadReturns.slice(i - 19, i + 1).map((row) => row.value)
    const mean = window.reduce((a, b) => a + b, 0) / window.length
    const variance =
      window.reduce((acc, value) => acc + (value - mean) ** 2, 0) / Math.max(1, window.length - 1)
    vol.push({
      date: spreadReturns[i]!.date,
      value: Number((Math.sqrt(variance) * Math.sqrt(252)).toFixed(3)),
    })
  }

  const mtumReturns = pctReturns(mtum)
  const vlueByDate = new Map(pctReturns(vlue).map((row) => [row.date, row.value]))
  const iwmByDate = new Map(pctReturns(iwm).map((row) => [row.date, row.value]))
  const mtumBars = (etf.MTUM ?? []).filter((bar) => Number.isFinite(bar.close))
  const volumeByDate = new Map(mtumBars.map((bar) => [bar.date, bar.volume]))
  const rowsForSearch = mtumBars.map((bar) => ({ date: bar.date }))
  const avgVolume = (date: string): number | null => {
    const idx = lastIndexAtOrBefore(rowsForSearch, date)
    if (idx < 20) return null
    const volumes = mtumBars
      .slice(idx - 19, idx + 1)
      .map((bar) => bar.volume)
      .filter((v): v is number => v != null && Number.isFinite(v) && v > 0)
    if (volumes.length < 15) return null
    return volumes.reduce((a, b) => a + b, 0) / volumes.length
  }

  let lastEventDate: string | null = null
  let lastEventIndex = -1
  mtumReturns.forEach((row, index) => {
    const vlueReturn = vlueByDate.get(row.date)
    const iwmReturn = iwmByDate.get(row.date)
    const beat = Math.max(
      vlueReturn == null ? -Infinity : vlueReturn - row.value,
      iwmReturn == null ? -Infinity : iwmReturn - row.value,
    )
    if (beat <= 2.5) return
    const avg = avgVolume(row.date)
    const volume = volumeByDate.get(row.date)
    if (avg == null || volume == null || volume <= avg * 2) return
    lastEventDate = row.date
    lastEventIndex = index
  })

  return {
    vol,
    lastEventDate,
    eventInLast:
      lastEventIndex >= 0 ? mtumReturns.length - 1 - lastEventIndex : Number.POSITIVE_INFINITY,
  }
}

export interface CtaResult {
  alignment: DatedValue[]
  dbmfWeekReturn: number | null
  dbmfDrawdown5d: number | null
  kmlmWeekReturn: number | null
  kmlmDrawdown5d: number | null
  sharpeZ: number | null
  dbmfLastDate: string | null
}

/**
 * Cross-asset trend agreement across SPY/TLT/DBC/USDJPY at 20/60/120D.
 * Alignment is the dominant side's share of the 12 signals (0-100).
 */
export function buildCtaCrowding(etf: EtfBarMap, usdJpy: DatedValue[]): CtaResult {
  const assets: Record<string, DatedValue[]> = {
    SPY: barsToCloses(etf.SPY ?? []),
    TLT: barsToCloses(etf.TLT ?? []),
    DBC: barsToCloses(etf.DBC ?? []),
    USDJPY: sortSeries(usdJpy),
  }
  for (const key of Object.keys(assets)) {
    if (assets[key]!.length < 120) delete assets[key]
  }
  const dates = [
    ...new Set(Object.values(assets).flatMap((rows) => rows.map((row) => row.date))),
  ].sort()
  // Precompute the value arrays once: rebuilding them inside the date loop was
  // O(dates × assets × rows) allocations.
  const assetSeries = Object.values(assets).map((rows) => ({
    rows,
    values: rows.map((row) => row.value),
  }))
  const alignment: DatedValue[] = []
  const horizons = [20, 60, 120]
  for (const date of dates) {
    let long = 0
    let short = 0
    for (const { rows, values } of assetSeries) {
      const idx = lastIndexAtOrBefore(rows, date)
      if (idx < 0) continue
      const age = (Date.parse(date) - Date.parse(rows[idx]!.date)) / 86400000
      if (age > 10) continue
      for (const horizon of horizons) {
        const mean = sma(values, idx, horizon)
        if (mean == null) continue
        if (rows[idx]!.value > mean) long += 1
        else if (rows[idx]!.value < mean) short += 1
      }
    }
    const total = long + short
    if (total < 8) continue
    alignment.push({
      date,
      value: Number(((Math.max(long, short) / total) * 100).toFixed(2)),
    })
  }

  // DBMF weekly return and 5D drawdown / Sharpe z-score.
  const dbmf = barsToCloses(etf.DBMF ?? [])
  let dbmfWeekReturn: number | null = null
  let dbmfDrawdown5d: number | null = null
  let sharpeZ: number | null = null
  if (dbmf.length > 40) {
    dbmfWeekReturn = pctOver(dbmf, 5)
    const window = dbmf.slice(-6).map((row) => row.value)
    const peak = Math.max(...window)
    const last = window[window.length - 1]!
    dbmfDrawdown5d = ((last - peak) / peak) * 100
    const returns = pctReturns(dbmf).map((row) => row.value)
    const fiveDay: number[] = []
    for (let i = 5; i < returns.length; i += 1) {
      let compounded = 1
      for (let j = i - 4; j <= i; j += 1) compounded *= 1 + returns[j]! / 100
      fiveDay.push((compounded - 1) * 100)
    }
    if (fiveDay.length > 30) {
      const mean = fiveDay.reduce((a, b) => a + b, 0) / fiveDay.length
      const sd = Math.sqrt(
        fiveDay.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (fiveDay.length - 1),
      )
      const latest = fiveDay[fiveDay.length - 1]!
      if (sd > 0) sharpeZ = (latest - mean) / sd
    }
  }

  // KMLM is a secondary managed-futures cross-check for the DBMF signal.
  const kmlm = barsToCloses(etf.KMLM ?? [])
  let kmlmWeekReturn: number | null = null
  let kmlmDrawdown5d: number | null = null
  if (kmlm.length > 40) {
    kmlmWeekReturn = pctOver(kmlm, 5)
    const window = kmlm.slice(-6).map((row) => row.value)
    const peak = Math.max(...window)
    const last = window[window.length - 1]!
    kmlmDrawdown5d = ((last - peak) / peak) * 100
  }

  return {
    alignment,
    dbmfWeekReturn,
    dbmfDrawdown5d,
    kmlmWeekReturn,
    kmlmDrawdown5d,
    sharpeZ,
    dbmfLastDate: dbmf.at(-1)?.date ?? null,
  }
}

/* ------------------------------------------------------------------ */
/* Indicator assembly                                                  */
/* ------------------------------------------------------------------ */

interface IndicatorBuild {
  series: DatedValue[]
  risk: DatedValue[]
  lamp: IndicatorLamp
  displayDelta: number | null
  note: string | null
}

function riskFromRaw(series: DatedValue[], reverse = false): DatedValue[] {
  return series.map((row) => ({ date: row.date, value: reverse ? -row.value : row.value }))
}

function windows<T>(rows: T[], endIndex: number, span = 1260): T[] {
  return rows.slice(Math.max(0, endIndex + 1 - span), endIndex + 1)
}

function deltaSeries(risk: DatedValue[], back = 5): DatedValue[] {
  const out: DatedValue[] = []
  for (let i = back; i < risk.length; i += 1) {
    out.push({ date: risk[i]!.date, value: risk[i]!.value - risk[i - back]!.value })
  }
  return out
}

function asOfIndex(rows: DatedValue[], date: string): number {
  return lastIndexAtOrBefore(rows, date)
}

function buildIndicators(
  series: SeriesMap,
  breadthSeries: DatedValue[],
  relativeMomentum: DatedValue[],
  momentum: MomentumCrashResult,
  cta: CtaResult,
): IndicatorResult[] {
  const t10y2y = sortSeries(series.t10y2y ?? [])
  const fed = sortSeries(series.fed_net_liq ?? [])
  const hy = sortSeries(series.hy_oas ?? [])
  const sofr = sortSeries(series.sofr_iorb ?? [])
  const vixRatio = sortSeries(series.vix_vix3m_ratio ?? [])
  const vvix = sortSeries(series.vvix ?? [])
  const skew = sortSeries(series.skew ?? [])
  const breadth = sortSeries(breadthSeries)
  const mvol = sortSeries(momentum.vol)
  const align = sortSeries(cta.alignment)

  const builds: Record<string, IndicatorBuild> = {}

  builds.t10y2y = {
    series: t10y2y,
    risk: curveRiskSeries(t10y2y),
    lamp: curveLamp(t10y2y),
    displayDelta: changeOver(t10y2y, 20),
    note:
      t10y2y.length && t10y2y.at(-1)!.value < 0
        ? '当前处于倒挂区间；继续观察倒挂后是否快速转正。'
        : null,
  }

  // Fed net liquidity: weekly series.
  let fedLamp: IndicatorLamp = 'normal'
  let fedNote: string | null = null
  if (fed.length >= 5) {
    const weeklyPct = pctOver(fed, 1)
    const quarterlyPct = pctOver(fed, 13)
    let declines = 0
    for (let i = fed.length - 1; i > 0; i -= 1) {
      if (fed[i]!.value < fed[i - 1]!.value) declines += 1
      else break
    }
    if ((quarterlyPct != null && quarterlyPct < -8) || (weeklyPct != null && weeklyPct < -2.5)) {
      fedLamp = 'red'
    } else if (declines >= 4) {
      fedLamp = 'yellow'
    }
    fedNote =
      '连续下降 ' +
      declines +
      ' 周；周度 ' +
      (weeklyPct?.toFixed(2) ?? '—') +
      '% / 季度 ' +
      (quarterlyPct?.toFixed(2) ?? '—') +
      '%'
  }
  builds.fed_net_liq = {
    series: fed,
    risk: riskFromRaw(fed, true),
    lamp: fedLamp,
    displayDelta: pctOver(fed, 1),
    note: fedNote,
  }

  const hyLamp: IndicatorLamp =
    hy.length && (hy.at(-1)!.value > 6 || (changeOver(hy, 10) ?? 0) > 0.75)
      ? 'red'
      : hy.length && hy.at(-1)!.value > 4.5
        ? 'yellow'
        : 'normal'
  builds.hy_oas = {
    series: hy,
    risk: riskFromRaw(hy),
    lamp: hyLamp,
    displayDelta: changeOver(hy, 10),
    note: null,
  }

  const sofrLamp: IndicatorLamp =
    sofr.length && (sofr.at(-1)!.value > 0.5 || (changeOver(sofr, 5) ?? 0) > 0.15)
      ? 'red'
      : sofr.length && sofr.at(-1)!.value > 0.25
        ? 'yellow'
        : 'normal'
  builds.sofr_iorb = {
    series: sofr,
    risk: riskFromRaw(sofr),
    lamp: sofrLamp,
    displayDelta: changeOver(sofr, 5),
    note: 'SOFR-IORB 是 SOFR-OIS 的 V1 代理。',
  }

  const vixJump = pctOver(vixRatio, 1) ?? 0
  const vixLamp: IndicatorLamp =
    vixRatio.length && (vixRatio.at(-1)!.value > 1.15 || vixJump > 12)
      ? 'red'
      : vixRatio.length && vixRatio.at(-1)!.value > 1
        ? 'yellow'
        : 'normal'
  builds.vix_vix3m_ratio = {
    series: vixRatio,
    risk: riskFromRaw(vixRatio),
    lamp: vixLamp,
    displayDelta: vixJump,
    note: null,
  }

  const vvixJump = pctOver(vvix, 5) ?? 0
  const vvixLamp: IndicatorLamp =
    vvix.length && (vvix.at(-1)!.value > 130 || vvixJump > 20)
      ? 'red'
      : vvix.length && vvix.at(-1)!.value > 110
        ? 'yellow'
        : 'normal'
  builds.vvix = {
    series: vvix,
    risk: riskFromRaw(vvix),
    lamp: vvixLamp,
    displayDelta: vvixJump,
    note: null,
  }

  const skewDelta = changeOver(skew, 10)
  const skewLamp: IndicatorLamp =
    skew.length && (skew.at(-1)!.value > 155 || (skewDelta ?? 0) > 10)
      ? 'red'
      : skew.length && skew.at(-1)!.value > 145
        ? 'yellow'
        : 'normal'
  builds.skew = {
    series: skew,
    risk: riskFromRaw(skew),
    lamp: skewLamp,
    displayDelta: skewDelta,
    note: null,
  }

  const breadthDelta = changeOver(breadth, 20)
  const breadthLamp: IndicatorLamp =
    breadth.length && (breadth.at(-1)!.value < 25 || (breadthDelta ?? 0) < -20)
      ? 'red'
      : breadth.length && breadth.at(-1)!.value < 45
        ? 'yellow'
        : 'normal'
  const rspMom = relativeMomentum.at(-1)
  builds.breadth_200ma = {
    series: breadth,
    risk: riskFromRaw(breadth, true),
    lamp: breadthLamp,
    displayDelta: breadthDelta,
    note:
      '11 行业 ETF 代理广度；RSP/SPY 20D 相对动量 ' +
      (rspMom ? (rspMom.value >= 0 ? '+' : '') + rspMom.value.toFixed(2) + '%' : '—') +
      '。',
  }

  const momentumLamp: IndicatorLamp =
    momentum.eventInLast <= MOMENTUM_EVENT_WINDOW
      ? 'red'
      : mvol.length && mvol.at(-1)!.value > 18
        ? 'yellow'
        : 'normal'
  builds.momentum_crash = {
    series: mvol,
    risk: riskFromRaw(mvol),
    lamp: momentumLamp,
    displayDelta: changeOver(mvol, 5),
    note: momentum.lastEventDate
      ? '最近反转放量日：' + momentum.lastEventDate
      : '观察窗口内未出现「反转 + 2× 放量」确认日。',
  }

  const ctaDdBreach =
    (cta.dbmfDrawdown5d != null && cta.dbmfDrawdown5d < -4.5) ||
    (cta.kmlmDrawdown5d != null && cta.kmlmDrawdown5d < -4.5)
  const ctaLamp: IndicatorLamp = ctaDdBreach
    ? 'red'
    : cta.sharpeZ != null && cta.sharpeZ < -1.5
      ? 'red'
      : align.length && align.at(-1)!.value > 80
        ? 'yellow'
        : 'normal'
  const ctaNote = [
    cta.dbmfWeekReturn != null ? 'DBMF 周收益 ' + cta.dbmfWeekReturn.toFixed(2) + '%' : null,
    cta.kmlmWeekReturn != null ? 'KMLM 周收益 ' + cta.kmlmWeekReturn.toFixed(2) + '%' : null,
    cta.sharpeZ != null ? '5D 夏普 z=' + cta.sharpeZ.toFixed(2) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  builds.cta_reversal = {
    series: align,
    risk: riskFromRaw(align),
    lamp: ctaLamp,
    displayDelta: changeOver(align, 5),
    note: ctaNote || null,
  }

  const results: IndicatorResult[] = []
  for (const definition of CQRI_DEFINITIONS) {
    const build = builds[definition.id]!
    const risk = build.risk.filter((row) => Number.isFinite(row.value))
    const raw = build.series.filter((row) => Number.isFinite(row.value))
    const last = risk.at(-1)
    let levelPercentile: number | null = null
    let velocityPercentile: number | null = null
    let score: number | null = null
    if (last && risk.length >= 20) {
      const levelWindow = windows(risk, risk.length - 1).map((row) => row.value)
      levelPercentile = percentileRank(levelWindow, last.value)
      const deltas = deltaSeries(risk, 5)
      if (deltas.length >= 10) {
        const deltaWindow = windows(deltas, deltas.length - 1).map((row) => row.value)
        velocityPercentile = percentileRank(deltaWindow, deltas.at(-1)!.value)
      }
      score = 0.7 * levelPercentile + 0.3 * (velocityPercentile ?? levelPercentile)
    }

    // History-span based data-quality factor.
    const spanDays =
      raw.length >= 2
        ? (Date.parse(raw.at(-1)!.date) - Date.parse(raw[0]!.date)) / 86400000
        : 0
    const years = spanDays / 365
    const factor = years < 1 ? 0 : years < 3 ? 0.5 : 1

    results.push({
      ...definition,
      rawValue: raw.at(-1)?.value ?? null,
      displayDelta: build.displayDelta,
      levelPercentile,
      velocityPercentile,
      score,
      appliedWeight: definition.weight * factor,
      normalizedWeight: 0,
      lamp: build.lamp,
      observations: raw.length,
      history: raw.slice(-520),
      riskHistory: risk,
      note: build.note,
    })
  }
  return results
}

/* ------------------------------------------------------------------ */
/* Calibration, penalties, assembly                                    */
/* ------------------------------------------------------------------ */

export function calibrateScore(percentile: number): number {
  const p = clamp(percentile, 0, 100)
  if (p < 60) return (p / 60) * 35
  if (p < 85) return 36 + ((p - 60) / 25) * 24
  if (p < 97) return 61 + ((p - 85) / 12) * 19
  return 81 + ((p - 97) / 3) * 19
}

export function riskBand(score: number | null): {
  level: RiskLamp
  label: string
  range: string
  description: string
  instruction: string
} {
  if (score == null) {
    return {
      level: 'green',
      label: '数据不足',
      range: '—',
      description: '历史窗口不足或数据完整度低于 80%，暂不发布 CQRI。',
      instruction: '先补齐历史数据；期间沿用单一指标阈值做人工风控。',
    }
  }
  if (score <= 35) {
    return {
      level: 'green',
      label: '低风险 · 绿灯',
      range: '0–35',
      description: '流动性充裕，VIX 处于 Contango，量化因子分散度健康，趋势顺畅。',
      instruction:
        '正常进攻配置：维持目标权益与风险资产敞口，无需额外购买昂贵的尾部期权保险。',
    }
  }
  if (score <= 60) {
    return {
      level: 'yellow',
      label: '结构性分化 · 黄灯',
      range: '36–60',
      description: 'SKEW 走高、广度下滑或 CTA 拥挤度达极值，指数表面仍强但内生脆弱性上升。',
      instruction:
        '防御性调仓：削减高估值、高动量拥挤资产，向高自由现金流、低波动质量资产倾斜；收紧止损线。',
    }
  }
  if (score <= 80) {
    return {
      level: 'orange',
      label: '高度警戒 · 橙灯',
      range: '61–80',
      description: '信用利差加速走阔，VIX 期限结构逼近倒挂，量化多空出现局部回撤。',
      instruction:
        '降杠杆与启动保护：权益仓位下调 20%–30%；配置短久期国债与危机 Alpha；买入虚值 Put Spread。',
    }
  }
  return {
    level: 'red',
    label: '系统性危机 · 红灯',
    range: '81–100',
    description: '触发非线性共振加罚，盘面无差别流动性踩踏与跨资产止损潮。',
    instruction:
      '全面危机防御：启动 Vol-Targeting，压缩高 Beta 敞口，保留现金等待信用利差见顶与动量出清后的左侧机会。',
  }
}

interface PreparedRisk {
  id: string
  rows: DatedValue[]
  deltas: DatedValue[]
  weight: number
}

function prepareRisks(indicators: IndicatorResult[]): PreparedRisk[] {
  return indicators
    .filter((indicator) => indicator.appliedWeight > 0 && indicator.riskHistory.length >= 20)
    .map((indicator) => {
      const rows = indicator.riskHistory
      return {
        id: indicator.id,
        rows,
        deltas: deltaSeries(rows, 5),
        weight: indicator.appliedWeight,
      }
    })
}

function scoreAt(prepared: PreparedRisk[], date: string): number | null {
  let weighted = 0
  let totalWeight = 0
  for (const item of prepared) {
    const index = asOfIndex(item.rows, date)
    if (index < 20) continue
    const value = item.rows[index]!.value
    const levelWindow = windows(item.rows, index).map((row) => row.value)
    const levelP = percentileRank(levelWindow, value)
    const deltaIndex = asOfIndex(item.deltas, date)
    let velocityP = levelP
    if (deltaIndex >= 10) {
      const deltaWindow = windows(item.deltas, deltaIndex).map((row) => row.value)
      velocityP = percentileRank(deltaWindow, item.deltas[deltaIndex]!.value)
    }
    weighted += (0.7 * levelP + 0.3 * velocityP) * item.weight
    totalWeight += item.weight
  }
  if (totalWeight <= 0) return null
  return weighted / totalWeight
}

function fiveYearGrid(master: DatedValue[]): DatedValue[] {
  const latestDate = master.at(-1)?.date
  if (!latestDate) return []
  const cutoff = new Date(latestDate + 'T00:00:00Z')
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 5)
  const cutoffIso = cutoff.toISOString().slice(0, 10)
  return master.filter((row) => row.date >= cutoffIso)
}

export function computeCqri(series: SeriesMap, etf: EtfBarMap): CqriResult {
  const breadth = buildBreadthSeries(etf)
  const relativeMomentum = buildRelativeMomentum(etf)
  const momentum = buildMomentumCrash(etf)
  const cta = buildCtaCrowding(etf, series.usd_jpy ?? [])
  const indicators = buildIndicators(series, breadth, relativeMomentum, momentum, cta)

  const totalBaseWeight = CQRI_DEFINITIONS.reduce((acc, item) => acc + item.weight, 0)
  const appliedTotal = indicators.reduce((acc, item) => acc + item.appliedWeight, 0)
  const completeness = totalBaseWeight > 0 ? appliedTotal / totalBaseWeight : 0
  const insufficient = completeness < 0.8

  for (const indicator of indicators) {
    indicator.normalizedWeight = appliedTotal > 0 ? indicator.appliedWeight / appliedTotal : 0
  }

  const scored = indicators.filter((item) => item.score != null && item.normalizedWeight > 0)
  const rawBase =
    !insufficient && scored.length
      ? scored.reduce((acc, item) => acc + item.score! * item.normalizedWeight, 0)
      : null

  const prepared = prepareRisks(indicators)
  const master =
    prepared.map((item) => item.rows).sort((a, b) => b.length - a.length)[0] ?? []
  const grid = fiveYearGrid(master)
  const step = Math.max(1, Math.floor(grid.length / 300))
  // Sample the base score once across the 5Y history, then reuse it for both the
  // calibration percentiles and the plotted history.
  const sampled: { date: string; base: number }[] = []
  for (let i = 0; i < grid.length; i += step) {
    const base = scoreAt(prepared, grid[i]!.date)
    if (base != null) sampled.push({ date: grid[i]!.date, base })
  }
  const historical = sampled.map((row) => row.base)

  const basePercentile =
    rawBase != null ? percentileRank(historical.length ? historical : [rawBase], rawBase) : null
  const calibratedBase =
    rawBase != null
      ? historical.length >= 60 && basePercentile != null
        ? calibrateScore(basePercentile)
        : rawBase
      : null

  const vixValue = indicators.find((item) => item.id === 'vix_vix3m_ratio')?.rawValue ?? null
  const momentumLamp = indicators.find((item) => item.id === 'momentum_crash')?.lamp ?? 'normal'
  const ctaLamp = indicators.find((item) => item.id === 'cta_reversal')?.lamp ?? 'normal'
  const hyDelta = changeOver(sortSeries(series.hy_oas ?? []), 10)
  const fedWeekly = pctOver(sortSeries(series.fed_net_liq ?? []), 1)

  const micro = vixValue != null && vixValue > 1.05 && (momentumLamp === 'red' || ctaLamp === 'red')
  const macroCredit = hyDelta != null && fedWeekly != null && hyDelta > 0.75 && fedWeekly < -2.5
  const penalties: CqriPenalties = {
    micro,
    macroCredit,
    total: (micro ? 10 : 0) + (macroCredit ? 12 : 0),
  }

  const historyPoints: CqriHistoryPoint[] = []
  if (historical.length && calibratedBase != null) {
    for (const row of sampled) {
      historyPoints.push({
        date: row.date,
        score: Number(calibrateScore(percentileRank(historical, row.base)).toFixed(1)),
      })
    }
  }

  const cqri = calibratedBase != null ? Math.min(100, calibratedBase + penalties.total) : null

  const dimensionIds: DimensionId[] = ['macro', 'credit', 'options', 'breadth', 'crowding']
  const dimensions: DimensionSummary[] = dimensionIds.map((dimension) => {
    const members = indicators.filter((item) => item.dimension === dimension)
    const weight = members.reduce((acc, item) => acc + item.weight, 0)
    const usable = members.filter((item) => item.score != null && item.appliedWeight > 0)
    const usableWeight = usable.reduce((acc, item) => acc + item.appliedWeight, 0)
    const score = usableWeight
      ? usable.reduce((acc, item) => acc + item.score! * item.appliedWeight, 0) / usableWeight
      : null
    const worstLamp: IndicatorLamp = members.some((item) => item.lamp === 'red')
      ? 'red'
      : members.some((item) => item.lamp === 'yellow')
        ? 'yellow'
        : 'normal'
    return {
      id: dimension,
      label: DIMENSION_LABELS[dimension],
      weight,
      score,
      worstLamp,
      indicatorIds: members.map((item) => item.id),
    }
  })

  const notes: string[] = [
    '水位 70% + 5 日恶化速度 30%；过去 5 年滚动分位。',
    'Base Score 按历史经验分位校准到 0–100，并保留 35 / 60 / 80 风险分界。',
    'SOFR-IORB 为 SOFR-OIS 的 V1 代理；200MA 广度为 11 行业 ETF 代理，非成分股精确广度。',
    '历史不足 3 年权重减半，不足 1 年剔除并重新归一化；完整度低于 80% 不发布。',
  ]
  if (!historical.length) notes.push('历史样本不足，暂以未校准 Base Score 展示。')

  return {
    asOf: master.at(-1)?.date ?? null,
    cqri,
    rawBase,
    calibratedBase,
    basePercentile,
    penalties,
    band: riskBand(cqri),
    completeness,
    insufficient,
    indicators,
    dimensions,
    history: historyPoints,
    notes,
  }
}

/** Format an indicator's display delta using its declared delta unit. */
export function formatDeltaValue(delta: number | null, deltaUnit: IndicatorDefinition['deltaUnit']): string {
  if (delta == null || !Number.isFinite(delta)) return '—'
  const signed = (value: number, digits: number, suffix = '') =>
    (value >= 0 ? '+' : '') + value.toFixed(digits) + suffix
  if (deltaUnit === 'bps') return signed(delta * 100, 0, ' bps')
  if (deltaUnit === 'pct') return signed(delta, 1, '%')
  if (deltaUnit === 'pp') return signed(delta, 1, 'pp')
  if (deltaUnit === 'pts') return signed(delta, 1, ' pts')
  return signed(delta, 2)
}

/** Quarter boundaries inside a sparkline series, for axis labels. */
export interface QuarterMarker {
  index: number
  label: string
  year: number
  quarter: number
  isYearStart: boolean
}

export function buildQuarterMarkers(points: { date: string }[]): QuarterMarker[] {
  const markers: QuarterMarker[] = []
  let previous = ''
  points.forEach((point, index) => {
    const year = Number(point.date.slice(0, 4))
    const month = Number(point.date.slice(5, 7))
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return
    const quarter = Math.floor((month - 1) / 3) + 1
    const key = year + '-' + quarter
    if (index === 0) {
      previous = key
      return
    }
    if (key === previous) return
    previous = key
    markers.push({ index, label: String(year).slice(2) + 'Q' + quarter, year, quarter, isYearStart: quarter === 1 })
  })
  return markers
}
