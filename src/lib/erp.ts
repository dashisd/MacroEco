export type ErpStatus = 'high' | 'neutral' | 'low' | 'warmup'

export interface ErpPoint {
  d: string
  erp: number | null
  ey: number | null
  rf: number | null
  ema: number | null
  sd: number | null
  z: number | null
  pct: number | null
  status: ErpStatus
  roe_median?: number | null
  pb?: number | null
  pe?: number | null
  px?: number | null
}

export interface ErpIndex {
  id: string
  code: string
  name: string
  en: string
  style: string
  proxy: string
  window: number
  windowLabel: string
  latest: ErpPoint
  history: ErpPoint[]
}

export interface ErpMethodology {
  csi300: string
  csi500: string
  zscore: string
  windows: string
  dataNotes: string[]
}

export interface ErpSource {
  name: string
  what: string
  url: string
}

export interface ErpPayload {
  generatedAt: string
  engineVersion: string
  methodology: ErpMethodology
  indices: ErpIndex[]
  sources: ErpSource[]
}

export const ERP_STATUS_META: Record<ErpStatus, { label: string; short: string; cls: string; dot: string }> = {
  high: {
    label: '高赔率观察池',
    short: '高赔率',
    cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200',
    dot: 'bg-emerald-400',
  },
  neutral: {
    label: '中性区',
    short: '中性',
    cls: 'border-slate-500/40 bg-slate-500/10 text-slate-300',
    dot: 'bg-slate-400',
  },
  low: {
    label: '低赔率预警池',
    short: '低赔率',
    cls: 'border-rose-400/40 bg-rose-400/10 text-rose-200',
    dot: 'bg-rose-400',
  },
  warmup: {
    label: '样本预热中',
    short: '预热',
    cls: 'border-amber-400/30 bg-amber-400/5 text-amber-200/80',
    dot: 'bg-amber-400',
  },
}

export const ERP_INDEX_COLORS: Record<string, string> = {
  csi300: '#22d3ee',
  csi500: '#a78bfa',
}

export type TriggerHorizon = 20 | 60 | 250

export interface TriggerStat {
  status: 'high' | 'low'
  episodes: number
  horizons: Record<TriggerHorizon, { count: number; winRate: number | null; avgReturn: number | null }>
}

/** First day of each consecutive high/low run, then forward return from that day's close. */
export function buildTriggerStats(index: ErpIndex): TriggerStat[] {
  const history = index.history
  const ret = (start: number, lag: number): number | null => {
    const a = history[start]?.px
    const b = history[start + lag]?.px
    if (a == null || b == null || a <= 0) return null
    return ((b - a) / a) * 100
  }
  return (['high', 'low'] as const).map((status) => {
    const starts: number[] = []
    for (let i = 0; i < history.length; i += 1) {
      if (history[i].status === status && history[i - 1]?.status !== status) starts.push(i)
    }
    const horizons = ([20, 60, 250] as const).reduce(
      (acc, lag) => {
        const values = starts.map((i) => ret(i, lag)).filter((v): v is number => v != null)
        const wins = status === 'high' ? values.filter((v) => v > 0).length : values.filter((v) => v < 0).length
        acc[lag] = {
          count: values.length,
          winRate: values.length ? (wins / values.length) * 100 : null,
          avgReturn: values.length ? values.reduce((s, v) => s + v, 0) / values.length : null,
        }
        return acc
      },
      {} as TriggerStat['horizons'],
    )
    return { status, episodes: starts.length, horizons }
  })
}
