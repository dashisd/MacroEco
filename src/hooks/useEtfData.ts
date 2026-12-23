import { useEffect, useMemo, useState } from 'react'
import { daysAgoIso } from '../lib/format'
import { supabaseConfigured } from '../lib/supabase'
import {
  ETF_GROUP_ORDER,
  fetchEtfPrices,
  fetchEtfUniverse,
  latestObservation,
  mergeUniverse,
  pricesToOhlc,
  pricesToSeries,
  type EtfGroupId,
  type EtfPriceBar,
  type EtfUniverseRow,
} from '../lib/etf'
import type { OhlcBar, Observation } from '../types/database'

export interface EtfCardModel {
  ticker: string
  name: string
  groupId: EtfGroupId
  observation: Observation
  ohlc: OhlcBar[]
}

export interface EtfGroupModel {
  id: EtfGroupId
  label: string
  cards: EtfCardModel[]
}

const PRICE_LOOKBACK_DAYS = 365 * 5 + 40

/**
 * ETF price/universe loader for the 市场追踪 page.
 *
 * The page consumes `groups`, `closeSeries`, `loadedTickers`, `loading` and
 * `error` only — chart/toggle state lives in `useDashboardData`.
 */
export function useEtfData(active: boolean) {
  const [loading, setLoading] = useState(false)
  const [priceError, setPriceError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [universe, setUniverse] = useState<EtfUniverseRow[]>([])
  const [prices, setPrices] = useState<EtfPriceBar[]>([])

  useEffect(() => {
    if (!active) return
    let cancelled = false

    async function loadPrices() {
      if (!supabaseConfigured) {
        setPriceError('未配置 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY')
        setReady(true)
        setLoading(false)
        return
      }
      setLoading(true)
      setPriceError(null)
      try {
        const since = daysAgoIso(PRICE_LOOKBACK_DAYS)
        const [universeRows, priceRows] = await Promise.all([
          fetchEtfUniverse(),
          fetchEtfPrices(since),
        ])
        if (cancelled) return
        setUniverse(universeRows)
        setPrices(priceRows)
      } catch (err) {
        if (!cancelled) setPriceError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) {
          setLoading(false)
          setReady(true)
        }
      }
    }

    void loadPrices()
    return () => {
      cancelled = true
    }
  }, [active])

  const closeSeries = useMemo(() => pricesToSeries(prices), [prices])
  const ohlc = useMemo(() => pricesToOhlc(prices), [prices])

  const groups = useMemo<EtfGroupModel[]>(() => {
    const names = mergeUniverse(universe)
    const ohlcByTicker = new Map<string, OhlcBar[]>()
    for (const bar of ohlc) {
      const list = ohlcByTicker.get(bar.indicator_id) ?? []
      list.push(bar)
      ohlcByTicker.set(bar.indicator_id, list)
    }
    // One pass over prices builds the latest print for every ticker; calling
    // latestObservation(ticker, prices) per card filtered the full price table
    // once per card (O(cards × rows)).
    const lastBarByTicker = new Map<string, EtfPriceBar>()
    for (const bar of prices) {
      if (bar.close == null && bar.adj_close == null) continue
      const prev = lastBarByTicker.get(bar.ticker)
      if (!prev || bar.trade_date >= prev.trade_date) lastBarByTicker.set(bar.ticker, bar)
    }
    return ETF_GROUP_ORDER.map((group) => ({
      id: group.id,
      label: group.label,
      cards: names
        .filter((row) => row.group_id === group.id)
        .map((row) => {
          const last = lastBarByTicker.get(row.ticker)
          return {
            ticker: row.ticker,
            name: row.name,
            groupId: row.group_id,
            observation: latestObservation(row.ticker, last ? [last] : []),
            ohlc: ohlcByTicker.get(row.ticker) ?? [],
          }
        }),
    }))
  }, [universe, prices, ohlc])

  const loadedTickers = useMemo(() => {
    const ids = new Set<string>()
    for (const bar of prices) {
      if (bar.close != null || bar.adj_close != null) ids.add(bar.ticker)
    }
    return ids.size
  }, [prices])

  return {
    loading: active && (!ready || loading),
    error: priceError,
    groups,
    closeSeries,
    loadedTickers,
  }
}
