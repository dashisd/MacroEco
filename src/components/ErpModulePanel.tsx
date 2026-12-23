import { useEffect, useMemo, useState } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import {
  ERP_INDEX_COLORS,
  ERP_STATUS_META,
  buildTriggerStats,
  type ErpIndex,
  type ErpMethodology,
  type TriggerHorizon,
} from '../lib/erp'
import { useErpData } from '../hooks/useErpData'

const AXIS = {
  axisLine: { show: false },
  axisTick: { show: false },
  axisLabel: { color: '#64748b', fontSize: 9 },
  splitLine: { lineStyle: { color: '#1e293b' } },
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  return v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(digits)}%`
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  return v == null || !Number.isFinite(v) ? '—' : v.toFixed(digits)
}

function fmtZ(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}`
}

function buildErpOption(index: ErpIndex, color: string): EChartsOption {
  return {
    animation: false,
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#0f172a',
      borderColor: '#334155',
      textStyle: { color: '#e2e8f0', fontSize: 10 },
      valueFormatter: (value) => (value == null ? '—' : `${Number(value).toFixed(2)}%`),
    },
    legend: {
      top: 2,
      right: 4,
      itemWidth: 11,
      itemHeight: 6,
      textStyle: { color: '#94a3b8', fontSize: 9 },
      data: ['ERP', 'EMA500'],
    },
    grid: { left: 42, right: 10, top: 28, bottom: 38 },
    xAxis: {
      type: 'category',
      data: index.history.map((p) => p.d),
      boundaryGap: false,
      ...AXIS,
      axisLabel: { ...AXIS.axisLabel, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      scale: true,
      ...AXIS,
      axisLabel: { ...AXIS.axisLabel, formatter: (v: unknown) => `${Number(v).toFixed(1)}%` },
    },
    dataZoom: [
      { type: 'inside', start: 68, end: 100 },
      {
        type: 'slider',
        height: 12,
        bottom: 6,
        borderColor: '#1e293b',
        backgroundColor: '#0b1220',
        fillerColor: 'rgba(34,211,238,0.12)',
        handleStyle: { color: '#22d3ee', borderColor: '#22d3ee' },
        textStyle: { color: '#64748b', fontSize: 8 },
      },
    ],
    series: [
      {
        name: 'ERP',
        type: 'line',
        data: index.history.map((p) => p.erp),
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1.7, color },
        itemStyle: { color },
        areaStyle: { color: `${color}1c` },
      },
      {
        name: 'EMA500',
        type: 'line',
        data: index.history.map((p) => p.ema),
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1, color: '#94a3b8', type: 'dashed', opacity: 0.85 },
        itemStyle: { color: '#94a3b8' },
      },
    ],
  }
}

function buildZOption(index: ErpIndex): EChartsOption {
  const zs = index.history.map((p) => p.z).filter((v): v is number => v != null && Number.isFinite(v))
  const zMin = zs.length ? Math.floor(Math.min(...zs) * 2 - 1) / 2 : -4
  const zMax = zs.length ? Math.ceil(Math.max(...zs) * 2 + 1) / 2 : 4
  return {
    animation: false,
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#0f172a',
      borderColor: '#334155',
      textStyle: { color: '#e2e8f0', fontSize: 10 },
      valueFormatter: (value) =>
        value == null ? '—' : `${Number(value) > 0 ? '+' : ''}${Number(value).toFixed(2)}σ`,
    },
    grid: { left: 42, right: 10, top: 16, bottom: 38 },
    xAxis: {
      type: 'category',
      data: index.history.map((p) => p.d),
      boundaryGap: false,
      ...AXIS,
      axisLabel: { ...AXIS.axisLabel, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min: zMin,
      max: zMax,
      ...AXIS,
      axisLabel: {
        ...AXIS.axisLabel,
        formatter: (v: unknown) => `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(1)}σ`,
      },
    },
    visualMap: {
      show: false,
      seriesIndex: 0,
      dimension: 1,
      pieces: [
        { gt: 1.5, color: '#34d399' },
        { gte: -1.5, lte: 1.5, color: '#94a3b8' },
        { lt: -1.5, color: '#fb7185' },
      ],
      outOfRange: { color: '#64748b' },
    },
    dataZoom: [
      { type: 'inside', start: 68, end: 100 },
      {
        type: 'slider',
        height: 12,
        bottom: 6,
        borderColor: '#1e293b',
        backgroundColor: '#0b1220',
        fillerColor: 'rgba(148,163,184,0.12)',
        handleStyle: { color: '#94a3b8', borderColor: '#94a3b8' },
        textStyle: { color: '#64748b', fontSize: 8 },
      },
    ],
    series: [
      {
        name: 'ERP Z-Score',
        type: 'line',
        data: index.history.map((p) => p.z),
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1.5, color: '#94a3b8' },
        markLine: {
          silent: true,
          symbol: 'none',
          label: { show: true, position: 'insideEndTop', color: '#94a3b8', fontSize: 9 },
          lineStyle: { color: '#94a3b8', type: 'dashed', width: 1, opacity: 0.8 },
          data: [{ yAxis: 1.5 }, { yAxis: -1.5 }],
        },
        markArea: {
          silent: true,
          itemStyle: { color: 'rgba(52,211,153,0.06)' },
          data: [[{ yAxis: 1.5 }, { yAxis: zMax }]],
        },
      },
      {
        name: '低赔率区间',
        type: 'line',
        data: [],
        markArea: {
          silent: true,
          itemStyle: { color: 'rgba(251,113,133,0.06)' },
          data: [[{ yAxis: zMin }, { yAxis: -1.5 }]],
        },
      },
    ],
  }
}

