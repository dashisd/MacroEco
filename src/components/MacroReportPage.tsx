import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase, supabaseConfigured } from '../lib/supabase'
import { daysAgoIso } from '../lib/format'
import type { MacroReport } from '../types/database'

/** Frontend retention: show only the last two weeks of reports. */
const KEEP_DAYS = 14

export function MacroReportPage() {
  const [reports, setReports] = useState<MacroReport[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      if (!supabaseConfigured) throw new Error('Supabase 未配置（缺少 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY）')
      const since = daysAgoIso(KEEP_DAYS - 1)
      const { data, error: queryError } = await supabase
        .from('macro_reports')
        .select('report_date,title,html,created_at,updated_at')
        .gte('report_date', since)
        .order('report_date', { ascending: false })
      if (queryError) throw queryError
      const rows = (data ?? []) as MacroReport[]
      setReports(rows)
      setSelectedDate((prev) =>
        prev && rows.some((r) => r.report_date === prev) ? prev : (rows[0]?.report_date ?? null),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const selected = useMemo(
    () => reports.find((r) => r.report_date === selectedDate) ?? null,
    [reports, selectedDate],
  )

  const download = () => {
    if (!selected) return
    const blob = new Blob([selected.html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `FICC+C_每日宏观策略_${selected.report_date}.html`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
          读取宏观报告失败：{error}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="rounded-2xl border border-slate-800 bg-slate-900/50 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-medium text-slate-200">最近两周报告</h2>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-lg border border-slate-700 px-2 py-1 text-xs text-slate-300 transition hover:bg-slate-800"
            >
              刷新
            </button>
          </div>
          {loading ? (
            <p className="px-1 py-2 text-sm text-slate-400">加载中…</p>
          ) : reports.length === 0 ? (
            <p className="px-1 py-2 text-sm text-slate-500">
              最近两周暂无报告。每日任务生成后会自动出现在这里。
            </p>
          ) : (
            <ul className="space-y-1.5">
              {reports.map((r) => {
                const active = r.report_date === selectedDate
                return (
                  <li key={r.report_date}>
                    <button
                      type="button"
                      onClick={() => setSelectedDate(r.report_date)}
                      className={`w-full rounded-xl border px-3 py-2 text-left transition ${
                        active
                          ? 'border-cyan-400/40 bg-cyan-500/15 ring-1 ring-cyan-400/40'
                          : 'border-slate-800 bg-slate-950/60 hover:border-slate-600'
                      }`}
                    >
                      <span className="block font-mono text-xs text-slate-100">{r.report_date}</span>
                      <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                        {r.title}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-medium text-slate-200">
                {selected?.title ?? 'FICC+C 每日宏观策略'}
              </h2>
              <p className="text-xs text-slate-500">
                {selected ? `报告日 ${selected.report_date}` : '选择左侧报告日查看'}
              </p>
            </div>
            <button
              type="button"
              onClick={download}
              disabled={!selected}
              className="rounded-lg border border-cyan-400/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-medium text-cyan-200 transition hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              下载 HTML
            </button>
          </div>

          {selected ? (
            <iframe
              key={selected.report_date}
              title={`FICC+C 每日宏观策略 ${selected.report_date}`}
              srcDoc={selected.html}
              sandbox="allow-scripts"
              className="h-[85vh] w-full rounded-xl border border-slate-800 bg-white"
            />
          ) : (
            <p className="py-16 text-center text-sm text-slate-500">
              {loading ? '报告加载中…' : '暂无报告可显示。'}
            </p>
          )}
        </section>
      </div>
    </div>
  )
}
