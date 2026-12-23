/**
 * CQRI V1 预计算落库校验（迁移 011 + `npm run compute:cqri` 之后跑一遍）。
 *
 *   node scripts/cqri-verify.mjs
 *
 * 检查项：
 *   1. 三张表 + cqri_latest 视图存在且可读（service_role）
 *   2. 最新快照的 as_of / cqri / 10 个指标得分与本地 computeCqri 重算一致（容差 1e-6）
 *   3. anon 可读
 *   4. anon 不可写
 * 需要 .env 的 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / VITE_SUPABASE_ANON_KEY。
 */
import { createClient } from '@supabase/supabase-js'
import { loadEnvFile } from './sync/observations.mjs'
import { CQRI_ENGINE_VERSION, computeCqri } from '../src/lib/cqri.ts'
import { loadCqriInputs } from './cqri/compute.mjs'

loadEnvFile('.')

const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY

if (!url || !serviceKey) {
  console.error('缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY（.env）')
  process.exit(2)
}

const TABLES = ['cqri_snapshots', 'cqri_scores', 'cqri_indicator_daily']
let failures = 0
const ok = (m) => console.log(`  ok   ${m}`)
const bad = (m) => {
  failures += 1
  console.log(`  FAIL ${m}`)
}

async function rest(path, key, init = {}) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...(init.headers || {}),
    },
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: res.status, body, contentRange: res.headers.get('content-range') }
}

const countOf = (contentRange) => {
  if (!contentRange) return null
  const m = /\/(\d+)$/.exec(contentRange)
  return m ? Number(m[1]) : null
}

const numDiff = (a, b) => {
  if (a == null && b == null) return 0
  if (a == null || b == null) return Infinity
  if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return Infinity
  return Math.abs(Number(a) - Number(b))
}

console.log(`project: ${url}`)

console.log('\n[1] 表 / 视图是否存在（service_role）')
for (const table of TABLES) {
  const r = await rest(`${table}?select=*&limit=1`, serviceKey, { headers: { Prefer: 'count=exact' } })
  if (r.status === 200 || r.status === 206) ok(`${table}  rows=${countOf(r.contentRange) ?? '?'}`)
  else bad(`${table}  HTTP ${r.status} ${typeof r.body === 'object' ? r.body?.message ?? '' : r.body}`)
}
{
  const r = await rest('cqri_latest?select=as_of,engine_version&limit=1', serviceKey)
  if (r.status === 200) ok(`cqri_latest  视图可读 rows=${Array.isArray(r.body) ? r.body.length : '?'}`)
  else bad(`cqri_latest  HTTP ${r.status}`)
}

console.log('\n[2] 快照与本地重算一致')
try {
  const latest = await rest(
    'cqri_snapshots?select=as_of,engine_version,payload&order=as_of.desc&limit=1',
    serviceKey,
  )
  if (latest.status !== 200 || !Array.isArray(latest.body) || !latest.body.length) {
    bad(`cqri_snapshots 无数据（HTTP ${latest.status}）—— 先运行 npm run compute:cqri`)
  } else {
    const row = latest.body[0]
    const payload = row.payload ?? {}
    ok(`最新快照 as_of=${row.as_of} engine_version=${row.engine_version} cqri=${payload.cqri ?? 'NA'}`)
    if (row.engine_version !== CQRI_ENGINE_VERSION) {
      bad(`engine_version 不一致：库=${row.engine_version} 代码=${CQRI_ENGINE_VERSION}`)
    }

    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { series, etf } = await loadCqriInputs(supabase, { now: new Date() })
    const local = computeCqri(series, etf)

    if (local.asOf !== row.as_of) {
      bad(`快照落后：库 as_of=${row.as_of}，本地重算 as_of=${local.asOf} —— 先运行 npm run compute:cqri`)
    } else {
      if (numDiff(local.cqri, payload.cqri) > 1e-6) {
        bad(`cqri 不一致：库=${payload.cqri} 本地=${local.cqri}`)
      } else {
        ok(`cqri 一致：${payload.cqri}`)
      }
      if (numDiff(local.rawBase, payload.rawBase) > 1e-6) bad(`rawBase 不一致：库=${payload.rawBase} 本地=${local.rawBase}`)
      if (numDiff(local.basePercentile, payload.basePercentile) > 1e-6) {
        bad(`basePercentile 不一致：库=${payload.basePercentile} 本地=${local.basePercentile}`)
      }
      const storedById = new Map((payload.indicators ?? []).map((item) => [item.id, item]))
      let mismatches = 0
      for (const indicator of local.indicators) {
        const stored = storedById.get(indicator.id)
        if (!stored) {
          mismatches += 1
          bad(`快照缺指标 ${indicator.id}`)
          continue
        }
        if (numDiff(indicator.score, stored.score) > 1e-6 || numDiff(indicator.rawValue, stored.rawValue) > 1e-6) {
          mismatches += 1
          bad(
            `指标 ${indicator.id} 不一致：库 score=${stored.score} raw=${stored.rawValue}，本地 score=${indicator.score} raw=${indicator.rawValue}`,
          )
        }
      }
      if (mismatches === 0) ok(`${local.indicators.length} 个指标得分 / 原值一致`)
    }

    const scoreRow = await rest(
      'cqri_scores?select=trade_date,cqri,band,engine_version&order=trade_date.desc&limit=1',
      serviceKey,
    )
    if (scoreRow.status === 200 && scoreRow.body?.length) {
      const sr = scoreRow.body[0]
      if (sr.trade_date === row.as_of && numDiff(sr.cqri, payload.cqri) <= 1e-6) ok(`cqri_scores 行一致：${sr.trade_date} ${sr.cqri}（${sr.band ?? '—'}）`)
      else bad(`cqri_scores 最新行不一致：trade_date=${sr.trade_date} cqri=${sr.cqri}`)
    } else {
      bad(`cqri_scores 无数据（HTTP ${scoreRow.status}）`)
    }

    const indRows = await rest(
      `cqri_indicator_daily?select=indicator_id&trade_date=eq.${row.as_of}`,
      serviceKey,
    )
    const n = Array.isArray(indRows.body) ? indRows.body.length : 0
    if (n === local.indicators.length) ok(`cqri_indicator_daily ${row.as_of} 行数 = ${n}`)
    else bad(`cqri_indicator_daily ${row.as_of} 行数 = ${n}，应为 ${local.indicators.length}`)
  }
} catch (err) {
  bad(`重算比对异常：${err instanceof Error ? err.message : err}`)
}

console.log('\n[3] anon 只读')
if (!anonKey) {
  bad('缺少 VITE_SUPABASE_ANON_KEY，跳过')
} else {
  for (const table of ['cqri_latest', ...TABLES]) {
    const r = await rest(`${table}?select=*&limit=1`, anonKey)
    if (r.status === 200 || r.status === 206) ok(`anon 可读 ${table}`)
    else bad(`anon 读 ${table} HTTP ${r.status}`)
  }
}

console.log('\n[4] anon 不可写')
if (anonKey) {
  const probe = await rest('cqri_scores', anonKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify([{ trade_date: '1900-01-01', cqri: 1 }]),
  })
  if (probe.status === 401 || probe.status === 403 || probe.status === 404) {
    ok(`anon 写入被拒绝（HTTP ${probe.status}）`)
  } else {
    bad(`anon 竟然可以写入 cqri_scores（HTTP ${probe.status}）—— 检查 RLS / grant`)
  }
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项未通过`)
process.exit(failures === 0 ? 0 : 1)