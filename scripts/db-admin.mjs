/**
 * Unified DB admin CLI for the MacroEco Supabase project (service-role writes).
 *
 *   node scripts/db-admin.mjs list [table]
 *   node scripts/db-admin.mjs upsert <table> --json '<json-array>' --on-conflict 'col1,col2'
 *   node scripts/db-admin.mjs upsert <table> --file rows.json --on-conflict 'col1,col2'
 *   node scripts/db-admin.mjs delete <table> --where 'col=value' [--dry-run] [--yes]
 *
 * `delete` always prints the affected row count first; it needs `--yes` to
 * actually delete, and `--dry-run` never writes. Reads SUPABASE_URL (or
 * VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY from the environment / .env.
 * Secrets are never printed.
 */
import { createClient } from '@supabase/supabase-js'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function loadEnvFile(dir = '.') {
  const path = resolve(dir, '.env')
  if (!existsSync(path)) return
  const text = readFileSync(path, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value
  }
}

export function parseArgs(argv) {
  const args = argv.slice(2)
  const command = args[0] ?? null
  const table = args[1] ?? null
  const flags = {
    where: null,
    json: null,
    file: null,
    onConflict: null,
    dryRun: false,
    yes: false,
    limit: 10,
  }
  for (let i = 2; i < args.length; i++) {
    const a = args[i]
    const next = () => args[++i]
    if (a === '--where') flags.where = next()
    else if (a === '--json') flags.json = next()
    else if (a === '--file') flags.file = next()
    else if (a === '--on-conflict') flags.onConflict = next()
    else if (a === '--limit') flags.limit = Number(next())
    else if (a === '--dry-run') flags.dryRun = true
    else if (a === '--yes') flags.yes = true
  }
  return { command, table, flags }
}

export function resolveDelete({ dryRun, yes }) {
  if (dryRun) return 'dry-run'
  if (yes) return 'execute'
  return 'abort'
}

export function assertSafeTable(table) {
  if (!table || !/^[a-z_][a-z0-9_]*$/.test(table)) {
    throw new Error(`invalid table name: ${JSON.stringify(table)}`)
  }
}

export function parseWhere(where) {
  if (!where) throw new Error('delete needs --where "col=value"')
  const idx = where.indexOf('=')
  if (idx <= 0) throw new Error('--where must look like col=value')
  const column = where.slice(0, idx).trim()
  let raw = where.slice(idx + 1).trim()
  assertSafeTable(column)
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1)
  }
  const value = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw
  return { column, value }
}

function usage() {
  console.log(
    [
      'usage:',
      '  node scripts/db-admin.mjs list [table] [--limit N]',
      '  node scripts/db-admin.mjs upsert <table> --json \'[...]\' --on-conflict col1,col2',
      '  node scripts/db-admin.mjs upsert <table> --file rows.json --on-conflict col1,col2',
      '  node scripts/db-admin.mjs delete <table> --where col=value [--dry-run] [--yes]',
    ].join('\n'),
  )
}

const KNOWN_TABLES = [
  'indicators',
  'observations',
  'series_1y',
  'events_feedback',
  'report_notes',
  'report_meta',
  'series_ohlc',
  'etf_universe',
  'etf_prices',
  'etf_ratio_series',
]

async function main() {
  const { command, table, flags } = parseArgs(process.argv)
  if (!command) {
    usage()
    process.exit(1)
  }
  if (table) assertSafeTable(table)

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    console.error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
    process.exit(1)
  }
  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })

  if (command === 'list' && !table) {
    console.log('table               rows')
    for (const t of KNOWN_TABLES) {
      const { count, error } = await supabase.from(t).select('*', { count: 'exact', head: true })
      if (error) throw new Error(error.message)
      console.log(`${t.padEnd(20)} ${count}`)
    }
    return
  }

  if (command === 'list' && table) {
    const { count, error: xe } = await supabase.from(table).select('*', { count: 'exact', head: true })
    if (xe) throw new Error(xe.message)
    console.log(`rows: ${count}`)
    const { data: rows, error: re } = await supabase.from(table).select('*').limit(flags.limit)
    if (re) throw new Error(re.message)
    console.log(`sample (limit ${flags.limit}):`)
    for (const row of rows ?? []) console.log(' ', JSON.stringify(row))
    return
  }

  if (command === 'upsert') {
    if (!table) throw new Error('upsert needs a table')
    if (!flags.onConflict) throw new Error('upsert needs --on-conflict col1,col2')
    const raw = flags.json ?? (flags.file ? readFileSync(resolve(flags.file), 'utf8') : null)
    if (raw == null) throw new Error('upsert needs --json or --file')
    const rows = JSON.parse(raw)
    if (!Array.isArray(rows) || rows.length === 0) throw new Error('expected a non-empty JSON array')
    const { data, error } = await supabase.from(table).upsert(rows, { onConflict: flags.onConflict })
    if (error) throw new Error(error.message)
    console.log(`upserted ${table} rows=${rows.length} onConflict=${flags.onConflict}`)
    void data
    return
  }

  if (command === 'delete') {
    if (!table) throw new Error('delete needs a table')
    const { column, value } = parseWhere(flags.where)
    const decision = resolveDelete({ dryRun: flags.dryRun, yes: flags.yes })
    const { count, error: ce } = await supabase
      .from(table)
      .select('*', { count: 'exact', head: true })
      .eq(column, value)
    if (ce) throw new Error(ce.message)
    console.log(`delete ${table} where ${column}=${JSON.stringify(value)} -> ${count} rows`)
    if (decision === 'dry-run') {
      console.log('dry-run: nothing deleted')
      return
    }
    if (decision === 'abort') {
      console.log('aborted: re-run with --yes to delete')
      process.exit(1)
    }
    const { error: de } = await supabase.from(table).delete().eq(column, value)
    if (de) throw new Error(de.message)
    console.log(`deleted ${count} rows`)
    return
  }

  usage()
  process.exit(1)
}

loadEnvFile()
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
