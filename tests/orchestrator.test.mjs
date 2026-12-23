import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  STAGE_ORDER,
  parseOrchestratorArgs,
  runOrchestrator,
} from '../scripts/orchestrator.mjs'

const silentLogger = { log() {}, info() {}, warn() {}, error() {} }
const SCRIPT = fileURLToPath(new URL('../scripts/orchestrator.mjs', import.meta.url))

function okStage(trace, name) {
  return async () => {
    trace.push(name)
    return { status: 'ok', rows: 1, latestDate: '2026-11-30', durationMs: 1 }
  }
}

function okStages(trace) {
  return Object.fromEntries(STAGE_ORDER.map((name) => [name, okStage(trace, name)]))
}
test('parseOrchestratorArgs defaults to a full live run', () => {
  assert.deepEqual(parseOrchestratorArgs([]), {
    dryRun: false,
    full: false,
    only: null,
    futuFile: null,
    json: false,
    help: false,
  })
})

test('parseOrchestratorArgs reads flags and only in any order', () => {
  const parsed = parseOrchestratorArgs([
    '--json',
    '--only=futu,rates',
    '--dry-run',
    '--full',
    '--futu-file=tmp/futu.json',
  ])
  assert.equal(parsed.json, true)
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.full, true)
  assert.equal(parsed.futuFile, 'tmp/futu.json')
  assert.deepEqual(parsed.only, ['futu', 'rates'])
})

test('parseOrchestratorArgs rejects unknown flags and stages', () => {
  assert.throws(() => parseOrchestratorArgs(['--nope']), /unknown argument/)
  assert.throws(() => parseOrchestratorArgs(['--only=rates,bogus']), /unknown stage/)
  assert.throws(() => parseOrchestratorArgs(['--only=']), /at least one stage/)
})

test('runOrchestrator always executes stages in fixed order', async () => {
  const trace = []
  const stageFns = okStages(trace)
  // Hand stages back in reverse to prove input order does not matter.
  const summary = await runOrchestrator({
    only: ['observations', 'options', 'futu', 'etf', 'rates'],
    stageFns,
    logger: silentLogger,
  })
  assert.deepEqual(trace, ['rates', 'etf', 'futu', 'options', 'observations'])
  assert.deepEqual(
    summary.stages.map((stage) => stage.name),
    ['rates', 'etf', 'futu', 'options', 'observations'],
  )
  assert.equal(summary.status, 'ok')
})

test('runOrchestrator honors --only as a subset in fixed order', async () => {
  const trace = []
  const summary = await runOrchestrator({
    only: ['observations', 'rates'],
    stageFns: {
      rates: okStage(trace, 'rates'),
      observations: okStage(trace, 'observations'),
      etf: () => {
        throw new Error('etf must not run')
      },
    },
    logger: silentLogger,
  })
  assert.deepEqual(trace, ['rates', 'observations'])
  assert.equal(summary.stages.length, 2)
})

test('futu stage is skipped when no file, payload or token is supplied', async () => {
  const summary = await runOrchestrator({
    only: ['futu'],
    futuToken: null,
    futuTokenResolver: async () => ({ token: null, source: 'missing', cache: null }),
    logger: silentLogger,
  })
  assert.equal(summary.stages.length, 1)
  assert.equal(summary.stages[0].status, 'skipped')
  assert.equal(summary.stages[0].reason, 'no_futu_input')
  assert.equal(summary.status, 'ok')
})

test('a thrown stage is isolated and later stages still run', async () => {
  const trace = []
  const summary = await runOrchestrator({
    only: ['rates', 'etf', 'observations'],
    logger: silentLogger,
    stageFns: {
      rates: async () => {
        trace.push('rates')
        throw new Error('treasury down')
      },
      etf: okStage(trace, 'etf'),
      observations: okStage(trace, 'observations'),
    },
  })
  assert.deepEqual(trace, ['rates', 'etf', 'observations'])
  assert.equal(summary.status, 'error')
  const rates = summary.stages.find((stage) => stage.name === 'rates')
  assert.equal(rates.status, 'error')
  assert.match(rates.error, /treasury down/)
  assert.equal(summary.stages.find((stage) => stage.name === 'etf').status, 'ok')
})

test('a partial stage downgrades the overall summary to partial', async () => {
  const summary = await runOrchestrator({
    only: ['etf'],
    logger: silentLogger,
    stageFns: {
      etf: async () => ({ status: 'partial', rows: 5, failures: [{ ticker: 'SPY' }] }),
    },
  })
  assert.equal(summary.status, 'partial')
  assert.equal(summary.stages[0].failures, 1)
})

