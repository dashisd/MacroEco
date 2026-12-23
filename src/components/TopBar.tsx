import { formatShanghai } from '../lib/format'
import { useTheme } from '../lib/theme'

interface Props {
  title: string
  indicatorCount: number
  statusDetail?: string | null
  loading: boolean
  connected: boolean
  error: string | null
  /** Latest business date present in the database; shown as 数据截至. */
  latestDataDate: string | null
  /** Freshest observation write time; shown as 最近同步. */
  lastSyncedAt: string | null
  badge?: string
}

export function TopBar({
  title,
  indicatorCount,
  statusDetail,
  loading,
  connected,
  error,
  latestDataDate,
  lastSyncedAt,
  badge = '近一周',
}: Props) {
  return (
    <header>
      <div className="mx-auto flex max-w-[1600px] flex-col gap-3 px-4 py-3 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-[20px] font-semibold tracking-tight text-slate-50 sm:text-[22px]">
              {title}
            </h1>
            <span className="rounded-full bg-cyan-500/20 px-2.5 py-0.5 text-xs font-medium text-cyan-200 ring-1 ring-cyan-400/40">
              {badge}
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            数据截至{' '}
            <span className="font-medium text-cyan-300/90">{latestDataDate ?? '—'}</span>
            {' · '}最近同步{' '}
            <span className="text-slate-500">{formatShanghai(lastSyncedAt)}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <StatusChip
            loading={loading}
            connected={connected}
            error={error}
            indicatorCount={indicatorCount}
            statusDetail={statusDetail}
          />
          <ThemeToggle />
        </div>
      </div>
    </header>
  )
}

function StatusChip({
  loading,
  connected,
  error,
  indicatorCount,
  statusDetail,
}: {
  loading: boolean
  connected: boolean
  error: string | null
  indicatorCount: number
  statusDetail?: string | null
}) {
  if (loading) {
    return (
      <span className="rounded-full bg-slate-800 px-2.5 py-1 text-xs text-slate-300">
        加载中…
      </span>
    )
  }
  if (error) {
    return (
      <span
        className="max-w-[220px] truncate rounded-full bg-rose-500/15 px-2.5 py-1 text-xs text-rose-300"
        title={error}
      >
        连接失败
      </span>
    )
  }
  if (connected) {
    return (
      <span className="rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs text-emerald-300">
        Supabase OK · {statusDetail ?? `${indicatorCount} 指标`}
      </span>
    )
  }
  return (
    <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs text-amber-300">
      未配置
    </span>
  )
}

/** 白天 / 黑夜切换：浅色与深色两套底色。 */
function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const isLight = theme === 'light'
  const label = isLight ? '切换到深色模式' : '切换到浅色模式'
  return (
    <button
      type="button"
      onClick={toggleTheme}
      title={label}
      aria-label={label}
      aria-pressed={isLight}
      className="flex h-8 w-8 items-center justify-center rounded-full border border-slate-700 bg-slate-900/60 text-slate-300 transition hover:border-slate-500 hover:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
    >
      {isLight ? <MoonIcon /> : <SunIcon />}
    </button>
  )
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  )
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  )
}
