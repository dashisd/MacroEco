export type ArariTrack = 'RAI' | 'MFI'

export interface ArariDimension {
  id: string
  track: ArariTrack
  label: string
  weight: number
  summary: string
  indicators: string[]
  availability: string
}

export interface ArariQuadrant {
  id: string
  label: string
  tone: 'red' | 'green' | 'slate' | 'orange' | 'cyan'
  raiMin: number | null
  raiMax: number | null
  mfiMin: number | null
  mfiMax: number | null
  description: string
  action: string
}

export const RAI_DIMENSIONS: ArariDimension[] = [
  {
    id: 'style',
    track: 'RAI',
    label: '策略风格与风险赔率',
    weight: 30,
    summary: '成长/红利剪刀差、微盘应力与股权风险溢价',
    indicators: [
      '创业板指相对中证红利 20 日超额收益 Z-score',
      '中证2000 20 日波动率',
      '沪深300 PE-TTM 隐含盈利收益率 − 10Y 国债收益率',
    ],
    availability: '指数日线 2010 起；中证2000 自 2013-12-31 起；ERP 依赖估值与国债序列',
  },
  {
    id: 'etf',
    track: 'RAI',
    label: '机构与行业 ETF 轮动',
    weight: 25,
    summary: '行业 ETF 净份额扩张、逆向背离、防御 ETF 与两融强度',
    indicators: [
      '核心行业 ETF 5 日净份额扩张率',
      '核心 ETF 5 日份额变化与指数涨跌 Rank IC',
      '防御 ETF（红利 / 银行 / 低波）5 日净申购广度（5 只篮子）',
      '两融 5 日净买入额 / 全 A 成交额',
    ],
    availability: '沪市官方份额可回溯至 2012-01-04；深市按接入日 2026-12-16 起自建，此前 NA',
  },
  {
    id: 'cycle',
    track: 'RAI',
    label: '行业周期与宏观边际',
    weight: 20,
    summary: '信用活化、汇率利率约束、四条产业链景气与行业扩散',
    indicators: [
      'M1 − M2 剪刀差二阶变化 + 社融企业中长贷同比边际',
      'USD/CNH 20 日动量 + 中美 10Y 利差变化',
      '上游资源 / 中游制造 / 下游消费 / 地产金融四条产业链',
      '申万一级行业收盘站上 MA20 占比',
    ],
    availability: '宏观月频 2010 起；部分中观价格以公开可得代理序列标注',
  },
  {
    id: 'national-team',
    track: 'RAI',
    label: '“国家队”与托底指纹',
    weight: 15,
    summary: '四只沪深300ETF 净申购规模与沪深300流通市值占比观察',
    indicators: [],
    availability: '四只沪深300ETF 净申购自 2016-12-21 起可得（159919 深市份额 2016-12-20 起）；独立观察，不参与评分',
  },
  {
    id: 'liquidity',
    track: 'RAI',
    label: '政策与流动性指引',
    weight: 10,
    summary: '短端资金利率偏离与公开市场净投放；政策 NLP 按确认不纳入 V1',
    indicators: [
      '5 日 DR007 均值 − 过去 20 日中位数',
      'OMO 5 日净投放 / 回笼强度',
      '国常会 / 央行例会文本评分：V1 不纳入',
    ],
    availability: 'FDR007 自 2017-05-31 起发布，前置 NA；OMO 免费源不可得，V1 记 NA',
  },
]

export const MFI_DIMENSIONS: ArariDimension[] = [
  {
    id: 'leverage',
    track: 'MFI',
    label: '杠杆拥挤风险',
    weight: 25,
    summary: '融资余额水位、流通市值占比与追高加速度',
    indicators: ['融资余额 / A 股流通市值（252 日分位）', '融资余额 5 日 / 20 日加速度'],
    availability: '沪深两融与流通市值自 2010-03-31 起，T+1 更新',
  },
  {
    id: 'divergence',
    track: 'MFI',
    label: '市场内部背离（含托底失真）',
    weight: 25,
    summary: '指数涨幅与全市场 MA60 广度差值、国家队托底频次',
    indicators: [
      '沪深300 20 日涨幅 − 全市场 MA60 广度变化',
      '国家队托底频次与权重背离度',
    ],
    availability: '全市场 MA60 广度需逐日全 A 行情；历史回溯成本较高',
  },
  {
    id: 'crowding',
    track: 'MFI',
    label: '资金集中与抱团拥挤',
    weight: 20,
    summary: '行业成交额 CR5 与核心 ETF 份额扩张 HHI',
    indicators: ['申万一级行业成交额 TOP5 集中度', '核心主题 / 行业 ETF 份额扩张 HHI'],
    availability: '行业成交额日频可用；ETF 份额历史受成立日与披露口径限制',
  },
  {
    id: 'tail-risk',
    track: 'MFI',
    label: '波动与尾部回撤',
    weight: 20,
    summary: '中证全指 / 中证2000 实现波动、最大回撤与下行波动',
    indicators: ['中证全指 / 中证2000 20 日实现波动率', '20 日最大回撤与下行波动率'],
    availability: '中证全指 2010 起；中证2000 自 2013-12-31 起，前置 NA',
  },
  {
    id: 'funding-stress',
    track: 'MFI',
    label: '短端流动性压力',
    weight: 10,
    summary: 'DR007 偏离与全 A 成交额连续萎缩',
    indicators: ['DR007 高于 20 日中枢的幅度', '全 A 成交额连续萎缩天数'],
    availability: 'DR007 自 2017-05-31；全 A 成交额自 2026-12-16 接入日起累积，前置 NA',
  },
]

