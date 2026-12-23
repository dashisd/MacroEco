import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// The snapshot is a generated artefact (scripts/arari/team_flow.py). When it has
// not been built (fresh checkout / CI without the data step) these
// data-invariant checks are skipped instead of failing the whole test file.
const payloadPath = new URL('../public/data/national-team-flow.json', import.meta.url)
const payload = fs.existsSync(payloadPath)
  ? JSON.parse(fs.readFileSync(payloadPath, 'utf8'))
  : null
const skip = payload ? false : 'public/data/national-team-flow.json 未生成（跳过数据不变式校验）'

test('国家队ETF净申购：覆盖四只沪深300ETF并自 2016-12-21 起', { skip }, () => {
  assert.deepEqual(
    payload.etfs.map((e) => e.code),
    ['510300', '510330', '159919', '510310'],
  )
  assert.equal(payload.coverage.start, '2016-12-21')
  assert.equal(payload.coverage.end, payload.history.at(-1).d)
  assert.ok(payload.history.length > 2000)
  assert.equal(payload.stats.rows, payload.history.length)
})

test('国家队ETF净申购：每日合计 = 四只分项之和；bp = 净申购 ÷ 流通市值 × 10000', { skip }, () => {
  for (const p of payload.history.slice(-300)) {
    const sum = Object.values(p.by).reduce((acc, v) => acc + (v ?? 0), 0)
    assert.ok(Math.abs(sum - p.net) < 0.01, `${p.d} 分项之和 ≠ 合计`)
    assert.ok(Math.abs(p.bp - (p.net / p.mv) * 10000) < 0.01, `${p.d} bp 与净申购/流通市值不一致`)
    assert.ok(Math.abs(p.aumRatio - (p.aum / p.mv) * 100) < 0.01, `${p.d} 规模占比不一致`)
  }
})

test('国家队ETF净申购：最新值取自最后一行，510310 份额折算已复权', { skip }, () => {
  const last = payload.history.at(-1)
  assert.equal(payload.latest.d, last.d)
  assert.ok(Math.abs(payload.latest.net - last.net) < 1e-6)
  assert.ok(Math.abs(payload.latest.aumRatio - last.aumRatio) < 1e-6)
  const conv = payload.conversionEvents['510310'] ?? []
  assert.ok(conv.some((e) => e.date === '2024-09-20'))
  // 折算日净申购不应出现巨额负值（此前若未复权约 −95 亿元）
  const convRow = payload.history.find((p) => p.d === '2024-09-20')
  assert.ok(convRow && Math.abs(convRow.by['510310']) < 5, `折算日 510310 净申购买入 ${convRow?.by['510310']}`)
})
