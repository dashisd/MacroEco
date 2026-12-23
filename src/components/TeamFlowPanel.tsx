import { useMemo, useState } from 'react'
import { ThemedChart } from './ThemedChart'
import type { EChartsOption } from 'echarts'
import { useTeamFlow } from '../hooks/useTeamFlow'
import {
  fmtBp,
  fmtPct,
  fmtSignedYi,
  fmtYi,
  signed,
  type TeamFlowPayload,
  type TeamFlowPoint,
} from '../lib/teamFlow'

const AXIS = {
  axisLine: { show: false },
  axisTick: { show: false },
  axisLabel: { color: '#64748b', fontSize: 9 },
  splitLine: { lineStyle: { color: '#1e293b' } },
}

const AXIS_WITH_LINE = {
  ...AXIS,
  axisLine: { lineStyle: { color: '#334155' } },
}

const CYAN = '#22d3ee'
const ORANGE = '#fb923c'

const WINDOWS: { id: string; label: string; years: number | null }[] = [
  { id: '1y', label: '1年', years: 1 },
  { id: '3y', label: '3年', years: 3 },
  { id: '5y', label: '5年', years: 5 },
  { id: 'all', label: '全部', years: null },
]

function windowStartPercent(history: TeamFlowPoint[], years: number | null): number {
  if (!history.length || years == null) return 0
  const last = new Date(history[history.length - 1].d + 'T00:00:00Z')
  const cutoff = new Date(last)
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years)
  const iso = cutoff.toISOString().slice(0, 10)
  const idx = history.findIndex((p) => p.d >= iso)
  if (idx <= 0) return 0
  return (idx / Math.max(1, history.length - 1)) * 100
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function tooltipIndex(raw: unknown): number {
  const items = (Array.isArray(raw) ? raw : [raw]) as { dataIndex?: number }[]
  return items[0]?.dataIndex ?? -1
}

/** 四只ETF规模占沪深300流通市值（左，%）+ 沪深300点位（右）。 */
function buildLevelOption(payload: TeamFlowPayload, startPct: number): EChartsOption {
  const history = payload.history
  const dates = history.map((p) => p.d)
  return {
    animation: false,
    grid: { left: 44, right: 48, top: 30, bottom: 40 },
    legend: {
      top: 2,
      right: 2,
      itemWidth: 12,
      itemHeight: 6,
      textStyle: { color: '#94a3b8', fontSize: 9 },
      data: ['四只占流通市值', '沪深300'],
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(15,23,42,0.96)',
      borderColor: '#334155',
      textStyle: { color: '#e2e8f0', fontSize: 10 },
      formatter: (raw: unknown) => {
        const p = history[tooltipIndex(raw)]
        if (!p) return ''
        const tone = p.net == null ? '#94a3b8' : p.net > 0 ? '#fb7185' : p.net < 0 ? '#34d399' : '#94a3b8'
        return [
          `<div style="margin-bottom:4px;font-weight:600">${escapeHtml(p.d)}</div>`,
          `<div style="display:flex;justify-content:space-between;gap:16px"><span><i style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${CYAN};margin-right:6px"></i>四只占流通市值</span><b>${fmtPct(p.aumRatio)}</b></div>`,
          `<div style="display:flex;justify-content:space-between;gap:16px"><span><i style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${ORANGE};margin-right:6px"></i>沪深300</span><b>${p.csi300 == null ? '—' : p.csi300.toFixed(1)}</b></div>`,
          `<div style="margin-top:5px;border-top:1px solid #334155;padding-top:4px;color:#94a3b8">净申购 <b style="color:${tone}">${fmtSignedYi(p.net)}</b> · 占流通市值 <b style="color:${tone}">${fmtBp(p.bp)}</b></div>`,
          `<div style="color:#64748b">四只规模 ${fmtYi(p.aum)} · 沪深300流通市值 ${p.mv == null ? '—' : (p.mv / 10000).toFixed(2) + ' 万亿'}</div>`,
        ].join('')
      },
    },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      ...AXIS_WITH_LINE,
      axisLabel: { ...AXIS.axisLabel, hideOverlap: true, formatter: (v: unknown) => String(v).slice(2).replace('-', '/') },
    },
    yAxis: [
      {
        type: 'value',
        scale: true,
        ...AXIS,
        axisLabel: { ...AXIS.axisLabel, formatter: (v: unknown) => `${Number(v).toFixed(1)}%` },
      },
      {
        type: 'value',
        scale: true,
        ...AXIS,
        splitLine: { show: false },
        axisLabel: { ...AXIS.axisLabel, color: '#94a3b8', formatter: (v: unknown) => Number(v).toFixed(0) },
      },
    ],
    dataZoom: [
      { type: 'inside', start: startPct, end: 100 },
      {
        type: 'slider',
        height: 12,
        bottom: 4,
        borderColor: '#1e293b',
        backgroundColor: '#0b1220',
        fillerColor: 'rgba(34,211,238,0.12)',
        handleStyle: { color: CYAN, borderColor: CYAN },
        textStyle: { color: '#64748b', fontSize: 8 },
      },
    ],
    series: [
      {
        name: '四只占流通市值',
        type: 'line',
        data: history.map((p) => p.aumRatio),
        yAxisIndex: 0,
        showSymbol: false,
        connectNulls: false,
        smooth: 0.12,
        lineStyle: { width: 1.6, color: CYAN },
        itemStyle: { color: CYAN },
        areaStyle: { color: 'rgba(34,211,238,0.13)' },
      },
      {
        name: '沪深300',
        type: 'line',
        data: history.map((p) => p.csi300),
        yAxisIndex: 1,
        showSymbol: false,
        connectNulls: false,
        smooth: 0.08,
        lineStyle: { width: 1.3, color: ORANGE },
        itemStyle: { color: ORANGE },
      },
    ],
  }
}

