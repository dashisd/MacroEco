/**
 * CQRI V1 预计算落库（阶段 1）。
 *
 * 背景：`computeCqri` 原先在浏览器里对 10 年原始序列重算（8 条 series_1y +
 * 20 只 ETF 的 etf_prices，约 7 万行 / 约 84 次分页请求）。这里把它搬到服务端：
 * 用 service_role 读 `series_1y` + `etf_prices`，复用 `src/lib/cqri.ts` 的同一个
 * computeCqri，把结果写进 `cqri_snapshots` / `cqri_scores` / `cqri_indicator_daily`
 * （迁移：supabase/migrations/011_cqri_scores.sql）。
 *
 *   node scripts/cqri/compute.mjs [--dry-run]
 *   import { computeCqriScores } from './scripts/cqri/compute.mjs'
 *
 * 幂等：按 as_of / trade_date upsert；同一数据重复运行覆盖同一行。
 * 每日同步：`node scripts/orchestrator.mjs`（stage `cqri`，排在 observations 之后）。
 */
import { createClient } from '@supabase/supabase-js'
import { pathToFileURL } from 'node:url'
import { loadEnvFile } from '../sync/observations.mjs'
import {
  CQRI_ENGINE_VERSION,
  CQRI_ETF_TICKERS,
  CQRI_SERIES_IDS,
  computeCqri,
  toCqriSnapshotPayload,
} from '../../src/lib/cqri.ts'

/** 回溯窗口（自然年），与前端 useCqriData 的 TEN_YEARS_AGO 对齐。 */
export const CQRI_LOOKBACK_YEARS = 10
/** CTA 拥挤度还用到 USD/JPY（不在 CQRI_SERIES_IDS 里）。 */
export const CQRI_EXTRA_SERIES_IDS = Object.freeze(['usd_jpy'])

const PAGE = 1000
const MAX_PAGES = 20

export function cqriInputSeriesIds() {
  return [...CQRI_SERIES_IDS, ...CQRI_EXTRA_SERIES_IDS]
}

export function lookbackIso(now = new Date(), years = CQRI_LOOKBACK_YEARS) {
  const d = new Date(now)
  d.setUTCFullYear(d.getUTCFullYear() - years)
  return d.toISOString().slice(0, 10)
}

function asNumber(value) {
  if (value == null || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

async function fetchSeriesForId(supabase, id, since) {
  const out = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE
    const { data, error } = await supabase
      .from('series_1y')
      .select('date,value')
      .eq('indicator_id', id)
      .gte('date', since)
      .order('date', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`series_1y ${id}: ${error.message}`)
    const chunk = data ?? []
    // 与 useCqriData 的 fetchSeriesForId 保持同一转换（value -> Number）
    for (const row of chunk) out.push({ date: row.date, value: Number(row.value) })
    if (chunk.length < PAGE) break
  }
  return out
}

async function fetchEtfBarsForTicker(supabase, ticker, since) {
  const out = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE
    const { data, error } = await supabase
      .from('etf_prices')
      .select('trade_date,close,adj_close,volume')
      .eq('ticker', ticker)
      .gte('trade_date', since)
      .order('trade_date', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`etf_prices ${ticker}: ${error.message}`)
    const chunk = data ?? []
    for (const row of chunk) {
      // 与 src/lib/etf.ts 的 priceLevel 对齐：close ?? adj_close
      const close = asNumber(row.close) ?? asNumber(row.adj_close)
      if (close == null) continue
      out.push({ date: row.trade_date, close, volume: asNumber(row.volume) })
    }
    if (chunk.length < PAGE) break
  }
  return out
}

/** 读 10 年输入并组装成 computeCqri 需要的 SeriesMap / EtfBarMap。 */
export async function loadCqriInputs(supabase, { now = new Date() } = {}) {
  const since = lookbackIso(now)
  const seriesIds = cqriInputSeriesIds()
  const [seriesRows, etfRows] = await Promise.all([
    Promise.all(seriesIds.map((id) => fetchSeriesForId(supabase, id, since))),
    Promise.all(CQRI_ETF_TICKERS.map((ticker) => fetchEtfBarsForTicker(supabase, ticker, since))),
  ])
  const series = {}
  seriesIds.forEach((id, index) => {
    series[id] = seriesRows[index]
  })
  const etf = {}
  CQRI_ETF_TICKERS.forEach((ticker, index) => {
    etf[ticker] = etfRows[index]
  })
  return { since, series, etf }
}

/** 写 cqri_snapshots 的一行：整包 CqriResult（payload 去掉未渲染的 riskHistory）。 */
export function buildCqriSnapshotRow(result, {
  engineVersion = CQRI_ENGINE_VERSION,
  computedAt = new Date().toISOString(),
} = {}) {
  if (!result?.asOf) throw new Error('CQRI result has no as_of date')
  return {
    as_of: result.asOf,
    engine_version: engineVersion,
    payload: toCqriSnapshotPayload(result),
    computed_at: computedAt,
  }
}

