/**
 * A-RARI Supabase 落库校验（迁移后跑一遍）。
 *
 *   node scripts/arari-verify.mjs
 *
 * 检查项：
 *   1. 四张 arari_* 表存在且可读
 *   2. arari_series_catalog 条数、arari_scores 最新日期与分数
 *   3. anon 可读（RLS 策略生效）
 *   4. anon 不可写（写权限已收回）
 * 需要 .env 的 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / VITE_SUPABASE_ANON_KEY。
 */
import { loadEnvFile } from "./db-admin.mjs";

loadEnvFile(".");

const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

if (!url || !serviceKey) {
  console.error("缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY（.env）");
  process.exit(2);
}

const TABLES = ["arari_series_catalog", "arari_series", "arari_scores", "arari_events"];
let failures = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const bad = (m) => {
  failures += 1;
  console.log(`  FAIL ${m}`);
};

async function rest(path, key, init = {}) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, contentRange: res.headers.get("content-range") };
}

const countOf = (contentRange) => {
  if (!contentRange) return null;
  const m = /\/(\d+)$/.exec(contentRange);
  return m ? Number(m[1]) : null;
};

console.log(`project: ${url}`);

console.log("\n[1] 表是否存在（service_role）");
for (const table of TABLES) {
  const r = await rest(`${table}?select=*&limit=1`, serviceKey, { headers: { Prefer: "count=exact" } });
  if (r.status === 200 || r.status === 206) ok(`${table}  rows=${countOf(r.contentRange) ?? "?"}`);
  else bad(`${table}  HTTP ${r.status} ${typeof r.body === "object" ? r.body?.message ?? "" : r.body}`);
}

console.log("\n[2] 关键数据");
try {
  const cat = await rest("arari_series_catalog?select=series_id&limit=1000", serviceKey, {
    headers: { Prefer: "count=exact" },
  });
  const n = countOf(cat.contentRange);
  if (n && n > 0) ok(`catalog 序列数 = ${n}`);
  else bad(`catalog 为空（HTTP ${cat.status}）`);

  const latest = await rest("arari_scores?select=trade_date,rai,mfi,rai_status,mfi_status,rai_coverage,mfi_coverage&order=trade_date.desc&limit=1", serviceKey);
  if (latest.status === 200 && Array.isArray(latest.body) && latest.body.length) {
    const row = latest.body[0];
    ok(`最新评分 ${row.trade_date}  RAI=${row.rai} (${row.rai_status}, ${row.rai_coverage}%)  MFI=${row.mfi} (${row.mfi_status}, ${row.mfi_coverage}%)`);
  } else {
    bad(`arari_scores 无数据（HTTP ${latest.status}）`);
  }

  const hist = await rest("arari_scores?select=trade_date&order=trade_date.asc&limit=1", serviceKey);
  if (hist.status === 200 && Array.isArray(hist.body) && hist.body.length) ok(`历史起点 ${hist.body[0].trade_date}`);

  const series = await rest("arari_series?select=series_id&limit=1", serviceKey, { headers: { Prefer: "count=exact" } });
  const sn = countOf(series.contentRange);
  if (sn && sn > 0) ok(`arari_series 观测行数 = ${sn}`);
  else bad(`arari_series 为空（HTTP ${series.status}）`);
} catch (err) {
  bad(`关键数据检查异常：${err.message}`);
}

console.log("\n[3] anon 只读");
if (!anonKey) {
  bad("缺少 VITE_SUPABASE_ANON_KEY，跳过");
} else {
  for (const table of TABLES) {
    const r = await rest(`${table}?select=*&limit=1`, anonKey);
    if (r.status === 200 || r.status === 206) ok(`anon 可读 ${table}`);
    else bad(`anon 读 ${table} HTTP ${r.status}`);
  }
}

console.log("\n[4] anon 不可写");
if (anonKey) {
  const probe = await rest("arari_events", anonKey, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify([{ event_date: "1900-01-01", event_type: "other", severity: 1, note: "anon-write-probe" }]),
  });
  if (probe.status === 401 || probe.status === 403 || probe.status === 404) ok(`anon 写入被拒绝（HTTP ${probe.status}）`);
  else bad(`anon 竟然可以写入 arari_events（HTTP ${probe.status}）——检查 RLS / grant`);
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