export const ARARI_QUADRANTS: ArariQuadrant[] = [
  {
    id: 'red',
    label: '红色预警 · 亢奋过热 / 拥挤背离',
    tone: 'red',
    raiMin: 75,
    raiMax: null,
    mfiMin: 65,
    mfiMax: null,
    description: '两融与成交火热，但资金集中于少数赛道或依赖权重股拉升。',
    action: '逐步兑现高 Beta 拥挤品种，降杠杆，防范动量崩溃。',
  },
  {
    id: 'best',
    label: '最佳窗口 · 健康主升 / 全面扩散',
    tone: 'green',
    raiMin: 60,
    raiMax: 75,
    mfiMin: null,
    mfiMax: 45,
    description: '行业扩散率高，成长与周期共振，ETF 份额广泛净申购。',
    action: '积极做多高景气成长与顺周期弹性主线。',
  },
  {
    id: 'range',
    label: '震荡分化 · 存量博弈 / 电风扇轮动',
    tone: 'slate',
    raiMin: 40,
    raiMax: 60,
    mfiMin: 40,
    mfiMax: 60,
    description: '宏观平淡，风格快速切换，无明显系统性风险也缺乏全面主线。',
    action: '红利低波 + 低拥挤景气反转的哑铃配置。',
  },
  {
    id: 'release',
    label: '风险释放 · 恐慌杀跌 / 流动性踩踏',
    tone: 'orange',
    raiMin: null,
    raiMax: 30,
    mfiMin: 65,
    mfiMax: null,
    description: '微盘与高杠杆板块出清，内部广度极差，托底干预频繁。',
    action: '严控仓位与回撤，等待 MFI 见顶拐头再行动。',
  },
  {
    id: 'pocket',
    label: '左侧黄金坑 · 风险出清 / 逆向布局',
    tone: 'cyan',
    raiMin: null,
    raiMax: 30,
    mfiMin: null,
    mfiMax: 45,
    description: '波动率回落，杠杆出清，ERP 处历史高位并出现承接共振。',
    action: '分批左侧布局核心宽基与超跌龙头。',
  },
]

function inBand(value: number, min: number | null, max: number | null, mode: 'min' | 'max' | 'range'): boolean {
  if (mode === 'min') return min == null || value > min
  if (mode === 'max') return max == null || value < max
  return (min == null || value >= min) && (max == null || value <= max)
}

export function classifyArariQuadrant(rai: number, mfi: number): ArariQuadrant | null {
  for (const quadrant of ARARI_QUADRANTS) {
    const raiMode = quadrant.raiMin == null ? 'max' : quadrant.raiMax == null ? 'min' : 'range'
    const mfiMode = quadrant.mfiMin == null ? 'max' : quadrant.mfiMax == null ? 'min' : 'range'
    if (inBand(rai, quadrant.raiMin, quadrant.raiMax, raiMode) && inBand(mfi, quadrant.mfiMin, quadrant.mfiMax, mfiMode)) {
      return quadrant
    }
  }
  return null
}

export const ARARI_TONE_CLASS: Record<ArariQuadrant['tone'], { border: string; bg: string; text: string }> = {
  red: { border: 'border-rose-500/45', bg: 'bg-rose-500/10', text: 'text-rose-200' },
  green: { border: 'border-emerald-500/40', bg: 'bg-emerald-500/10', text: 'text-emerald-200' },
  slate: { border: 'border-slate-700', bg: 'bg-slate-800/50', text: 'text-slate-200' },
  orange: { border: 'border-orange-500/40', bg: 'bg-orange-500/10', text: 'text-orange-200' },
  cyan: { border: 'border-cyan-500/40', bg: 'bg-cyan-500/10', text: 'text-cyan-200' },
}
