/** Format an ISO timestamp into Asia/Shanghai display. */
export function formatShanghai(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return (
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d) + ' Asia/Shanghai'
  )
}

export function daysAgoIso(days: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/** Ten-year history window used by the series range switcher. */
export const TEN_YEAR_RANGE_DAYS = 365 * 10

const SERIES_RANGE_TITLES: Record<number, string> = {
  30: '近1月',
  90: '近3月',
  180: '近6月',
  365: '近1年',
  [365 * 5]: '近5年',
  [TEN_YEAR_RANGE_DAYS]: '近10年',
}

/** Human label for a range length, e.g. 3650 -> 近10年. */
export function seriesRangeTitle(days: number): string {
  return SERIES_RANGE_TITLES[days] ?? `近${days}天`
}
