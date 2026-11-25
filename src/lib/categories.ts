import { EMERGING_MARKET_IDS } from '../types/database'
import { ETF_CATALOG, ETF_GROUP_ORDER, type EtfGroupId } from './etf'

const ETF_GROUP_PRESET_IDS: Record<EtfGroupId, string> = {
  broad: 'etf_broad',
  sector: 'etf_sector',
  credit_rates: 'etf_credit',
  style_theme: 'etf_style',
}

const ETF_GROUP_PRESETS = ETF_GROUP_ORDER.map((group) => ({
  id: ETF_GROUP_PRESET_IDS[group.id],
  label: group.label,
  ids: ETF_CATALOG.filter((entry) => entry.group_id === group.id).map((entry) => entry.ticker),
}))

/** Chart series category presets (indicator ids). */
export const SERIES_PRESETS: { id: string; label: string; ids: string[] }[] = [
  {
    id: 'rates',
    label: '国债',
    ids: [
      'dgs3m',
      'dgs1',
      'dgs2',
      'dgs10',
      'dgs30',
      't1y3m',
      't2y1y',
      't10y2y',
      't30y10y',
      'dfii5',
      'dfii10',
      'acmtp10',
    ],
  },
  {
    id: 'bei',
    label: '通胀预期',
    ids: ['t5yie', 't10yie'],
  },
  {
    id: 'pce_cpi',
    label: 'PCE·CPI相关序列',
    ids: ['cpi_yoy', 'cpi_core_yoy', 'pce_yoy', 'pce_core_yoy'],
  },
  {
    id: 'vol',
    label: '波动三件套',
    ids: ['vix', 'vixeq', 'vixeq_vix_ratio'],
  },
  {
    id: 'credit',
    label: '信用',
    ids: ['hy_oas', 'ig_oas', 'hy_ig'],
  },
  {
    id: 'liquidity',
    label: '流动性',
    ids: ['sofr', 'effr', 'iorb', 'sofr_iorb', 'sofr_effr'],
  },
  {
    id: 'market',
    label: '市场',
    ids: ['sp500', 'nasdaq', 'dji', 'wti', 'brent', 'gold_comex', 'btc'],
  },
  ...ETF_GROUP_PRESETS,
  {
    id: 'all',
    label: '全部',
    ids: [], // special: use all available
  },
]

/** Home-chart categories. ETF group buttons select single-ticker prices. */
export const MACRO_TOGGLE_PRESET_IDS = [
  'rates',
  'bei',
  'pce_cpi',
  'vol',
  'credit',
  'liquidity',
  'market',
  'etf_broad',
  'etf_sector',
  'etf_credit',
  'etf_style',
  'all',
]

/** Groups that use sparkline cards and 4-per-row layout. */
export const READING_CHART_GROUP_IDS = new Set(['rates', 'market', 'vol', 'liquidity'])

/** Preferred indicator order within a reading group. */
export const READING_ITEM_ORDER: Record<string, string[]> = {
  rates: [
    'dgs3m',
    'dgs1',
    'dgs2',
    'dgs10',
    'dgs30',
    't1y3m',
    't2y1y',
    't10y2y',
    't30y10y',
    'dfii5',
    'dfii10',
    'acmtp10',
  ],
  market: ['sp500', 'nasdaq', 'dji', 'wti', 'brent', 'gold_comex', 'btc'],
  vol: ['vix', 'vixeq', 'vixeq_vix_ratio'],
  inflation: [
    'pce_core_yoy',
    'pce_yoy',
    'cpi_core_yoy',
    'cpi_yoy',
    't10yie',
    't5yie',
    'pce_mom',
    'pce_core_mom',
    'cpi_mom',
  ],
  labor: [
    'unrate',
    'initial_claims',
    'payems_chg',
    'adp_private',
    'productivity_nfb_qoq_saar',
    'unit_labor_costs_nfb_qoq_saar',
    'jolts_openings',
    'jolts_rate',
    'ahe_yoy',
    'payems',
  ],
  fed: [
    'fed_funds_target_upper',
    'fed_funds_target_lower',
    'sofr',
    'effr',
    'iorb',
    'sofr_iorb',
    'sofr_effr',
    'tga',
    'wdtgal',
    'wresbal',
    'walcl',
    'on_rrp',
    'tga_close',
  ],
  liquidity: ['sofr', 'effr', 'iorb', 'sofr_iorb', 'sofr_effr'],
  credit: [
    'hy_oas',
    'ig_oas',
    'hy_ig',
    'cds_crwv_5y',
    'cds_meta_5y',
    'cds_googl_5y',
    'cds_nvda_5y',
  ],
}

