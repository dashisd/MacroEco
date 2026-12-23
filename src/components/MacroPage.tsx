import type { DashboardState } from '../hooks/useDashboardData'
import { MACRO_PAGE_GROUP_IDS, MARKET_ONLY_MACRO_IDS } from '../lib/categories'
import { ETF_TICKERS } from '../lib/etf'
import { LatestReadings } from './LatestReadings'

interface Props {
  d: DashboardState
  onFocusIndicator: (id: string | null) => void
}

const EXCLUDE_IDS = [...MARKET_ONLY_MACRO_IDS, ...ETF_TICKERS]

export function MacroPage({ d, onFocusIndicator }: Props) {
  return (
    <>
      {d.error ? (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          读取 Supabase 失败：{d.error}
        </div>
      ) : null}

      <LatestReadings
        observations={d.observations}
        indicators={d.indicators}
        series={d.series}
        ohlcById={d.ohlcById}
        ohlcLoadingId={d.ohlcLoadingId}
        ensureOhlc={d.ensureOhlc}
        latestDataDate={d.latestDataDate}
        reportDate={d.reportDate}
        loading={d.loading}
        focusedId={d.focusedIndicatorId}
        onFocusIndicator={onFocusIndicator}
        includeGroupIds={MACRO_PAGE_GROUP_IDS}
        excludeIndicatorIds={EXCLUDE_IDS}
      />
    </>
  )
}
