import { lazy, Suspense, useEffect, useState } from 'react'
import { TopBar } from './components/TopBar'
import { MacroPage } from './components/MacroPage'
import { MarketPage } from './components/MarketPage'
// Heavy pages (ECharts options + long series) are code-split so the default
// market page does not pay for them on first load.
const CqriPage = lazy(() =>
  import('./components/CqriPage').then((m) => ({ default: m.CqriPage })),
)
const ArariPage = lazy(() =>
  import('./components/ArariPage').then((m) => ({ default: m.ArariPage })),
)
const OptionStructurePage = lazy(() =>
  import('./components/OptionStructurePage').then((m) => ({ default: m.OptionStructurePage })),
)
import { MobileNav, Sidebar } from './components/Sidebar'
import { pageFromHash, type AppPage } from './lib/pages'
import { useDashboardData } from './hooks/useDashboardData'
import { ETF_TICKERS } from './lib/etf'
import { useEtfData } from './hooks/useEtfData'
import { useArariData } from './hooks/useArariData'

export default function App() {
  const d = useDashboardData()
  const [page, setPage] = useState<AppPage>(() => pageFromHash(window.location.hash))
  const etf = useEtfData(page === 'market')
  const arari = useArariData(page === 'arari')

  useEffect(() => {
    const sync = () => {
      if (window.location.hash === '#etf') {
        const url = new URL(window.location.href)
        url.hash = 'market'
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
      } else if (window.location.hash === '#report') {
        const url = new URL(window.location.href)
        url.hash = 'risk'
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
      }
      setPage(pageFromHash(window.location.hash))
    }
    sync()
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])

  useEffect(() => {
    const label =
      page === 'macro'
        ? '宏观数据'
        : page === 'risk'
          ? '美股风险指数'
          : page === 'arari'
            ? 'A股风险量化指数'
            : page === 'options'
            ? '期权结构'
            : '市场追踪'
    document.title = `${label} · 市场监测看板`
  }, [page])

  const focusIndicator = (id: string | null) => {
    d.setFocusedIndicatorId(id)
    if (id && !d.enabledSeries.includes(id) && d.availableSeriesIds.includes(id)) {
      d.setEnabledSeries([...d.enabledSeries, id])
      d.setActivePresetId(null)
    }
  }

  const onMarket = page === 'market'
  const pageTitle = onMarket
    ? '市场追踪'
    : page === 'risk'
      ? '美股风险指数 · CQRI'
      : page === 'arari'
        ? 'A股风险量化指数'
        : page === 'options'
        ? '期权结构'
        : '宏观数据'
  const etfCountReady = !(etf.loading && etf.loadedTickers === 0)
  const statusDetail = onMarket
    ? etfCountReady
      ? `${d.indicatorCount} 指标 · ${etf.loadedTickers}/${ETF_TICKERS.length} 只 ETF`
      : `${d.indicatorCount} 指标`
    : page === 'arari'
      ? arari.source === 'supabase' ? 'A-RARI · Supabase 实时' : 'A-RARI · 静态快照'
      : null

  return (
    <div className="min-h-screen text-slate-100 lg:flex">
      <Sidebar page={page} />
      <div className="min-w-0 flex-1">
        <div className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-950/80 backdrop-blur-md">
          <MobileNav page={page} />
          <TopBar
            title={pageTitle}
            badge={page === 'options' ? '近1年' : page === 'arari' ? 'V2' : page === 'risk' ? 'V1' : '近一周'}
            indicatorCount={page === 'arari' ? arari.payload?.catalog.length ?? 0 : d.indicatorCount}
            statusDetail={statusDetail}
            loading={page === 'arari' ? arari.loading : d.loading}
            connected={d.connected}
            error={page === 'arari' ? null : d.error}
            latestDataDate={page === 'arari' ? arari.payload?.latest?.d ?? null : d.latestDataDate}
            lastSyncedAt={page === 'arari' ? arari.payload?.generatedAt ?? null : d.lastSyncedAt}
          />
        </div>

        <main className="mx-auto flex max-w-[1600px] flex-col gap-4 px-4 py-4 sm:px-6">
          <Suspense
            fallback={
              <div className="py-16 text-center text-sm text-slate-400">页面加载中…</div>
            }
          >
          {onMarket ? (
            <MarketPage d={d} etf={etf} onFocusIndicator={focusIndicator} />
          ) : page === 'risk' ? (
            <CqriPage />
          ) : page === 'arari' ? (
            <ArariPage data={arari} />
          ) : page === 'options' ? (
            <OptionStructurePage />
          ) : (
            <MacroPage d={d} onFocusIndicator={focusIndicator} />
          )}
          </Suspense>

          <footer className="pb-6 text-center text-xs text-slate-600">
            只读 anon / publishable key · 写入由日更任务使用 service role · 时区
            Asia/Shanghai
          </footer>
        </main>
      </div>
    </div>
  )
}
