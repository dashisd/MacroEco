import { useCallback, useEffect, useState } from 'react'
import { supabase, supabaseConfigured } from '../lib/supabase'

/** 单日双轨评分（与 scripts/arari/scoring.py 导出的 JSON 同构） */
export interface ArariPoint {
  d: string
  rai: number | null
  mfi: number | null
  rs: string
  ms: string
  rc: number | null
  mc: number | null
  /** RAI 失效模块（缺失模块 id 列表） */
  rm?: string[]
  /** MFI 失效模块 */
  mm?: string[]
  /** 当前象限 */
  q?: string
  /** 各模块当日得分（模块 id -> 0-100 或 null），用于前端维度曲线 */
  mod?: Record<string, number | null>
}

/** 单个指标的一个实际值观测点 */
export interface ArariIndicatorPoint {
  d: string
  v: number
}

/** 同一张图上叠加的对照序列（仅展示，不参与打分） */
export interface ArariIndicatorOverlay {
  indicator: string
  series: ArariIndicatorPoint[]
}

export interface ArariIndicatorMeta {
  indicator: string
  polarity: string
  available: boolean
  /** 指标原始计算值序列（非 0-100 归一化得分），近端约 2 年 */
  series: ArariIndicatorPoint[]
  /** 可选：同图叠加的对照序列（例如 沪深300 14日 / 创业板指 20日波动率） */
  overlays?: ArariIndicatorOverlay[]
}

export interface ArariModuleMeta {
  label: string
  track: 'RAI' | 'MFI'
  weight: number
  latest: number | null
  latestDate: string | null
  indicators: ArariIndicatorMeta[]
}

export interface ArariCatalogRow {
  seriesId: string
  track: string
  module: string
  label: string
  frequency: string
  coverageMode: string
  coverageStart: string | null
  source: string | null
  isProxy: boolean
  note: string | null
}

export interface ArariPayload {
  generatedAt: string
  engineVersion: string
  latest: ArariPoint | null
  history: ArariPoint[]
  modules: Record<string, ArariModuleMeta>
  catalog: ArariCatalogRow[]
}

export type ArariSource = 'supabase' | 'static'

export interface ArariState {
  payload: ArariPayload | null
  source: ArariSource
  loading: boolean
  error: string | null
  refresh: () => void
}

const STATIC_URL = `${import.meta.env.BASE_URL}data/arari-scores.json`
const PAGE = 1000
/** 指标曲线回溯窗口（自然日）：覆盖 1 年曲线 + 5D/20D 变化率所需的额外观测 */
const INDICATOR_LOOKBACK_DAYS = 430

interface RawScoreRow {
  trade_date: string
  rai: number | string | null
  mfi: number | string | null
  rai_status: string
  mfi_status: string
  rai_coverage: number | string | null
  mfi_coverage: number | string | null
  quadrant?: string | null
  rai_missing_modules?: string[] | null
  mfi_missing_modules?: string[] | null
  rai_style?: number | string | null
  rai_etf?: number | string | null
  rai_cycle?: number | string | null
  rai_national_team?: number | string | null
  rai_liquidity?: number | string | null
  mfi_leverage?: number | string | null
  mfi_divergence?: number | string | null
  mfi_crowding?: number | string | null
  mfi_tail_risk?: number | string | null
  mfi_funding_stress?: number | string | null
}

interface RawCatalogRow {
  series_id: string
  track: string
  module: string
  label: string
  frequency: string
  coverage_mode: string
  coverage_start: string | null
  source: string | null
  is_proxy: boolean | null
  coverage_note?: string | null
}

interface RawIndicatorRow {
  trade_date: string
  module: string
  indicator: string
  value: number | string | null
  polarity: string | null
}

