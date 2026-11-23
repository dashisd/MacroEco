import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertSafeTable,
  loadEnvFile,
  parseArgs,
  parseWhere,
  resolveDelete,
} from '../scripts/db-admin.mjs'

test('parseArgs reads command, table and flags', () => {
  const out = parseArgs([
    'node',
    'scripts/db-admin.mjs',
    'delete',
    'etf_prices',
    '--where',
    'ticker=SPY',
    '--yes',
  ])
  assert.equal(out.command, 'delete')
  assert.equal(out.table, 'etf_prices')
  assert.equal(out.flags.where, 'ticker=SPY')
  assert.equal(out.flags.yes, true)
  assert.equal(out.flags.dryRun, false)
})

test('delete requires --yes unless dry-run', () => {
  assert.equal(resolveDelete({ dryRun: true, yes: false }), 'dry-run')
  assert.equal(resolveDelete({ dryRun: false, yes: true }), 'execute')
  assert.equal(resolveDelete({ dryRun: false, yes: false }), 'abort')
})

test('assertSafeTable rejects unsafe names', () => {
  assert.doesNotThrow(() => assertSafeTable('etf_prices'))
  assert.throws(() => assertSafeTable('etf_prices; drop table x'), /invalid table name/)
  assert.throws(() => assertSafeTable(null), /invalid table name/)
})

test('parseWhere handles string and numeric values', () => {
  assert.deepEqual(parseWhere('ticker=SPY'), { column: 'ticker', value: 'SPY' })
  assert.deepEqual(parseWhere('trade_date=2026-11-20'), { column: 'trade_date', value: '2026-11-20' })
  assert.deepEqual(parseWhere('sort_order=10'), { column: 'sort_order', value: 10 })
  assert.throws(() => parseWhere(null), /--where/)
})

test('loadEnvFile does not override an already-set variable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-admin-test-'))
  writeFileSync(join(dir, '.env'), 'SUPABASE_SERVICE_ROLE_KEY=from-file\nSUPABASE_URL=https://example.supabase.co\n')
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const prevUrl = process.env.SUPABASE_URL
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'from-process'
  delete process.env.SUPABASE_URL
  loadEnvFile(dir)
  assert.equal(process.env.SUPABASE_SERVICE_ROLE_KEY, 'from-process')
  assert.equal(process.env.SUPABASE_URL, 'https://example.supabase.co')
  if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
  else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey
  if (prevUrl === undefined) delete process.env.SUPABASE_URL
  else process.env.SUPABASE_URL = prevUrl
})