function MiniKpi({ label, value, hint, color }: { label: string; value: string; hint?: string; color?: string }) {
  return (
    <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 px-2.5 py-2">
      <div className="text-[9px] text-slate-500">{label}</div>
      <div className="mt-0.5 text-base font-semibold tabular-nums" style={{ color: color ?? 'var(--color-slate-200)' }}>
        {value}
      </div>
      {hint ? <div className="mt-0.5 truncate text-[9px] text-slate-600">{hint}</div> : null}
    </div>
  )
}

function TriggerStats({ index }: { index: ErpIndex }) {
  const stats = useMemo(() => buildTriggerStats(index), [index])
  const horizons: TriggerHorizon[] = [20, 60, 250]
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[460px] text-left text-[10px]">
        <thead>
          <tr className="border-b border-slate-800 text-[9px] text-slate-500">
            <th className="py-1.5 font-medium">触发类型</th>
            <th className="py-1.5 font-medium">次数</th>
            {horizons.map((h) => (
              <th key={h} className="py-1.5 font-medium">后 {h} 日 · 胜率 / 均收益</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {stats.map((s) => {
            const meta = ERP_STATUS_META[s.status]
            return (
              <tr key={s.status} className="border-b border-slate-800/60 last:border-0">
                <td className="py-2">
                  <span className="inline-flex items-center gap-1.5 text-slate-300">
                    <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
                    {s.status === 'high' ? 'Z > +1.5 高赔率' : 'Z < −1.5 低赔率'}
                  </span>
                </td>
                <td className="py-2 tabular-nums text-slate-400">{s.episodes}</td>
                {horizons.map((h) => {
                  const cell = s.horizons[h]
                  return (
                    <td key={h} className="py-2 tabular-nums">
                      <span className="text-slate-300">{fmtPct(cell.winRate, 1)}</span>
                      <span className="mx-1 text-slate-700">/</span>
                      <span className="text-slate-400">{fmtPct(cell.avgReturn, 2)}</span>
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="mt-1.5 text-[9px] leading-relaxed text-slate-600">
        高赔率取触发后上涨胜率，低赔率取下跌胜率；按连续状态区间首日计。历史统计不代表未来。
      </p>
    </div>
  )
}

function buildSparkOption(index: ErpIndex, color: string): EChartsOption {
  const hist = index.history.slice(-250)
  return {
    animation: false,
    backgroundColor: 'transparent',
    grid: { left: 2, right: 2, top: 5, bottom: 5 },
    tooltip: { show: false },
    xAxis: { type: 'category', show: false, boundaryGap: false, data: hist.map((p) => p.d) },
    yAxis: { type: 'value', show: false, scale: true },
    series: [
      {
        name: 'ERP',
        type: 'line',
        data: hist.map((p) => p.erp),
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1.3, color },
        itemStyle: { color },
        areaStyle: { color: `${color}1a` },
      },
      {
        name: 'EMA500',
        type: 'line',
        data: hist.map((p) => p.ema),
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1, color: '#94a3b8', type: 'dashed', opacity: 0.85 },
        itemStyle: { color: '#94a3b8' },
      },
    ],
  }
}

/** 指数主色的文字版本：走 CSS 变量，浅色主题下自动换成更深的同色系。 */
const ERP_TEXT_COLOR: Record<string, string> = {
  csi300: 'var(--color-cyan-400)',
  csi500: 'var(--color-violet-400)',
}

/** 单只宽基指数的 ERP 观察卡片（与指标卡片同款，一排三个的网格单元）。 */
function ErpIndexCard({ index, onOpen }: { index: ErpIndex; onOpen: () => void }) {
  const color = ERP_INDEX_COLORS[index.id] ?? '#22d3ee'
  const textColor = ERP_TEXT_COLOR[index.id] ?? 'var(--color-cyan-400)'
  const meta = ERP_STATUS_META[index.latest.status]
  const sparkOption = useMemo(() => buildSparkOption(index, color), [index, color])
  const latest = index.latest
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer flex-col gap-2.5 rounded-xl border border-slate-800/80 bg-slate-950/60 p-3.5 text-left transition hover:bg-slate-900/70 hover:ring-1 hover:ring-sky-400/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-1.5">
          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
          <span className="min-w-0 text-sm font-semibold leading-snug text-slate-100">{index.name} ERP</span>
        </div>
        <span className={'shrink-0 rounded-full border px-2 py-0.5 text-[10px] ' + meta.cls}>{meta.short}</span>
      </div>

      <div className="text-[11px] text-slate-500">
        宽基 ERP 指数 · {index.code} · {index.style}
      </div>

      <div className="flex items-end justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xl font-semibold tabular-nums" style={{ color: textColor }}>
            {fmtPct(latest.erp)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            ERP · Z <span className="tabular-nums text-slate-300">{fmtZ(latest.z)}</span>
          </div>
        </div>
        <div className="text-right text-[11px] text-slate-500">
          <div>{index.windowLabel}窗口分位</div>
          <div className="tabular-nums text-slate-300">{fmtPct((latest.pct ?? 0) * 100, 0)}</div>
        </div>
      </div>

      <ThemedChart option={sparkOption} style={{ height: 52, width: '100%' }} notMerge lazyUpdate />

      <div className="flex items-center justify-between text-[10px] text-slate-600 transition group-hover:text-sky-300">
        <span>点击查看放大曲线</span>
        <span aria-hidden="true">⤢</span>
      </div>
    </button>
  )
}

function ErpDetailModal({
  index,
  methodology,
  engineVersion,
  onClose,
}: {
  index: ErpIndex
  methodology?: ErpMethodology
  engineVersion?: string
  onClose: () => void
}) {
  const color = ERP_INDEX_COLORS[index.id] ?? '#22d3ee'
  const textColor = ERP_TEXT_COLOR[index.id] ?? 'var(--color-cyan-400)'
  const meta = ERP_STATUS_META[index.latest.status]
  const latest = index.latest
  const erpOption = useMemo(() => buildErpOption(index, color), [index, color])
  const zOption = useMemo(() => buildZOption(index), [index])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm sm:p-6"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={index.name + ' 宽基 ERP 指数'}
        className="relative flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-[var(--panel-solid)] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md border border-cyan-400/30 bg-cyan-400/10 px-1.5 py-0.5 text-[9px] font-medium tracking-wider text-cyan-200">
                ERP
              </span>
              <h3 className="text-sm font-semibold text-slate-100 sm:text-base">{index.name} · 宽基 ERP 指数</h3>
              <span className={'rounded-full border px-2 py-0.5 text-[10px] ' + meta.cls}>{meta.short}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
              <span>{index.code} · {index.en}</span>
              <span>{latest.d}</span>
              <span>{engineVersion ?? ''}</span>
              <span>独立展示，不改变 RAI 评分权重</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 ERP 详情"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-700 text-sm text-slate-400 transition hover:border-slate-500 hover:text-slate-200"
          >
            ×
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-5">
            <MiniKpi label="当前 ERP" value={fmtPct(latest.erp)} hint={`EMA500 ${fmtPct(latest.ema)}`} color={textColor} />
            <MiniKpi
              label="ERP Z-Score"
              value={fmtZ(latest.z)}
              hint="高赔率 > +1.5 / 低赔率 < −1.5"
              color={
                latest.z != null && latest.z > 1.5
                  ? 'var(--color-emerald-400)'
                  : latest.z != null && latest.z < -1.5
                    ? 'var(--color-rose-400)'
                    : 'var(--color-slate-200)'
              }
            />
            <MiniKpi
              label={index.id === 'csi300' ? 'ROE 平滑盈利收益率' : '周期调整盈利收益率'}
              value={fmtPct(latest.ey)}
              hint={`10Y 国债 ${fmtPct(latest.rf)}`}
            />
            <MiniKpi
              label={index.id === 'csi300' ? 'ROE 12Q 中位数' : 'PE-TTM'}
              value={index.id === 'csi300' ? fmtPct(latest.roe_median) : fmtNum(latest.pe)}
              hint={index.id === 'csi300' ? `PB ${fmtNum(latest.pb)}` : '官方日度 PE（TTM）'}
            />
            <MiniKpi
              label={`${index.windowLabel}窗口分位`}
              value={fmtPct((latest.pct ?? 0) * 100, 1)}
              hint={`${index.window} 日滚动分位`}
              color={
                latest.pct != null && latest.pct > 0.8
                  ? 'var(--color-emerald-400)'
                  : latest.pct != null && latest.pct < 0.2
                    ? 'var(--color-rose-400)'
                    : 'var(--color-slate-200)'
              }
            />
          </div>

          <div className="mt-2 rounded-lg border border-slate-800/70 bg-slate-950/25 px-3 py-2 text-[11px] text-slate-400">
            {latest.status === 'high'
              ? '当前 ERP 高于 500 日趋势 +1.5σ，进入高赔率观察池。'
              : latest.status === 'low'
                ? '当前 ERP 低于 500 日趋势 −1.5σ，进入低赔率预警池。'
                : '当前 ERP 位于 ±1.5σ 中性区，等待阈值触发。'}
            <span className="ml-2 text-slate-600">去趋势 Z = (ERP − EMA500) / Std500。</span>
          </div>

          <div className="mt-2 grid gap-2 lg:grid-cols-2">
            <div className="rounded-lg border border-slate-800/70 bg-slate-950/25 p-2.5">
              <div className="mb-1 flex items-center justify-between">
                <h5 className="text-[11px] font-semibold text-slate-300">ERP 与 500 日趋势</h5>
                <span className="text-[9px] text-slate-600">单位：%</span>
              </div>
              <ThemedChart option={erpOption} style={{ height: 260 }} notMerge lazyUpdate />
            </div>
            <div className="rounded-lg border border-slate-800/70 bg-slate-950/25 p-2.5">
              <div className="mb-1 flex items-center justify-between">
                <h5 className="text-[11px] font-semibold text-slate-300">去趋势 ERP Z-Score</h5>
                <div className="flex items-center gap-2 text-[9px] text-slate-500">
                  <span className="inline-flex items-center gap-1"><i className="h-1.5 w-1.5 rounded-full bg-emerald-400" />高赔率</span>
                  <span className="inline-flex items-center gap-1"><i className="h-1.5 w-1.5 rounded-full bg-rose-400" />低赔率</span>
                </div>
              </div>
              <ThemedChart option={zOption} style={{ height: 260 }} notMerge lazyUpdate />
            </div>
          </div>

          <div className="mt-2 rounded-lg border border-slate-800/70 bg-slate-950/20 p-3">
            <div className="mb-1 text-[11px] font-semibold text-slate-300">触发统计与计算口径</div>
            <TriggerStats index={index} />
            <div className="mt-2 grid gap-1.5 text-[9px] leading-relaxed text-slate-500">
              {methodology ? (
                <>
                  <div>{methodology.csi300}</div>
                  <div>{methodology.csi500}</div>
                  <div>{methodology.zscore}</div>
                  <div>{methodology.windows}</div>
                </>
              ) : null}
              {index.proxy ? <div>当前口径：{index.proxy}</div> : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 宽基 ERP 指数：拆成「沪深300 ERP」「中证500 ERP」两张卡片，直接作为指标网格的单元
 * 参与「一排三个」排版；点击卡片弹出放大图与明细。
 */
export function ErpModulePanel() {
  const data = useErpData(true)
  const [openId, setOpenId] = useState<string | null>(null)
  const indices = data.payload?.indices ?? []
  const opened = openId ? indices.find((item) => item.id === openId) ?? null : null

  if (data.loading && !data.payload) {
    return (
      <div className="flex min-h-[120px] items-center justify-center rounded-xl border border-dashed border-slate-800 text-[11px] text-slate-500">
        宽基 ERP 指数加载中…
      </div>
    )
  }
  if (data.error && !data.payload) {
    return (
      <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-[11px] text-rose-200/80 md:col-span-2 xl:col-span-3">
        宽基 ERP 指数暂不可用：{data.error}
      </div>
    )
  }
  if (!indices.length) return null

  return (
    <>
      {indices.map((item) => (
        <ErpIndexCard key={item.id} index={item} onOpen={() => setOpenId(item.id)} />
      ))}
      {opened ? (
        <ErpDetailModal
          index={opened}
          methodology={data.payload?.methodology}
          engineVersion={data.payload?.engineVersion}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </>
  )
}
