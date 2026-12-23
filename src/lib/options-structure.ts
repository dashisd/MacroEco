import type { SeriesPoint } from '../types/database'

/** Series rows keyed by indicator id (as returned by the 期权结构 fetch). */
export type SeriesMap = Record<string, SeriesPoint[]>

export interface DatedValue {
  date: string
  value: number
}

export interface ThresholdMark {
  value: number
  /** Short chart label, e.g. "> 28 触发 Vanna". */
  label: string
  /** Longer explanation shown in the card and chart legend strip. */
  explain: string
  /** Per-threshold direction override for the danger check. */
  below?: boolean
  /** Set false for boundary-only lines that never flag a breach. */
  alert?: boolean
}

export interface OptionMetric {
  id: string
  name: string
  /** Short tag used by the sparkline card header. */
  tag: string
  unit: string
  decimals: number
  axis: 0 | 1
  /** Dashed red threshold lines. */
  thresholds: ThresholdMark[]
  /** Optional warning band (two thresholds) rendered as a red markArea. */
  band?: [number, number]
  /** True when danger sits on the low side of the threshold (VIXEQ/VIX). */
  dangerBelow?: boolean
}

export interface OptionCategory {
  id: 'dispersion' | 'squeeze' | 'structure' | 'flow'
  title: string
  subtitle: string
  metrics: OptionMetric[]
}

export const OPTION_CATEGORIES: OptionCategory[] = [
  {
    id: 'dispersion',
    title: '离散指标',
    subtitle: '相关性离散度与隐含相关性：衡量指数波动向个股扩散（或收敛）的程度',
    metrics: [
      {
        id: 'vixeq_vix_ratio',
        name: 'VIXEQ / VIX',
        tag: 'VIXEQ/VIX',
        unit: 'ratio',
        decimals: 2,
        axis: 0,
        dangerBelow: true,
        thresholds: [
          {
            value: 2,
            label: '< 2.00 高位断崖回落',
            explain: 'VIXEQ/VIX < 2.00：个股波动率相对指数坍缩，高位相关性溢价断崖回落，常伴随指数顶部后的去杠杆',
          },
        ],
      },
      {
        id: 'dspx',
        name: 'DSPX 隐含相关性',
        tag: 'DSPX',
        unit: 'index',
        decimals: 2,
        axis: 1,
        band: [35, 38],
        thresholds: [
          {
            value: 35,
            label: '< 35.0 触发红线',
            explain: 'DSPX < 35：隐含相关性跌破下沿，指数与个股相关性坍缩，分散交易拥挤，指数结构转为脆弱',
            below: true,
          },
          {
            value: 38,
            label: '> 38.0 恢复正常',
            explain: 'DSPX 35~38：警戒区，隐含相关性走弱但未击穿；DSPX > 38：回到正常区间',
            alert: false,
          },
        ],
      },
    ],
  },
  {
    id: 'squeeze',
    title: '波动率挤兑',
    subtitle: '波动率绝对水平与波动率的波动率：识别 Vanna 触发与流动性挤兑',
    metrics: [
      {
        id: 'vix',
        name: 'VIX',
        tag: 'VIX',
        unit: 'index',
        decimals: 2,
        axis: 0,
        thresholds: [
          {
            value: 28,
            label: '> 28.0 触发 Vanna',
            explain: 'VIX > 28.0：做市商 Vanna 敞口反转，对冲盘由买转卖，波动率进入正反馈',
          },
        ],
      },
      {
        id: 'vvix',
        name: 'VVIX',
        tag: 'VVIX',
        unit: 'index',
        decimals: 1,
        axis: 1,
        band: [110, 120],
        thresholds: [
          {
            value: 110,
            label: '110 流动性挤兑下沿',
            explain: 'VVIX 110~120：VIX 期权隐含波动率抬升，尾部对冲成本挤兑，流动性风险上沿',
          },
          {
            value: 120,
            label: '120 挤兑上沿',
            explain: 'VVIX ≥ 120：波动率的波动率失控，做市商缩表、点差走阔的极端脆弱区间',
          },
        ],
      },
    ],
  },
  {
    id: 'structure',
    title: '波动率结构性',
    subtitle: '期限结构与偏度：Backwardation、超短端反超与尾部定价',
    metrics: [
      {
        id: 'vix_vix3m_ratio',
        name: 'VIX / VIX3M',
        tag: 'VIX/VIX3M',
        unit: 'ratio',
        decimals: 3,
        axis: 0,
        thresholds: [
          {
            value: 1,
            label: '> 1.00 Backwardation',
            explain: 'VIX/VIX3M > 1.00：波动率曲线倒挂，近端恐慌高于远端，典型的危机定价结构',
          },
        ],
      },
      {
        id: 'vix9d_vix_ratio',
        name: 'VIX9D / VIX',
        tag: 'VIX9D/VIX',
        unit: 'ratio',
        decimals: 3,
        axis: 0,
        thresholds: [
          {
            value: 1,
            label: '> 1.00 超短端反超',
            explain: 'VIX9D/VIX > 1.00：9 日波动率反超 30 日，超短端事件冲击先于中期定价',
          },
        ],
      },
      {
        id: 'skew',
        name: 'CBOE SKEW 偏度指数',
        tag: 'SKEW',
        unit: 'index',
        decimals: 2,
        axis: 1,
        band: [160, 170],
        thresholds: [
          {
            value: 160,
            label: '160 警戒区下沿',
            explain: 'SKEW 160~170：尾部风险定价进入警戒区，见顶回落时切入去杠杆',
          },
          {
            value: 170,
            label: '170 警戒区上沿',
            explain: 'SKEW ≥ 170：黑天鹅保护需求极端，通常对应指数冲高后的脆弱窗口',
          },
        ],
      },
    ],
  },
  {
    id: 'flow',
    title: '期权流量（CBOE Put/Call）',
    subtitle: 'Cboe 每日 Put/Call 成交比：全市场、指数与个股三条风险扩散链',
    metrics: [
      {
        id: 'cboe_pc_total',
        name: '全市场 P/C',
        tag: '全市场 P/C',
        unit: 'ratio',
        decimals: 2,
        axis: 0,
        thresholds: [
          {
            value: 0.8,
            label: '> 0.80 2022 式个股去杠杆',
            explain: '全市场 P/C > 0.80：Put 成交占比抬升，2022 式个股去杠杆开启',
          },
        ],
      },
      {
        id: 'cboe_pc_index',
        name: '指数 P/C',
        tag: '指数 P/C',
        unit: 'ratio',
        decimals: 2,
        axis: 0,
        thresholds: [
          {
            value: 1.25,
            label: '> 1.25 全市场扩散',
            explain: '指数 P/C > 1.25：机构宏观对冲全面启动，风险由个股向全市场扩散',
          },
        ],
      },
      {
        id: 'cboe_pc_equity',
        name: '个股 P/C',
        tag: '个股 P/C',
        unit: 'ratio',
        decimals: 2,
        axis: 0,
        thresholds: [
          {
            value: 1.25,
            label: '> 1.25 站稳 全面防御',
            explain: '个股 P/C 站稳 1.25 上方：单票保护需求持续，宏观进入全面防御',
          },
        ],
      },
    ],
  },
]

