import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase, supabaseConfigured } from '../lib/supabase'
import { fetchEtfPricesFor, priceLevel } from '../lib/etf'
import { fetchSeriesByIds } from '../lib/seriesRepo'
import {
  CQRI_ENGINE_VERSION,
  CQRI_ETF_TICKERS,
  CQRI_SERIES_IDS,
  computeCqri,
  type CqriResult,
  type CqriSnapshotPayload,
  type DatedValue,
  type EtfBarMap,
  type SeriesMap,
} from '../lib/cqri'
const TEN_YEARS_AGO = (() => {
  const d = new Date()
  d.setUTCFullYear(d.getUTCFullYear() - 10)
  return d.toISOString().slice(0, 10)
})()

const REQUIRED_SERIES = [...CQRI_SERIES_IDS, 'usd_jpy'] as string[]

interface CqriSnapshotRow {
  as_of: string
  engine_version: string
  payload: CqriSnapshotPayload | null
}

/** 把快照 payload 还原成完整 CqriResult（riskHistory 页面未渲染，补空数组）。 */
function reviveCqriSnapshot(payload: CqriSnapshotPayload): CqriResult {
  return {
    ...payload,
    indicators: payload.indicators.map((indicator) => ({ ...indicator, riskHistory: [] })),
  }
}

/**
 * 服务端预计算快照（supabase/migrations/011_cqri_scores.sql + scripts/cqri/compute.mjs）。
 * 返回 null 表示快照缺失或 engine_version 不一致 —— 调用方回退到浏览器内计算。
 */
async function fetchCqriSnapshot(): Promise<CqriResult | null> {
  const { data, error } = await supabase
    .from('cqri_snapshots')
    .select('as_of,engine_version,payload')
    .order('as_of', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const row = data as CqriSnapshotRow | null
  if (!row?.payload) return null
  if (row.engine_version !== CQRI_ENGINE_VERSION) return null
  return reviveCqriSnapshot(row.payload)
}

export interface CqriState {
  result: CqriResult
  loading: boolean
  error: string | null
  refresh: () => void
}

const EMPTY_RESULT = computeCqri({}, {})

export function useCqriData(): CqriState {
  const [snapshot, setSnapshot] = useState<CqriResult | null>(null)
  const [series, setSeries] = useState<SeriesMap>({})
  const [etf, setEtf] = useState<EtfBarMap>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    async function load() {
      if (!supabaseConfigured) {
        setLoading(false)
        return
      }
      setLoading(true)
      setError(null)

      // 1) 先读服务端预计算快照（迁移 011 + compute:cqri）
      try {
        const snap = await fetchCqriSnapshot()
        if (cancelled) return
        if (snap) {
          setSnapshot(snap)
          setLoading(false)
          return
        }
      } catch {
        // 快照表缺失（迁移未应用）或读取失败 → 走下面的浏览器内计算
      }
      if (cancelled) return

      // 2) 降级：原来的浏览器内计算（computeCqri 与服务端同一份实现）
      try {
        const [seriesById, etfBars] = await Promise.all([
          fetchSeriesByIds(REQUIRED_SERIES, TEN_YEARS_AGO),
          fetchEtfPricesFor([...CQRI_ETF_TICKERS], TEN_YEARS_AGO),
        ])
        if (cancelled) return
        const nextSeries: SeriesMap = {}
        for (const id of REQUIRED_SERIES) {
          const rows: DatedValue[] = (seriesById.get(id) ?? []).map((row) => ({
            date: row.date,
            value: Number(row.value),
          }))
          nextSeries[id] = rows.sort((a, b) => a.date.localeCompare(b.date))
        }
        const nextEtf: EtfBarMap = {}
        for (const bar of etfBars) {
          const close = priceLevel(bar)
          if (close == null) continue
          ;(nextEtf[bar.ticker] ??= []).push({
            date: bar.trade_date,
            close,
            volume: bar.volume,
          })
        }
        for (const ticker of Object.keys(nextEtf)) {
          nextEtf[ticker]!.sort((a, b) => a.date.localeCompare(b.date))
        }
        setSnapshot(null)
        setSeries(nextSeries)
        setEtf(nextEtf)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [tick])

  const result = useMemo(() => {
    if (snapshot) return snapshot
    if (!Object.keys(series).length) return EMPTY_RESULT
    return computeCqri(series, etf)
  }, [snapshot, series, etf])

  const refresh = useCallback(() => setTick((value) => value + 1), [])

  return { result, loading, error, refresh }
}
