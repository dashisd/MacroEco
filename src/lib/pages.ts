export type AppPage = 'market' | 'macro' | 'report'

export const APP_NAV: { id: AppPage; label: string; hash: string }[] = [
  { id: 'market', label: '美国市场', hash: '#market' },
  { id: 'macro', label: '宏观数据', hash: '#macro' },
  { id: 'report', label: '宏观报告', hash: '#report' },
]

export function pageFromHash(hash: string): AppPage {
  if (hash === '#macro') return 'macro'
  if (hash === '#report') return 'report'
  return 'market'
}