test('applyExitCode only flags error or partial runs', async () => {
  const previous = process.exitCode
  try {
    process.exitCode = undefined
    await runOrchestrator({
      only: ['etf'],
      logger: silentLogger,
      applyExitCode: true,
      stageFns: { etf: async () => ({ status: 'ok' }) },
    })
    assert.equal(process.exitCode, undefined)

    await runOrchestrator({
      only: ['etf'],
      logger: silentLogger,
      applyExitCode: true,
      stageFns: { etf: async () => ({ status: 'partial' }) },
    })
    assert.equal(process.exitCode, 1)
  } finally {
    process.exitCode = previous
  }
})

test('runOrchestrator does not touch process.exitCode by default', async () => {
  const previous = process.exitCode
  try {
    process.exitCode = undefined
    await runOrchestrator({
      only: ['etf'],
      logger: silentLogger,
      stageFns: { etf: async () => ({ status: 'error' }) },
    })
    assert.equal(process.exitCode, undefined)
  } finally {
    process.exitCode = previous
  }
})

test('--json prints only the final summary on stdout', () => {
  const output = execFileSync(process.execPath, [SCRIPT, '--only=futu', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FUTU_MCP_TOKEN: '',
      FUTU_OAUTH_CACHE: 'tmp/no-oauth-cache.json',
    },
  })
  const lines = output.trim().split(/\r?\n/)
  assert.equal(lines.length, 1)
  const summary = JSON.parse(lines[0])
  assert.equal(summary.status, 'ok')
  assert.equal(summary.stages[0].name, 'futu')
  assert.equal(summary.stages[0].status, 'skipped')
})



test('futu stage resolves a cached OAuth token when no env token is set', async () => {
  const mcp = {
    async createFutuMcpClient({ token }) {
      assert.equal(token, 'oauth-access-token')
      return { callTool() {} }
    },
    async fetchFutuKlines({ now }) {
      return {
        source: 'futu-mcp',
        fetchedAt: now.toISOString(),
        envelopes: [
          {
            code: 'US..VIX',
            ret_code: 0,
            data: { kline_list: [{ date: 20261130, close: 21.21 }] },
          },
        ],
        failures: [],
      }
    },
    buildFutuSnapshot(result) {
      return { source: result.source, fetched_at: result.fetchedAt, quotes: result.envelopes }
    },
    writeFutuSnapshot() {
      return 'tmp/ignored.json'
    },
  }
  const calls = []
  const summary = await runOrchestrator({
    only: ['futu'],
    dryRun: true,
    futuToken: null,
    futuTokenResolver: async ({ cachePath }) => {
      calls.push(cachePath)
      return { token: 'oauth-access-token', source: 'refresh', cache: {} }
    },
    futuMcp: mcp,
    logger: silentLogger,
    now: new Date('2026-12-01T00:00:00.000Z'),
  })
  assert.equal(summary.status, 'ok')
  assert.equal(summary.stages[0].rows, 2)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /data[\\/]futu[\\/]oauth\.json$/)
})

test('futu stage error is isolated when token refresh fails', async () => {
  const summary = await runOrchestrator({
    only: ['futu'],
    futuToken: null,
    futuTokenResolver: async () => {
      throw new Error('refresh_token expired')
    },
    logger: silentLogger,
  })
  assert.equal(summary.status, 'error')
  assert.match(summary.stages[0].error, /refresh_token expired/)
})

test('futu stage pulls live through an injected MCP client', async () => {
  const mcp = {
    async createFutuMcpClient({ token }) {
      assert.equal(token, 'test-token')
      return { callTool() {} }
    },
    async fetchFutuKlines({ now }) {
      assert.equal(now.toISOString(), '2026-12-01T00:00:00.000Z')
      return {
        source: 'futu-mcp',
        fetchedAt: now.toISOString(),
        envelopes: [
          {
            code: 'US..SPX',
            ret_code: 0,
            data: { kline_list: [{ date: 20261130, open: 7300, close: 7344.73 }] },
          },
        ],
        failures: [],
      }
    },
    buildFutuSnapshot(result) {
      return { source: result.source, fetched_at: result.fetchedAt, quotes: result.envelopes }
    },
    writeFutuSnapshot(snapshot, path) {
      assert.equal(snapshot.quotes.length, 1)
      assert.match(path, /tmp[\\/]futu-test\.json$/)
      return path
    },
  }

  const summary = await runOrchestrator({
    only: ['futu'],
    dryRun: true,
    futuToken: 'test-token',
    futuCachePath: 'tmp/futu-test.json',
    futuMcp: mcp,
    logger: silentLogger,
    now: new Date('2026-12-01T00:00:00.000Z'),
  })

  assert.equal(summary.status, 'ok')
  assert.equal(summary.stages[0].rows, 2)
  assert.equal(summary.stages[0].latestDate, '2026-11-30')
})
