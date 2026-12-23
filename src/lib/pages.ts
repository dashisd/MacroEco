export type AppPage = 'market' | 'macro' | 'risk' | 'arari' | 'options'

export const APP_NAV: { id: AppPage; label: string; hash: string }[] = [
  { id: 'market', label: '美国市场', hash: '#market' },
  { id: 'macro', label: '宏观数据', hash: '#macro' },
  { id: 'risk', label: '美股风险指数', hash: '#risk' },
  { id: 'arari', label: 'A股风险量化指数', hash: '#arari' },
  { id: 'options', label: '期权结构', hash: '#options' },
]

export function pageFromHash(hash: string): AppPage {
  if (hash === '#macro') return 'macro'
  if (hash === '#risk') return 'risk'
  if (hash === '#arari' || hash === '#erp') return 'arari'
  // Legacy hashes keep old bookmarks working: the retired 宏观报告 page is now
  // replaced by the CQRI 美股风险指数 page.
  if (hash === '#report') return 'risk'
  if (hash === '#options' || hash === '#usrates') return 'options'
  return 'market'
}



