export interface TeamFlowEtf {
  code: string
  name: string
  short: string
  market: string
  color: string
}

export interface TeamFlowPoint {
  d: string
  /** 四只合计净申购规模（亿元） */
  net: number | null
  /** 净申购规模 / 沪深300流通市值，单位 bp（1bp = 0.01%） */
  bp: number | null
  /** 四只合计规模（亿元） */
  aum: number | null
  /** 四只合计规模 / 沪深300流通市值，单位 % */
  aumRatio: number | null
  csi300: number | null
  /** 沪深300流通市值（亿元） */
  mv: number | null
  /** 单只 ETF 净申购规模（亿元） */
  by: Record<string, number | null>
}

export interface TeamFlowLatestEtf {
  code: string
  name: string
  short: string
  color: string
  net: number | null
  share: number | null
  prevShare: number | null
  shareChg: number | null
  close: number | null
  aum: number | null
}

export interface TeamFlowLatest {
  d: string
  net: number | null
  bp: number | null
  pct: number | null
  aum: number | null
  aumRatio: number | null
  csi300: number | null
  mv: number | null
  net5: number | null
  net20: number | null
  by: TeamFlowLatestEtf[]
}

export interface TeamFlowPayload {
  generatedAt: string
  engineVersion: string
  coverage: { start: string | null; end: string | null }
  etfs: TeamFlowEtf[]
  history: TeamFlowPoint[]
  latest: TeamFlowLatest
  stats: { p90AbsBp: number | null; p99AbsBp: number | null; rows: number }
  conversionEvents?: Record<string, { date: string; share_ratio: number; price_date: string; price_ratio: number }[]>
  methodology: Record<string, string>
}

/** 有符号数值：正数用 +，负数用 Unicode 减号（与全站其它面板一致）。 */
export function signed(value: number | null | undefined, digits = 2, suffix = ''): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  return `${sign}${Math.abs(value).toFixed(digits)}${suffix}`
}

export function fixed(value: number | null | undefined, digits = 2, suffix = ''): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}${suffix}`
}

/** 亿元数值：绝对值 >= 1000 时改用「千亿」式省略小数，避免卡片溢出。 */
export function fmtYi(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs >= 10000) return `${(value / 10000).toFixed(2)} 万亿`
  if (abs >= 1000) return `${value.toFixed(0)} 亿`
  return `${value.toFixed(digits)} 亿`
}

export function fmtSignedYi(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  if (abs >= 1000) return `${sign}${abs.toFixed(0)} 亿`
  return `${sign}${abs.toFixed(digits)} 亿`
}

export function fmtBp(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)} bp`
}

export function fmtPct(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}%`
}
