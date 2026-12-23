import { useEffect, useMemo, useState } from 'react'
import type { DashboardState } from '../hooks/useDashboardData'
import type { useEtfData } from '../hooks/useEtfData'
import { MACRO_TOGGLE_PRESET_IDS } from '../lib/categories'
import { daysAgoIso } from '../lib/format'
import { ETF_TOGGLE_ORDER, etfPriceIndicators } from '../lib/etf'
import { latestObservationByIndicator, resolveLatestReading } from '../lib/observations'
import { seriesDisplayName } from '../types/database'
import { SeriesChart } from './SeriesChart'
import { SeriesDetailModal } from './SeriesDetailModal'
import { SeriesToggles } from './SeriesToggles'
import { MarketDataSection } from './MarketDataSection'

type EtfState = ReturnType<typeof useEtfData>

type ModalTarget = { source: 'macro' | 'etf'; id: string }

interface Props {
  d: DashboardState
  etf: EtfState
  onFocusIndicator: (id: string | null) => void
}

export function MarketPage({ d, etf, onFocusIndicator }: Props) {
  const [modal, setModal] = useState<ModalTarget | null>(null)
  const ensureOhlc = d.ensureOhlc

  useEffect(() => {
    if (modal?.source === 'macro') void ensureOhlc(modal.id)
  }, [modal, ensureOhlc])

  const visibleObs = useMemo(() => {
    const latest = latestObservationByIndicator(d.observations, {
      requireValue: true,
    })
    return new Map(latest.map((o) => [o.indicator_id, o]))
  }, [d.observations])

  const indById = useMemo(() => {
    const map = new Map(d.indicators.map((i) => [i.id, i]))
    return map
  }, [d.indicators])

  const chartIndicators = useMemo(() => {
    const seen = new Set(d.indicators.map((i) => i.id))
    const prices = etfPriceIndicators().filter((i) => !seen.has(i.id))
    return prices.length ? [...d.indicators, ...prices] : d.indicators
  }, [d.indicators])

  const chartSeries = useMemo(() => {
    const since = daysAgoIso(d.rangeDays)
    const prices = etf.closeSeries.filter((point) => point.date >= since)
    return [...d.series, ...prices]
  }, [d.series, d.rangeDays, etf.closeSeries])

  const toggleIds = useMemo(() => {
    const macro = d.availableSeriesIds.filter(
      (id) => !ETF_TOGGLE_ORDER.includes(id as (typeof ETF_TOGGLE_ORDER)[number]),
    )
    return [...macro, ...ETF_TOGGLE_ORDER]
  }, [d.availableSeriesIds])

  const macroModalId = modal?.source === 'macro' ? modal.id : null
  const macroInd = macroModalId ? indById.get(macroModalId) : null
  const macroName = macroModalId ? seriesDisplayName(macroModalId, macroInd?.name) : ''
  const macroObs = macroModalId ? visibleObs.get(macroModalId) : null
  const macroOhlc = macroModalId ? (d.ohlcById[macroModalId] ?? []) : []
  const macroOhlcLoading =
    Boolean(macroModalId) &&
    (d.ohlcLoadingId === macroModalId ||
      (macroModalId != null && d.ohlcById[macroModalId] === undefined))

  const etfCard =
    modal?.source === 'etf'
      ? etf.groups.flatMap((group) => group.cards).find((card) => card.ticker === modal.id) ?? null
      : null

  const openMacro = (id: string) => {
    if (d.availableSeriesIds.includes(id)) onFocusIndicator(id)
    setModal({ source: 'macro', id })
  }

  return (
    <>
      {d.error ? (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          读取 Supabase 失败：{d.error}
        </div>
      ) : null}
      {etf.error ? (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          读取 ETF 数据失败：{etf.error}
        </div>
      ) : null}

      <MarketDataSection
        observations={[...visibleObs.values()]}
        indicators={d.indicators}
        series={d.series}
        focusedId={d.focusedIndicatorId}
        etf={etf}
        activeId={modal?.id ?? null}
        loading={d.loading}
        onOpenMacro={openMacro}
        onOpenEtf={(ticker) => setModal({ source: 'etf', id: ticker })}
      />

      <SeriesToggles
        availableIds={toggleIds}
        enabledIds={d.enabledSeries}
        indicators={chartIndicators}
        rangeDays={d.rangeDays}
        hasTenYearData={d.hasTenYearData}
        focusedId={d.focusedIndicatorId}
        activePresetId={d.activePresetId}
        presetIds={MACRO_TOGGLE_PRESET_IDS}
        onToggle={d.toggleSeries}
        onRangeChange={d.setRangeDays}
        onFocus={d.setFocusedIndicatorId}
        onApplyPreset={d.applySeriesPreset}
      />

      <SeriesChart
        series={chartSeries}
        enabledIds={d.enabledSeries}
        indicators={chartIndicators}
        rangeDays={d.rangeDays}
        focusedId={d.focusedIndicatorId}
        loading={d.loading}
        onSeriesFocus={d.setFocusedIndicatorId}
      />

      {macroModalId ? (
        <SeriesDetailModal
          open
          onClose={() => setModal(null)}
          indicatorId={macroModalId}
          name={macroName}
          unit={macroObs?.unit || macroInd?.unit}
          ohlc={macroOhlc}
          ohlcLoading={macroOhlcLoading}
          series={d.series}
          lastValue={macroObs ? resolveLatestReading(macroObs, d.series).value : null}
        />
      ) : null}

      {etfCard ? (
        <SeriesDetailModal
          open
          onClose={() => setModal(null)}
          indicatorId={etfCard.ticker}
          name={etfCard.name}
          unit="USD"
          ohlc={etfCard.ohlc}
          ohlcLoading={etf.loading && etfCard.ohlc.length === 0}
          series={etf.closeSeries}
          lastValue={etfCard.observation.actual}
        />
      ) : null}
    </>
  )
}
