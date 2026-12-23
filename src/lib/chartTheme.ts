import type { EChartsOption } from 'echarts'
import type { ThemeMode } from './theme'

/**
 * 图表配色是深色主题下调出来的十六进制字面量（ECharts canvas 不认 CSS 变量）。
 * 浅色主题下用这张表把同一个 option 里的颜色替换成浅底可读的版本 ——
 * 深色主题原样返回，不做任何改动。
 */
const LIGHT_COLOR_MAP: Record<string, string> = {
  // 中性色（slate 系列）按明暗翻转
  '#0f172a': '#ffffff',
  '#0b1220': '#ffffff',
  '#0d1526': '#ffffff',
  '#1e293b': '#e2e8f0',
  '#334155': '#cbd5e1',
  '#3f4a5f': '#cbd5e1',
  '#475569': '#94a3b8',
  '#cbd5e1': '#334155',
  '#e2e8f0': '#1e293b',
  '#94a3b8': '#475569',
  // 强调色适度压暗，保证浅底对比度
  '#22d3ee': '#0891b2',
  '#38bdf8': '#0284c7',
  '#22c55e': '#16a34a',
  '#34d399': '#059669',
  '#fb7185': '#e11d48',
  '#f87171': '#dc2626',
  '#ef4444': '#dc2626',
  '#fbbf24': '#d97706',
  '#f59e0b': '#d97706',
  '#fb923c': '#ea580c',
  '#a78bfa': '#7c3aed',
  '#0891b2': '#0e7490',
}

const RGBA_SLATE_PREFIXES: [RegExp, string][] = [
  [/^rgba\(\s*15\s*,\s*23\s*,\s*42\s*,/, 'rgba(255,255,255,'],
  [/^rgba\(\s*51\s*,\s*65\s*,\s*85\s*,/, 'rgba(203,213,225,'],
  [/^rgba\(\s*30\s*,\s*41\s*,\s*59\s*,/, 'rgba(226,232,240,'],
]

function mapColorString(value: string): string {
  const lower = value.toLowerCase()
  const exact = LIGHT_COLOR_MAP[lower]
  if (exact) return exact
  if (/^#[0-9a-f]{8}$/.test(lower)) {
    const base = LIGHT_COLOR_MAP['#' + lower.slice(1, 7)]
    if (base) return base + lower.slice(7)
  }
  for (const [pattern, replacement] of RGBA_SLATE_PREFIXES) {
    if (pattern.test(lower)) return value.replace(pattern, replacement)
  }
  return value
}

/**
 * Copy-on-write theme mapping: only nodes whose colour strings actually change
 * are rebuilt; everything else (series data arrays, axis dates, formatter
 * closures) keeps its original reference. A naive deep clone duplicated every
 * data point of the option on each light-theme update.
 */
function deepMapTheme(value: unknown): unknown {
  if (typeof value === 'string') {
    const mapped = mapColorString(value)
    return mapped === value ? value : mapped
  }
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i]
      const mapped = deepMapTheme(item)
      if (!out) {
        if (mapped === item) continue
        out = value.slice(0, i)
      }
      out.push(mapped)
    }
    return out ?? value
  }
  if (value && typeof value === 'object') {
    let out: Record<string, unknown> | null = null
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const mapped = deepMapTheme(item)
      if (!out) {
        if (mapped === item) continue
        out = { ...(value as Record<string, unknown>) }
      }
      out[key] = mapped
    }
    return out ?? value
  }
  return value
}

/** 返回适用于当前主题的 ECharts option（深色直接返回原对象）。 */
export function chartOptionForTheme<T extends EChartsOption>(option: T, theme: ThemeMode): T {
  if (theme === 'dark') return option
  return deepMapTheme(option) as T
}