/** Latest-readings panel groups (display order). v2.1: 国债 → 市场 → 波动 first. */
export const READING_GROUPS: {
  id: string
  label: string
  match: (indicatorId: string, category: string | null) => boolean
}[] = [
  {
    id: 'rates',
    label: '国债',
    match: (id, cat) =>
      [
        'dgs3m',
        'dgs1',
        'dgs2',
        'dgs10',
        'dgs30',
        't1y3m',
        't2y1y',
        't10y2y',
        't30y10y',
        'dfii5',
        'dfii10',
        'acmtp10',
      ].includes(id) ||
      cat === 'rates',
  },
  {
    id: 'market',
    label: '市场',
    match: (id, cat) =>
      ['sp500', 'nasdaq', 'dji', 'wti', 'brent', 'gold_comex', 'btc'].includes(id) ||
      cat === 'market',
  },
  {
    id: 'vol',
    label: '波动',
    match: (id, cat) =>
      ['vix', 'vixeq', 'vixeq_vix_ratio'].includes(id) || (cat === 'vol' && id !== 'dspx'),
  },
  {
    id: 'inflation',
    label: 'PCE/CPI',
    match: (id, cat) =>
      ['cpi_yoy', 'cpi_core_yoy', 'pce_yoy', 'pce_core_yoy', 't5yie', 't10yie'].includes(id) ||
      cat === 'inflation',
  },
  {
    id: 'labor',
    label: '就业',
    match: (id, cat) => ['unrate', 'payems'].includes(id) || cat === 'labor',
  },
  {
    id: 'fed',
    label: 'Fed&流动性',
    match: (id, cat) =>
      [
        'fed_funds_target_lower',
        'fed_funds_target_upper',
        'fomc_dissent_note',
        'fomc_vote',
        'tga',
        'wdtgal',
        'wresbal',
        'tga_close',
        'walcl',
        'on_rrp',
      ].includes(id) ||
      cat === 'fed' ||
      cat === 'liquidity',
  },
  {
    id: 'credit',
    label: '信用',
    match: (id, cat) =>
      [
        'hy_oas',
        'ig_oas',
        'hy_ig',
        'cds_meta_5y',
        'cds_googl_5y',
        'cds_nvda_5y',
        'cds_crwv_5y',
      ].includes(id) || cat === 'credit',
  },
]

/**
 * Market-only macro ids. These stay on 市场追踪 and are excluded from 宏观数据
 * to avoid duplicating indices, commodities, volatility and emerging markets.
 * Rates and credit are deliberately not here: they appear on both surfaces.
 */
export const MARKET_ONLY_MACRO_IDS = [
  'sp500',
  'nasdaq',
  'dji',
  'wti',
  'brent',
  'gold_comex',
  'btc',
  'vix',
  'vixeq',
  'vixeq_vix_ratio',
  ...EMERGING_MARKET_IDS,
] as const

/** Latest-readings groups shown on 宏观数据. */
export const MACRO_PAGE_GROUP_IDS = ['rates', 'inflation', 'labor', 'fed', 'credit'] as const

/** Parse leading 【类别】 tag from note text. */
export function parseCategoryTag(text: string): { tag: string | null; body: string } {
  const m = text.match(/^【([^】]+)】\s*/)
  if (!m) return { tag: null, body: text }
  return { tag: m[1], body: text.slice(m[0].length) }
}

/** Preferred order for note category tags when grouping marginal notes. */
export const NOTE_TAG_ORDER = [
  '摘要',
  '混合反馈',
  'Fed&流动性',
  'Fed',
  '国债',
  '国债利差',
  'PCE',
  'CPI',
  '核心 CPI',
  '就业',
  '失业率',
  '政治→风险',
  '波动',
  '市场结构',
  '市场',
  'VIXEQ',
  'DSPX',
  '增长辅助',
  'QRA',
  '流动性',
  '信用',
  '缺口',
  '待发日历',
]