/** 写 cqri_scores 的一行（当日总分）。 */
export function buildCqriScoreRow(result, {
  engineVersion = CQRI_ENGINE_VERSION,
  computedAt = new Date().toISOString(),
} = {}) {
  if (!result?.asOf) throw new Error('CQRI result has no as_of date')
  return {
    trade_date: result.asOf,
    cqri: finiteOrNull(result.cqri),
    raw_base: finiteOrNull(result.rawBase),
    calibrated_base: finiteOrNull(result.calibratedBase),
    base_percentile: finiteOrNull(result.basePercentile),
    completeness: finiteOrNull(result.completeness),
    insufficient: Boolean(result.insufficient),
    penalty_micro: Boolean(result.penalties?.micro),
    penalty_macro_credit: Boolean(result.penalties?.macroCredit),
    penalty_total: finiteOrNull(result.penalties?.total) ?? 0,
    band: result.band?.label ?? null,
    engine_version: engineVersion,
    computed_at: computedAt,
  }
}

/** 写 cqri_indicator_daily 的十行（当日逐指标明细）。 */
export function buildCqriIndicatorRows(result) {
  if (!result?.asOf) throw new Error('CQRI result has no as_of date')
  return result.indicators.map((indicator) => ({
    trade_date: result.asOf,
    indicator_id: indicator.id,
    dimension: indicator.dimension ?? null,
    raw_value: finiteOrNull(indicator.rawValue),
    display_delta: finiteOrNull(indicator.displayDelta),
    level_percentile: finiteOrNull(indicator.levelPercentile),
    velocity_percentile: finiteOrNull(indicator.velocityPercentile),
    score: finiteOrNull(indicator.score),
    applied_weight: finiteOrNull(indicator.appliedWeight),
    normalized_weight: finiteOrNull(indicator.normalizedWeight),
    lamp: indicator.lamp ?? null,
    observations: Number.isFinite(indicator.observations) ? Math.round(indicator.observations) : null,
    note: indicator.note ?? null,
  }))
}

async function upsertRows(supabase, table, rows, onConflict) {
  const { error } = await supabase.from(table).upsert(rows, { onConflict })
  if (error) throw new Error(`${table}: ${error.message}`)
}

export async function computeCqriScores({
  dryRun = false,
  supabase: injectedSupabase = null,
  logger = console,
  now = new Date(),
  computedAt = new Date().toISOString(),
} = {}) {
  const started = Date.now()
  loadEnvFile()

  let supabase = injectedSupabase
  if (!supabase) {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (url && key) {
      supabase = createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    }
  }
  if (!supabase) {
    if (dryRun) {
      logger.log('cqri dry-run skipped: no Supabase credentials')
      return {
        status: 'skipped',
        reason: 'no_supabase_credentials',
        rows: 0,
        latestDate: null,
        durationMs: Date.now() - started,
      }
    }
    throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
  }

  const { series, etf } = await loadCqriInputs(supabase, { now })
  const result = computeCqri(series, etf)
  if (!result.asOf) throw new Error('CQRI produced no as_of date (series_1y returned no rows?)')

  const snapshotRow = buildCqriSnapshotRow(result, { computedAt })
  const scoreRow = buildCqriScoreRow(result, { computedAt })
  const indicatorRows = buildCqriIndicatorRows(result)

  if (!dryRun) {
    await upsertRows(supabase, 'cqri_snapshots', snapshotRow, 'as_of')
    await upsertRows(supabase, 'cqri_scores', scoreRow, 'trade_date')
    await upsertRows(supabase, 'cqri_indicator_daily', indicatorRows, 'trade_date,indicator_id')
  }

  const payloadBytes = JSON.stringify(snapshotRow.payload).length
  const cqriText = result.cqri == null ? 'NA' : result.cqri.toFixed(1)
  logger.log(
    `cqri ${dryRun ? 'dry-run' : 'write'}: as_of=${result.asOf} cqri=${cqriText} ` +
      `completeness=${(result.completeness * 100).toFixed(0)}% indicators=${indicatorRows.length} payload=${payloadBytes}B`,
  )

  return {
    status: 'ok',
    rows: 1 + 1 + indicatorRows.length,
    latestDate: result.asOf,
    cqri: result.cqri,
    engineVersion: CQRI_ENGINE_VERSION,
    durationMs: Date.now() - started,
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  try {
    const result = await computeCqriScores({ dryRun })
    console.log(JSON.stringify(result))
    if (result.status !== 'ok') process.exitCode = 1
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}