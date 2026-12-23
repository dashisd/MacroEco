#!/usr/bin/env node
/**
 * FUTU MCP login CLI.
 *
 *   node scripts/futu-auth.mjs                 # one-time browser consent
 *   node scripts/futu-auth.mjs --status        # expiry info, no secrets
 *   node scripts/futu-auth.mjs --refresh       # force a token refresh
 *   node scripts/futu-auth.mjs --manual        # headless: paste redirect URL
 *
 * Options: --no-browser --port=<n> --scope=<scopes> --cache=<path>
 *          --timeout=<seconds> --json -h|--help
 */
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import {
  DEFAULT_FUTU_OAUTH_CACHE,
  DEFAULT_FUTU_LOOPBACK_PORT,
  DEFAULT_FUTU_REDIRECT_URI,
  DEFAULT_FUTU_SCOPE,
  applyTokenResponse,
  describeOAuthCache,
  discoverFutuOAuthMetadata,
  performFutuOAuthLogin,
  readOAuthCache,
  refreshFutuAccessToken,
  writeOAuthCache,
} from './sync/futu-oauth.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const USAGE = `usage: node scripts/futu-auth.mjs [options]

  (no flags)          run the browser consent flow and cache the refresh token
  --status            print token status (never prints token values)
  --refresh           force a refresh using the cached refresh_token
  --manual            do not start a loopback listener; paste the redirect URL
  --no-browser        print the URL instead of opening a browser
  --port=<n>          loopback port (default ${DEFAULT_FUTU_LOOPBACK_PORT};
                      falls back to a free port if it is busy or reserved)
  --scope=<scopes>    requested scope (default ${DEFAULT_FUTU_SCOPE})
  --cache=<path>      credential cache (default ${DEFAULT_FUTU_OAUTH_CACHE})
  --timeout=<sec>     consent timeout (default 300)
  --json              machine-readable output
  -h, --help          show this help
`

export function parseAuthArgs(argv = process.argv.slice(2)) {
  const options = {
    mode: 'login',
    manual: false,
    openBrowser: true,
    port: DEFAULT_FUTU_LOOPBACK_PORT,
    scope: DEFAULT_FUTU_SCOPE,
    cachePath: DEFAULT_FUTU_OAUTH_CACHE,
    timeoutMs: 300000,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--status') options.mode = 'status'
    else if (arg === '--refresh') options.mode = 'refresh'
    else if (arg === '--manual') options.manual = true
    else if (arg === '--no-browser') options.openBrowser = false
    else if (arg === '--json') options.json = true
    else if (arg === '-h' || arg === '--help') options.help = true
    else if (arg.startsWith('--port=')) options.port = Number(arg.slice('--port='.length))
    else if (arg.startsWith('--scope=')) options.scope = arg.slice('--scope='.length)
    else if (arg.startsWith('--cache=')) options.cachePath = arg.slice('--cache='.length)
    else if (arg.startsWith('--timeout=')) options.timeoutMs = Number(arg.slice('--timeout='.length)) * 1000
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
    throw new Error(`invalid --port: ${options.port}`)
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error(`invalid --timeout: ${options.timeoutMs}`)
  }
  if (!options.scope) throw new Error('--scope cannot be empty')
  return options
}

function printStatus(cache, options) {
  const status = describeOAuthCache(cache)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(status)}\n`)
    return status
  }
  if (!status.configured) {
    console.log('FUTU OAuth: not configured (run "npm run auth:futu")')
    return status
  }
  console.log(`FUTU OAuth: ${status.fresh ? 'active' : 'expired'}`)
  console.log(`  client_id:      ${status.client_id}`)
  console.log(`  scope:          ${status.scope}`)
  console.log(`  redirect_uri:   ${status.redirect_uri}`)
  console.log(`  expires_at:     ${status.expires_at}`)
  console.log(
    `  expires_in:     ${status.expires_in_seconds == null ? 'unknown' : `${status.expires_in_seconds}s`}`,
  )
  console.log(`  refresh_token:  ${status.refreshable ? 'usable' : 'missing/expired'}`)
  if (status.refresh_token_expires_at) {
    console.log(`  refresh_expire: ${status.refresh_token_expires_at}`)
  }
  if (status.needs_relogin) {
    console.log('')
    console.log('Both tokens are unusable: run "npm run auth:futu" to re-authorize.')
    console.log('If the Codex FUTU connector also reports reauthentication, run "codex mcp login futu".')
  }
  return status
}

async function main() {
  let options
  try {
    options = parseAuthArgs()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(USAGE)
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }

  const cachePath = resolve(options.cachePath)
  if (options.mode === 'status') {
    printStatus(readOAuthCache(cachePath), options)
    return
  }

  if (options.mode === 'refresh') {
    const cache = readOAuthCache(cachePath)
    if (!cache?.refresh_token) {
      console.error('no cached refresh_token; run "npm run auth:futu" first')
      process.exitCode = 1
      return
    }
    const metadata = await discoverFutuOAuthMetadata()
    let payload
    try {
      payload = await refreshFutuAccessToken({
        tokenEndpoint: cache.token_endpoint ?? metadata.token_endpoint,
        clientId: cache.client_id,
        refreshToken: cache.refresh_token,
        resource: cache.resource,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/invalid_grant/.test(message)) {
        throw new Error(
          `${message} - the cached refresh token can no longer be renewed; run "npm run auth:futu" to re-authorize.`,
        )
      }
      throw err
    }
    const next = applyTokenResponse(cache, payload)
    writeOAuthCache(cachePath, next)
    printStatus(next, options)
    return
  }

  const redirectUri = `http://127.0.0.1:${options.port}/callback`
  const cache = await performFutuOAuthLogin({
    cachePath,
    redirectUri,
    scope: options.scope,
    openInBrowser: options.openBrowser,
    manual: options.manual,
    timeoutMs: options.timeoutMs,
    spawnImpl: spawn,
  })
  printStatus(cache, options)
  if (!options.json) {
    console.log('')
    console.log('Next: npm run sync:all  (the futu stage refreshes the token automatically)')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}

export { REPO_ROOT, DEFAULT_FUTU_REDIRECT_URI }