function num(v: number | string | null): number | null {
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function mapScore(row: RawScoreRow): ArariPoint {
  const mod: Record<string, number | null> = {
    rai_style: num(row.rai_style ?? null),
    rai_etf: num(row.rai_etf ?? null),
    rai_cycle: num(row.rai_cycle ?? null),
    rai_national_team: num(row.rai_national_team ?? null),
    rai_liquidity: num(row.rai_liquidity ?? null),
    mfi_leverage: num(row.mfi_leverage ?? null),
    mfi_divergence: num(row.mfi_divergence ?? null),
    mfi_crowding: num(row.mfi_crowding ?? null),
    mfi_tail_risk: num(row.mfi_tail_risk ?? null),
    mfi_funding_stress: num(row.mfi_funding_stress ?? null),
  }
  return {
    d: row.trade_date,
    rai: num(row.rai),
    mfi: num(row.mfi),
    rs: row.rai_status,
    ms: row.mfi_status,
    rc: num(row.rai_coverage),
    mc: num(row.mfi_coverage),
    rm: row.rai_missing_modules ?? [],
    mm: row.mfi_missing_modules ?? [],
    q: row.quadrant ?? undefined,
    mod,
  }
}

async function fetchStatic(): Promise<ArariPayload | null> {
  try {
    const res = await fetch(STATIC_URL, { cache: 'no-cache' })
    if (!res.ok) return null
    const json = (await res.json()) as ArariPayload
    if (!json || !Array.isArray(json.history)) return null
    return json
  } catch {
    return null
  }
}

async function fetchSupabaseScores(): Promise<ArariPoint[] | null> {
  if (!supabaseConfigured) return null
  const rows: RawScoreRow[] = []
  for (let from = 0; ; from += PAGE) {
    const page = await supabase
      .from('arari_scores')
      .select('trade_date,rai,mfi,rai_status,mfi_status,rai_coverage,mfi_coverage,quadrant,rai_missing_modules,mfi_missing_modules,rai_style,rai_etf,rai_cycle,rai_national_team,rai_liquidity,mfi_leverage,mfi_divergence,mfi_crowding,mfi_tail_risk,mfi_funding_stress')
      .order('trade_date', { ascending: true })
      .range(from, from + PAGE - 1)
    if (page.error) throw new Error(page.error.message)
    const chunk = (page.data ?? []) as RawScoreRow[]
    rows.push(...chunk)
    if (chunk.length < PAGE) break
  }
  if (!rows.length) return null
  return rows.map(mapScore)
}

/**
 * 只拉最近约 430 个自然日的分项指标实际值。
 * 按 trade_date + module + indicator 稳定排序，避免分页时同一交易日多行被跳过或重复。
 */
async function fetchSupabaseIndicators(until: string | null): Promise<RawIndicatorRow[] | null> {
  if (!supabaseConfigured || !until) return null
  const cutoff = new Date(until + 'T00:00:00Z')
  cutoff.setUTCDate(cutoff.getUTCDate() - INDICATOR_LOOKBACK_DAYS)
  const since = cutoff.toISOString().slice(0, 10)
  const rows: RawIndicatorRow[] = []
  for (let from = 0; ; from += PAGE) {
    const page = await supabase
      .from('arari_indicator_series')
      .select('trade_date,module,indicator,value,polarity')
      .gte('trade_date', since)
      .order('trade_date', { ascending: true })
      .order('module', { ascending: true })
      .order('indicator', { ascending: true })
      .range(from, from + PAGE - 1)
    if (page.error) throw new Error(page.error.message)
    const chunk = (page.data ?? []) as RawIndicatorRow[]
    rows.push(...chunk)
    if (chunk.length < PAGE) break
  }
  return rows
}

async function fetchSupabaseCatalog(): Promise<ArariCatalogRow[] | null> {
  if (!supabaseConfigured) return null
  const page = await supabase
    .from('arari_series_catalog')
    .select('series_id,track,module,label,frequency,coverage_mode,coverage_start,source,is_proxy,coverage_note')
    .order('series_id', { ascending: true })
  if (page.error) throw new Error(page.error.message)
  const rows = (page.data ?? []) as RawCatalogRow[]
  if (!rows.length) return null
  return rows.map((row) => ({
    seriesId: row.series_id,
    track: row.track,
    module: row.module,
    label: row.label,
    frequency: row.frequency,
    coverageMode: row.coverage_mode,
    coverageStart: row.coverage_start,
    source: row.source,
    isProxy: Boolean(row.is_proxy),
    note: row.coverage_note ?? null,
  }))
}

/**
 * 把 Supabase 的 long-format 指标行合并进静态模块元数据。
 * 若数据库里某指标没有数据，则保留静态快照中的序列（通常为构建时导出的近端数据）。
 */
function mergeIndicatorSeries(
  base: Record<string, ArariModuleMeta> | undefined,
  rows: RawIndicatorRow[] | null,
): Record<string, ArariModuleMeta> {
  if (!base) return {}
  if (!rows || !rows.length) return base
  const byKey = new Map<string, ArariIndicatorPoint[]>()
  for (const row of rows) {
    const value = num(row.value)
    if (value == null) continue
    const key = `${row.module}\u0000${row.indicator}`
    const list = byKey.get(key)
    const point = { d: row.trade_date, v: value }
    if (list) list.push(point)
    else byKey.set(key, [point])
  }
  const merged: Record<string, ArariModuleMeta> = {}
  for (const [moduleKey, meta] of Object.entries(base)) {
    merged[moduleKey] = {
      ...meta,
      indicators: (meta.indicators ?? []).map((item) => {
        const series = byKey.get(`${moduleKey}\u0000${item.indicator}`)
        const merged: ArariIndicatorMeta =
          series && series.length
            ? { ...item, available: true, series }
            : { ...item, series: item.series ?? [] }
        if (!item.overlays?.length) return merged
        return {
          ...merged,
          overlays: item.overlays.map((ov) => {
            const overlaySeries = byKey.get(`${moduleKey}\u0000${ov.indicator}`)
            return overlaySeries && overlaySeries.length ? { ...ov, series: overlaySeries } : ov
          }),
        }
      }),
    }
  }
  return merged
}

export function useArariData(enabled = true): ArariState {
  const [payload, setPayload] = useState<ArariPayload | null>(null)
  const [source, setSource] = useState<ArariSource>('static')
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      // 静态快照作为基线，保证 Supabase 未迁移 / 断网时页面仍可用
      const base = await fetchStatic()
      if (cancelled) return

      let next = base
      let nextSource: ArariSource = 'static'
      let liveError: string | null = null

      if (supabaseConfigured) {
        try {
          const [scores, catalog] = await Promise.all([
            fetchSupabaseScores(),
            fetchSupabaseCatalog(),
          ])
          if (scores && scores.length) {
            const latest = scores[scores.length - 1] ?? null
            let indicatorRows: RawIndicatorRow[] | null = null
            try {
              indicatorRows = await fetchSupabaseIndicators(latest?.d ?? null)
            } catch (err) {
              // 指标序列表尚未迁移时，评分仍可用；分项曲线回退静态快照
              liveError = err instanceof Error ? err.message : String(err)
            }
            next = {
              generatedAt: base?.generatedAt ?? '',
              engineVersion: base?.engineVersion ?? 'arari-2.0.0',
              latest,
              history: scores,
              modules: mergeIndicatorSeries(base?.modules, indicatorRows),
              catalog: catalog ?? base?.catalog ?? [],
            }
            nextSource = 'supabase'
          } else if (catalog && base) {
            next = { ...base, catalog }
          }
        } catch (err) {
          liveError = err instanceof Error ? err.message : String(err)
        }
      }

      if (cancelled) return
      if (!next) {
        setError(liveError ?? 'A-RARI 数据源不可用（静态快照缺失且 Supabase 未就绪）')
      } else {
        setPayload(next)
        setSource(nextSource)
        if (liveError) {
          const missingTable = /Could not find the table|schema cache|does not exist|arari_indicator_series/i.test(liveError)
          const friendly = missingTable
            ? '分项指标序列表尚未迁移，当前分项曲线使用静态快照（执行 010_arari_indicator_series.sql 后自动切换）'
            : `${liveError}（分项曲线已回退静态快照）`
          setError(friendly)
        }
      }
      setLoading(false)
    }
    load()
    return () => {
      cancelled = true
    }
  }, [tick, enabled])

  const refresh = useCallback(() => setTick((v) => v + 1), [])
  return { payload, source, loading, error, refresh }
}