export const OPTION_SERIES_IDS: string[] = OPTION_CATEGORIES.flatMap((category) =>
  category.metrics.map((metric) => metric.id),
)

export function toDatedValues(rows: SeriesPoint[] | undefined): DatedValue[] {
  if (!rows?.length) return []
  return rows
    .filter((row): row is SeriesPoint & { value: number } => row.value != null)
    .map((row) => ({ date: row.date, value: row.value }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

export function lastValue(rows: SeriesPoint[] | undefined): DatedValue | null {
  const values = toDatedValues(rows)
  return values.length ? values[values.length - 1] : null
}

/** Value `lookback` trading prints earlier (or the first print). */
export function valueBefore(rows: SeriesPoint[] | undefined, lookback: number): DatedValue | null {
  const values = toDatedValues(rows)
  if (!values.length) return null
  const idx = Math.max(0, values.length - 1 - lookback)
  return values[idx]
}

export function changePct(rows: SeriesPoint[] | undefined, lookback = 20): number | null {
  const values = toDatedValues(rows)
  if (values.length < 2) return null
  const start = values[Math.max(0, values.length - 1 - lookback)]
  const end = values[values.length - 1]
  if (!start || start.value === 0) return null
  return ((end.value - start.value) / Math.abs(start.value)) * 100
}

export function formatMetricValue(value: number | null | undefined, decimals = 2): string {
  if (value == null || Number.isNaN(value)) return '—'
  return value.toFixed(decimals)
}

export interface CheckItem {
  id: string
  title: string
  detail: string
  /** true = condition met, false = not met, null = insufficient data. */
  met: boolean | null
}

export interface Checklists {
  risk: CheckItem[]
  reset: CheckItem[]
}

/**
 * Data-driven checking lists. Thresholds come from the requirement text; Net
 * Delta / GEX / OPEX rows stay "数据不足" until a real source lands.
 */
export function buildChecklists(series: SeriesMap): Checklists {
  const latest = (id: string) => lastValue(series[id])?.value ?? null
  const prev = (id: string, lookback = 20) => valueBefore(series[id], lookback)?.value ?? null

  const equityPc = latest('cboe_pc_equity')
  const indexPc = latest('cboe_pc_index')
  const totalPc = latest('cboe_pc_total')
  const vix = latest('vix')
  const vvix = latest('vvix')
  const term = latest('vix_vix3m_ratio')
  const shortTerm = latest('vix9d_vix_ratio')
  const skew = latest('skew')
  const vixeq = latest('vixeq_vix_ratio')

  const skewPeak = series.skew?.length
    ? Math.max(...toDatedValues(series.skew).slice(-20).map((row) => row.value))
    : null
  const vixeqPrev = prev('vixeq_vix_ratio', 20)

  const risk: CheckItem[] = [
    {
      id: 'risk-total-pc',
      title: '全市场 P/C 突破 0.80（2022 式个股去杠杆）',
      detail: '全市场 Put/Call 成交比 > 0.80，个股层面开始系统性减仓',
      met: totalPc == null ? null : totalPc > 0.8,
    },
    {
      id: 'risk-index-pc',
      title: '指数 P/C 放量站稳 1.25 上方（机构全面宏观防御）',
      detail: '指数期权 Put 需求抬升，风险由个股向全市场扩散',
      met: indexPc == null ? null : indexPc > 1.25,
    },
    {
      id: 'risk-equity-pc',
      title: '个股 P/C 站稳 1.25 上方（宏观全面防御）',
      detail: '单票保护需求持续，确认防御已从指数扩散到个股',
      met: equityPc == null ? null : equityPc > 1.25,
    },
    {
      id: 'risk-vanna',
      title: 'VIX > 28 且 VIX/VIX3M > 1.00（Vanna 螺旋 + Backwardation）',
      detail: '近端波动率倒挂叠加做市商 Vanna 反转，对冲工具持续挤压',
      met: vix == null || term == null ? null : vix > 28 && term > 1,
    },
    {
      id: 'risk-skew',
      title: 'SKEW 进入 160~170 警戒区且见顶回落（切入去杠杆）',
      detail: '尾部保护定价处于警戒区，且偏度指数自高点回落',
      met:
        skew == null || skewPeak == null
          ? null
          : skew >= 160 && skew <= 170 && skew < skewPeak,
    },
    {
      id: 'risk-gex',
      title: 'SPX Dealer Gamma / Net Delta 跌破历史底线',
      detail: '需要做市商 Gamma / Net Delta 敞口数据，暂未接入',
      met: null,
    },
  ]

  const reset: CheckItem[] = [
    {
      id: 'reset-vvix',
      title: 'VVIX 回落 110 下方（尾部挤兑降温）',
      detail: '对 VIX 看涨期权的非理性抢筹退潮',
      met: vvix == null ? null : vvix < 110,
    },
    {
      id: 'reset-term',
      title: 'VIX/VIX3M 与 VIX9D/VIX 双双回落至 1.00 以下（解除 Vanna 倒挂）',
      detail: '波动率期限结构由 Backwardation 恢复至 Contango',
      met: term == null || shortTerm == null ? null : term < 1 && shortTerm < 1,
    },
    {
      id: 'reset-vix',
      title: 'VIX 回落 28 下方（Vanna 修复）',
      detail: '波动率绝对水平退潮，做市商对冲压力解除',
      met: vix == null ? null : vix < 28,
    },
    {
      id: 'reset-dispersion',
      title: 'VIXEQ/VIX 在 2.00 附近止跌企稳',
      detail: '离散交易平仓止血，收敛性下行停止（VIXEQ/VIX ≥ 2.00 且 20 日不再走低）',
      met: vixeq == null || vixeqPrev == null ? null : vixeq >= 2 && vixeq >= vixeqPrev,
    },
    {
      id: 'reset-equity-pc',
      title: '个股 P/C 回落至 1.25 下方',
      detail: '单票保护需求退潮，防御仓位开始回补',
      met: equityPc == null ? null : equityPc < 1.25,
    },
    {
      id: 'reset-opex',
      title: '月度 OPEX 交割落地，Net Delta 与 GEX 周期性重置',
      detail: '需要月度期权交割与做市商敞口数据，暂未接入',
      met: null,
    },
  ]

  return { risk, reset }
}

export function riskLevel(metrics: CheckItem[]): { level: string; tone: 'low' | 'mid' | 'high' | 'extreme' } {
  const hit = metrics.filter((item) => item.met === true).length
  if (hit >= 5) return { level: '极高', tone: 'extreme' }
  if (hit >= 3) return { level: '高', tone: 'high' }
  if (hit >= 1) return { level: '中', tone: 'mid' }
  return { level: '低', tone: 'low' }
}

export function coverageLabel(rows: SeriesPoint[] | undefined): string {
  const values = toDatedValues(rows)
  if (!values.length) return '暂无数据'
  return `${values[0].date} ~ ${values[values.length - 1].date} · ${values.length} 点`
}

export const OPTION_RANGES: { days: number; label: string }[] = [
  { days: 182, label: '6M' },
  { days: 365, label: '1Y' },
  { days: 365 * 3, label: '3Y' },
  { days: 365 * 5, label: '5Y' },
  { days: 365 * 10, label: '10Y' },
]