function MiniStat({
  label,
  value,
  hint,
  color,
}: {
  label: string
  value: string
  hint?: string
  color?: string
}) {
  return (
    <div className="rounded-lg border border-slate-800/80 bg-slate-950/30 px-2.5 py-2">
      <div className="text-[9px] text-slate-500">{label}</div>
      <div className="mt-0.5 whitespace-nowrap text-[13px] font-semibold tabular-nums" style={{ color: color ?? 'var(--color-slate-200)' }}>
        {value}
      </div>
      {hint ? <div className="mt-0.5 truncate text-[9px] text-slate-600">{hint}</div> : null}
    </div>
  )
}

function toneColor(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v === 0) return 'var(--color-slate-200)'
  return v > 0 ? 'var(--color-rose-400)' : 'var(--color-emerald-400)'
}

export function TeamFlowPanel() {
  const data = useTeamFlow(true)
  const [windowId, setWindowId] = useState('3y')
  const payload = data.payload
  const history = useMemo(() => payload?.history ?? [], [payload])
  const startPct = useMemo(
    () => windowStartPercent(history, WINDOWS.find((w) => w.id === windowId)?.years ?? 3),
    [history, windowId],
  )
  const levelOption = useMemo(() => (payload ? buildLevelOption(payload, startPct) : null), [payload, startPct])

  if (data.loading && !payload) {
    return (
      <div className="mt-3 border-t border-slate-800/80 pt-3 text-[11px] text-slate-500">
        四只宽基 ETF 净申购观察加载中…
      </div>
    )
  }
  if (data.error && !payload) {
    return (
      <div className="mt-3 rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-[11px] text-rose-200/80">
        国家队净申购观察暂不可用：{data.error}
      </div>
    )
  }
  if (!payload) return null

  const latest = payload.latest
  const netTone = toneColor(latest.net)
  const m = payload.methodology
  const conversionNotes = Object.entries(payload.conversionEvents ?? {})

  return (
    <section className="mt-3 border-t border-slate-800/80 pt-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-md border border-cyan-400/30 bg-cyan-400/10 px-1.5 py-0.5 text-[9px] font-medium tracking-wider text-cyan-200">
              ETF 净申购
            </span>
            <h4 className="text-xs font-semibold text-slate-200">四只沪深300 ETF · 国家队托底指纹</h4>
          </div>
          <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
            净申购规模 = Σ (份额<sub>T</sub> − 份额<sub>T−1</sub>) × 收盘价<sub>T</sub>（四只合计）；占比 = 净申购规模 ÷
            沪深300流通市值。独立观察，不改变 RAI 评分权重。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              onClick={() => setWindowId(w.id)}
              aria-pressed={windowId === w.id}
              className={
                'rounded border px-1.5 py-0.5 text-[9px] transition ' +
                (windowId === w.id
                  ? 'border-cyan-400/40 bg-cyan-400/10 text-cyan-200'
                  : 'border-slate-700/70 text-slate-500 hover:border-slate-500 hover:text-slate-300')
              }
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <MiniStat
          label="当日净申购"
          value={fmtSignedYi(latest.net, 1)}
          hint={`${latest.d.slice(5)} · T−T−1 合计`}
          color={netTone}
        />
        <MiniStat
          label="占沪深300流通市值"
          value={fmtBp(latest.bp, 2)}
          hint={latest.pct == null ? undefined : `= ${latest.pct.toFixed(4)}%`}
          color={netTone}
        />
        <MiniStat
          label="20日累计净申购"
          value={fmtSignedYi(latest.net20, 1)}
          hint={`5日 ${fmtSignedYi(latest.net5, 1)}`}
          color={toneColor(latest.net20)}
        />
        <MiniStat
          label="四只规模占流通市值"
          value={fmtPct(latest.aumRatio, 2)}
          hint={`合计 ${fmtYi(latest.aum, 0)}`}
        />
      </div>

      <div className="mt-2 rounded-lg border border-slate-800/70 bg-slate-950/25 p-2.5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <h5 className="text-[10px] font-semibold text-slate-300">四只 ETF 规模占沪深300流通市值 vs 沪深300</h5>
            <span className="shrink-0 text-[9px] text-slate-600">左 % · 右 点位</span>
          </div>
          {levelOption ? <ThemedChart option={levelOption} style={{ height: 210 }} notMerge lazyUpdate /> : null}
          <p className="mt-1 text-[9px] leading-relaxed text-slate-600">
            左轴 = 四只 ETF 份额合计占沪深300 流通市值（%）；右轴 = 沪深300 点位。比例抬升 = 资金在买入，与指数涨跌并不同步。
          </p>
      </div>

      <div className="mt-2 overflow-x-auto rounded-lg border border-slate-800/70 bg-slate-950/20">
        <table className="w-full min-w-[330px] text-left text-[9px]">
          <thead>
            <tr className="border-b border-slate-800 text-[8px] text-slate-500">
              <th className="px-2 py-1.5 font-medium">ETF · {latest.d.slice(5)}</th>
              <th className="px-1.5 py-1.5 text-right font-medium">份额 T（亿份）</th>
              <th className="px-1.5 py-1.5 text-right font-medium">Δ份额</th>
              <th className="px-1.5 py-1.5 text-right font-medium">收盘价</th>
              <th className="px-2 py-1.5 text-right font-medium">净申购</th>
            </tr>
          </thead>
          <tbody>
            {latest.by.map((e) => (
              <tr key={e.code} className="border-b border-slate-800/50 last:border-0">
                <td className="whitespace-nowrap px-2 py-1.5 text-slate-300">
                  <span
                    className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle"
                    style={{ backgroundColor: e.color }}
                  />
                  <span className="font-medium">{e.code}</span>
                  <span className="ml-1 text-slate-500">{e.short.replace(/^300ETF/, '')}</span>
                </td>
                <td className="px-1.5 py-1.5 text-right tabular-nums text-slate-400">
                  {e.share == null ? '—' : e.share.toFixed(2)}
                </td>
                <td
                  className="px-1.5 py-1.5 text-right tabular-nums"
                  style={{ color: e.shareChg == null ? 'var(--color-slate-500)' : e.shareChg > 0 ? 'var(--color-rose-400)' : e.shareChg < 0 ? 'var(--color-emerald-400)' : 'var(--color-slate-400)' }}
                >
                  {e.shareChg == null ? '—' : signed(e.shareChg, 2)}
                </td>
                <td className="px-1.5 py-1.5 text-right tabular-nums text-slate-400">
                  {e.close == null ? '—' : e.close.toFixed(3)}
                </td>
                <td
                  className="px-2 py-1.5 text-right font-medium tabular-nums"
                  style={{ color: toneColor(e.net) }}
                >
                  {fmtSignedYi(e.net, 2)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <details className="mt-2 rounded-lg border border-slate-800/70 bg-slate-950/20">
        <summary className="cursor-pointer list-none px-3 py-2 text-[10px] text-slate-400 [&::-webkit-details-marker]:hidden">
          口径与数据覆盖
          <span className="float-right text-slate-600">▾</span>
        </summary>
        <div className="grid gap-1.5 border-t border-slate-800/70 p-3 text-[9px] leading-relaxed text-slate-500">
          <div>{m.net_subscription}</div>
          <div>{m.ratio}</div>
          <div>{m.aum_ratio}</div>
          <div>{m.market_cap}</div>
          <div>{m.conversion}</div>
          <div>{m.coverage}</div>
          {conversionNotes.length ? (
            <div className="text-slate-600">
              已处理份额折算：
              {conversionNotes.map(([code, evs]) =>
                evs.map((ev) => `${code} ${ev.date}（份额 ×${ev.share_ratio.toFixed(3)}）`).join('、'),
              ).join('；')}
            </div>
          ) : null}
          <div className="text-slate-600">
            覆盖 {payload.coverage.start ?? '—'} ~ {payload.coverage.end ?? '—'} · {payload.latest.d} · {payload.engineVersion} ·
            {' '}{m.not_scored}
          </div>
        </div>
      </details>
    </section>
  )
}
