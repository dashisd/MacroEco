/**
 * One-shot daily sync orchestrator.
 *
 * Runs the ingest stages in a fixed order regardless of how `--only` is
 * written:
 *
 *   rates -> etf -> futu -> options -> observations -> cqri
 *
 *   node scripts/orchestrator.mjs [--dry-run] [--full] [--json]
 *                                 [--only=rates,etf] [--futu-file=<path>]
 *
 * `rates` calls scripts/sync/http.mjs (Treasury / NY Fed / FRED / Cboe / OKX),
 * `etf` calls scripts/ingest-etf.mjs (Nasdaq with Yahoo fallback), `futu`
 * consumes an MCP-exported JSON snapshot or pulls live from FUTU MCP using
 * FUTU_MCP_TOKEN or the cached OAuth refresh token (npm run auth:futu), and
 * `options` calls scripts/sync/options.mjs (VIX/VIX9D/VIX3M/VVIX from FUTU,
 * DSPX from Yahoo+Cboe, Cboe put/call ratios, derived term-structure ratios),
 * and `observations` snapshots the
 * newest series_1y point of each tracked indicator into public.observations, and
 * `cqri` runs scripts/cqri/compute.mjs to persist the CQRI V1 score snapshot.
 *
 * A stage failure is isolated: the remaining stages still run and the summary
 * records the error. `--json` keeps stdout machine-readable by routing every
 * log line to stderr and printing only the final summary on stdout.
 */
import { resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { syncHttp, loadEnvFile } from './sync/http.mjs'
import { ingestEtfs } from './ingest-etf.mjs'
import { syncFutuJson } from './sync/futu-json.mjs'
import { syncObservations } from './sync/observations.mjs'
import { computeCqriScores } from './cqri/compute.mjs'
import { syncOptions } from './sync/options.mjs'
import { resolveFutuAccessToken } from './sync/futu-oauth.mjs'
import { ensureNetworkProxy } from './lib/net-proxy.mjs'

export const STAGE_ORDER = Object.freeze(['rates', 'etf', 'futu', 'options', 'observations', 'cqri'])

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

const FAILING_STATUSES = new Set(['error', 'partial'])

const USAGE = `usage: node scripts/orchestrator.mjs [options]

Options:
  --dry-run               fetch everything but never write to Supabase
  --full                  backfill rates history from 2008
  --only=<stages>         comma list from rates,etf,futu,options,observations,cqri
  --futu-file=<path>      FUTU MCP export consumed by the futu stage
                          (otherwise cached OAuth creds or FUTU_MCP_TOKEN
                          enable a live pull; run npm run auth:futu once)
  --json                  print only the final summary JSON on stdout
  -h, --help              show this help
`

function splitStages(value) {
  const parts = String(value ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  if (!parts.length) throw new Error('--only needs at least one stage name')
  return [...new Set(parts)]
}

/**
 * Parse CLI argv (without the leading node/script entries). Unknown flags and
 * unknown stage names are rejected so a typo never silently skips a stage.
 */
export function parseOrchestratorArgs(argv = process.argv.slice(2)) {
  const options = {
    dryRun: false,
    full: false,
    only: null,
    futuFile: null,
    json: false,
    help: false,
  }
  const args = [...argv]
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--full') options.full = true
    else if (arg === '--json') options.json = true
    else if (arg === '-h' || arg === '--help') options.help = true
    else if (arg.startsWith('--only=')) options.only = splitStages(arg.slice('--only='.length))
    else if (arg === '--only') options.only = splitStages(args[++i])
    else if (arg.startsWith('--futu-file=')) options.futuFile = arg.slice('--futu-file='.length)
    else if (arg === '--futu-file') options.futuFile = args[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (options.futuFile === '') throw new Error('--futu-file needs a path')
  if (options.only) {
    for (const name of options.only) {
      if (!STAGE_ORDER.includes(name)) {
        throw new Error(`unknown stage in --only: ${name} (choose from ${STAGE_ORDER.join(', ')})`)
      }
    }
  }
  return options
}

function pickStages(only) {
  if (!only || !only.length) return [...STAGE_ORDER]
  for (const name of only) {
    if (!STAGE_ORDER.includes(name)) throw new Error(`unknown stage: ${name}`)
  }
  return STAGE_ORDER.filter((name) => only.includes(name))
}

function defaultStageFunctions({
  dryRun,
  full,
  futuFile,
  futuPayload,
  futuToken,
  futuTokenResolver,
  futuOauthCachePath,
  futuCachePath,
  futuMcp,
  logger,
  supabase,
  now,
  nowIso,
}) {
  return {
    rates: () => syncHttp({ dryRun, full, logger, supabase, now }),
    etf: () => ingestEtfs({ dryRun, logger, supabase, nowIso }),
    futu: async () => {
      if (futuFile || futuPayload != null) {
        return syncFutuJson({
          payload: futuPayload,
          file: futuFile,
          dryRun,
          supabase,
          logger,
          nowIso,
        })
      }
      let token = futuToken
      if (!token) {
        const resolved = await futuTokenResolver({
          cachePath: resolve(REPO_ROOT, futuOauthCachePath),
          logger,
        })
        if (!resolved?.token) {
          logger.log('[futu] skipped: no snapshot, no OAuth cache and no FUTU_MCP_TOKEN')
          return {
            status: 'skipped',
            reason: 'no_futu_input',
            rows: 0,
            latestDate: null,
            durationMs: 0,
          }
        }
        token = resolved.token
        logger.log(`[futu] bearer token source: ${resolved.source}`)
      }

      // Live mode. The MCP client is transport-only; normalization and the
      // Supabase upserts still go through syncFutuJson so both input paths
      // share exactly the same validation rules.
      const mcp = futuMcp ?? (await import('./sync/futu-mcp.mjs'))
      const client = await mcp.createFutuMcpClient({
        url: process.env.FUTU_MCP_URL || undefined,
        token,
      })
      const marketPulled = await mcp.fetchFutuKlines({ client, logger, now })
      // ETFs share the same MCP session but need autype=1 (forward adjusted).
      // Older/injected clients without the ETF target list keep the market sweep only.
      const etfPulled = Array.isArray(mcp.FUTU_ETF_TARGETS)
        ? await mcp.fetchFutuKlines({ client, symbols: mcp.FUTU_ETF_TARGETS, logger, now })
        : { envelopes: [], failures: [] }
      const pulled = {
        source: marketPulled.source,
        fetchedAt: marketPulled.fetchedAt,
        envelopes: [...marketPulled.envelopes, ...(etfPulled.envelopes ?? [])],
        failures: [...marketPulled.failures, ...(etfPulled.failures ?? [])],
      }
      const snapshot = mcp.buildFutuSnapshot(pulled)
      const cachePath = resolve(REPO_ROOT, futuCachePath)
      mcp.writeFutuSnapshot(snapshot, cachePath)
      logger.log(
        `[futu] snapshot ${cachePath} (${pulled.envelopes.length} symbols, ${pulled.failures.length} failures)`,
      )
      const result = await syncFutuJson({
        payload: snapshot,
        dryRun,
        supabase,
        logger,
        nowIso,
      })
      return {
        ...result,
        failures: pulled.failures,
        status: pulled.failures.length || result.status === 'partial' ? 'partial' : result.status,
      }
    },
    options: () => syncOptions({ dryRun, full, logger, supabase, now }),
    observations: () => syncObservations({ dryRun, supabase, logger, nowIso }),
    cqri: () => computeCqriScores({ dryRun, supabase, logger, now }),
  }
}

function summarizeStage(name, result, elapsedMs) {
  const r = result && typeof result === 'object' ? result : {}
  const out = {
    name,
    status: r.status ?? 'ok',
    rows: r.rows ?? null,
    latestDate: r.latestDate ?? null,
    durationMs: Number.isFinite(r.durationMs) ? r.durationMs : elapsedMs,
  }
  if (r.reason != null) out.reason = r.reason
  if (r.reportDate !== undefined) out.reportDate = r.reportDate
  if (Array.isArray(r.failedSources)) out.failedSources = r.failedSources.length
  if (Array.isArray(r.failures)) out.failures = r.failures.length
  if (Array.isArray(r.rejected)) out.rejected = r.rejected.length
  if (Array.isArray(r.missing)) out.missing = r.missing.length
  return out
}

function overallStatus(stages) {
  if (stages.some((stage) => stage.status === 'error')) return 'error'
  if (stages.some((stage) => stage.status === 'partial')) return 'partial'
  return 'ok'
}

/**
 * Run the selected stages in the fixed STAGE_ORDER. Stage functions, Supabase
 * client, and the clock can all be injected so the pipeline is testable
 * offline. A thrown stage never stops the run; its error is captured instead.
 */
export async function runOrchestrator({
  dryRun = false,
  full = false,
  only = null,
  futuFile = null,
  futuPayload = null,
  futuToken = process.env.FUTU_MCP_TOKEN ?? null,
  futuTokenResolver = resolveFutuAccessToken,
  futuCachePath = process.env.FUTU_CACHE_PATH ?? 'data/futu/latest.json',
  futuOauthCachePath = process.env.FUTU_OAUTH_CACHE ?? 'data/futu/oauth.json',
  futuMcp = null,
  logger = console,
  supabase = null,
  now = new Date(),
  nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
  stageFns = {},
  applyExitCode = false,
} = {}) {
  const started = Date.now()
  const selected = pickStages(only)
  const defaults = defaultStageFunctions({
    dryRun,
    full,
    futuFile,
    futuPayload,
    futuToken,
    futuTokenResolver,
    futuOauthCachePath,
    futuCachePath,
    futuMcp,
    logger,
    supabase,
    now,
    nowIso,
  })

  const stages = []
  for (const name of selected) {
    const stageFn = stageFns[name] ?? defaults[name]
    const stageStarted = Date.now()
    try {
      const result = await stageFn()
      stages.push(summarizeStage(name, result, Date.now() - stageStarted))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const label = `[${name}]`
      if (typeof logger.error === 'function') logger.error(`${label} stage failed: ${message}`)
      stages.push({
        name,
        status: 'error',
        rows: null,
        latestDate: null,
        durationMs: Date.now() - stageStarted,
        error: message,
      })
    }
  }

  const status = overallStatus(stages)
  const summary = {
    status,
    dryRun,
    full,
    stages,
    startedAt: nowIso,
    durationMs: Date.now() - started,
  }
  if (applyExitCode && FAILING_STATUSES.has(status)) process.exitCode = 1
  return summary
}

const stderrLogger = {
  log: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
}

async function main() {
  let options
  try {
    options = parseOrchestratorArgs()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(USAGE)
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.error(USAGE)
    return
  }

  const logger = options.json ? stderrLogger : console
  // Fill SUPABASE_* from .env once; each stage resolves the vars its own way.
  loadEnvFile(REPO_ROOT)
  ensureNetworkProxy(import.meta.url)
  try {
    const summary = await runOrchestrator({
      dryRun: options.dryRun,
      full: options.full,
      only: options.only,
      futuFile: options.futuFile,
      logger,
      applyExitCode: true,
    })
    const line = JSON.stringify(summary)
    if (options.json) process.stdout.write(`${line}\n`)
    else console.log(line)
  } catch (err) {
    logger.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
