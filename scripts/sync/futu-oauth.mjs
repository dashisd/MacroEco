/**
 * FUTU MCP OAuth 2.1 helper (authorization code + PKCE + refresh token).
 *
 * FUTU's MCP endpoint does not issue long-lived static API keys: clients
 * register dynamically (RFC 7591), run an authorization-code flow with PKCE
 * (S256), and then keep refreshing a short-lived access token. A manually
 * copied bearer token therefore expires; this module performs the one-time
 * browser consent, caches the refresh token under `data/futu/oauth.json`
 * (git-ignored), and refreshes silently on later runs.
 *
 *   npm run auth:futu            # one-time browser consent
 *   npm run auth:futu:status     # show expiry without printing secrets
 *
 * Set FUTU_MCP_TOKEN in the environment to override the cache (useful for CI
 * or a token pasted from the Codex connector).
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'

export const FUTU_OAUTH_METADATA_URL =
  'https://mcp.futunn.com/.well-known/oauth-authorization-server'
// RFC 9728 protected-resource metadata declares `resource` as the origin,
// not the /mcp transport path; RFC 8707 audience values must match it.
export const FUTU_MCP_RESOURCE = 'https://mcp.futunn.com'
export const DEFAULT_FUTU_OAUTH_CACHE = 'data/futu/oauth.json'
export const DEFAULT_FUTU_LOOPBACK_PORT = 38765
export const DEFAULT_FUTU_REDIRECT_URI = `http://127.0.0.1:${DEFAULT_FUTU_LOOPBACK_PORT}/callback`
export const DEFAULT_FUTU_SCOPE = 'quote:read'
export const DEFAULT_FUTU_CLIENT_NAME = 'macroeco-sync'

/** Used when metadata discovery is unreachable; mirrors the live document. */
export const FUTU_OAUTH_FALLBACK_METADATA = Object.freeze({
  issuer: 'https://mcp.futunn.com',
  authorization_endpoint: 'https://webapi.futunn.com/oauth2/authorize/confirm',
  token_endpoint: 'https://webapi.futunn.com/oauth2/token',
  registration_endpoint: 'https://webapi.futunn.com/oauth2/register',
  code_challenge_methods_supported: ['S256'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none'],
})

const REFRESH_SKEW_MS = 120_000
/** A lock older than this is assumed to belong to a crashed process. */
const REFRESH_LOCK_STALE_MS = 120_000
/** How long a caller waits for a concurrent refresh to finish. */
const REFRESH_LOCK_WAIT_MS = 60_000

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const LOCK_POLL_MS = 250

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** RFC 7636 verifier/challenge pair (S256). */
export function createPkcePair() {
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, method: 'S256' }
}

export function createState() {
  return base64url(randomBytes(24))
}

async function readJsonResponse(res) {
  const text = typeof res.text === 'function' ? await res.text() : ''
  if (!text) return { payload: null, text: '' }
  try {
    return { payload: JSON.parse(text), text }
  } catch {
    return { payload: null, text }
  }
}

/** Fetch the authorization-server metadata, falling back to known endpoints. */
export async function discoverFutuOAuthMetadata({
  metadataUrl = FUTU_OAUTH_METADATA_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this runtime')
  try {
    const res = await fetchImpl(metadataUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const { payload } = await readJsonResponse(res)
    if (res.ok && payload?.token_endpoint && payload?.authorization_endpoint) {
      return { ...FUTU_OAUTH_FALLBACK_METADATA, ...payload }
    }
  } catch {
    /* fall through to the static endpoints */
  }
  return { ...FUTU_OAUTH_FALLBACK_METADATA }
}

/** Dynamic client registration (RFC 7591). Public client, no secret. */
export async function registerFutuOAuthClient({
  metadata = FUTU_OAUTH_FALLBACK_METADATA,
  redirectUri = DEFAULT_FUTU_REDIRECT_URI,
  clientName = DEFAULT_FUTU_CLIENT_NAME,
  scope = DEFAULT_FUTU_SCOPE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
} = {}) {
  const endpoint = metadata.registration_endpoint
  if (!endpoint) throw new Error('FUTU OAuth metadata has no registration_endpoint')
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const { payload, text } = await readJsonResponse(res)
  if (!res.ok || !payload?.client_id) {
    const detail = payload?.error_description || payload?.error || text.slice(0, 200)
    throw new Error(`FUTU client registration failed (HTTP ${res.status}): ${detail || 'no client_id'}`)
  }
  return {
    client_id: payload.client_id,
    redirect_uris: payload.redirect_uris ?? [redirectUri],
    scope: payload.scope ?? scope,
    registration_client_uri: payload.registration_client_uri ?? null,
  }
}

/** Build the browser consent URL. `resource` binds the grant to the MCP server. */
export function buildFutuAuthorizeUrl({
  metadata = FUTU_OAUTH_FALLBACK_METADATA,
  clientId,
  redirectUri = DEFAULT_FUTU_REDIRECT_URI,
  scope = DEFAULT_FUTU_SCOPE,
  state,
  codeChallenge,
  resource = FUTU_MCP_RESOURCE,
}) {
  if (!clientId) throw new Error('buildFutuAuthorizeUrl needs a clientId')
  if (!state) throw new Error('buildFutuAuthorizeUrl needs a state')
  if (!codeChallenge) throw new Error('buildFutuAuthorizeUrl needs a codeChallenge')
  const endpoint = metadata.authorization_endpoint
  if (!endpoint) throw new Error('FUTU OAuth metadata has no authorization_endpoint')
  const url = new URL(endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', scope)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (resource) url.searchParams.set('resource', resource)
  return url.toString()
}

async function postTokenRequest({ endpoint, params, fetchImpl, timeoutMs, label }) {
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const { payload, text } = await readJsonResponse(res)
  if (!res.ok || payload?.error) {
    const detail =
      payload?.error && payload?.error_description
        ? `${payload.error}: ${payload.error_description}`
        : payload?.error_description || payload?.error || text.slice(0, 200)
    throw new Error(`FUTU OAuth ${label} failed (HTTP ${res.status}): ${detail || 'unknown error'}`)
  }
  if (!payload?.access_token) {
    throw new Error(`FUTU OAuth ${label} returned no access_token`)
  }
  return payload
}

export async function exchangeFutuAuthorizationCode({
  metadata = FUTU_OAUTH_FALLBACK_METADATA,
  clientId,
  code,
  codeVerifier,
  redirectUri = DEFAULT_FUTU_REDIRECT_URI,
  resource = FUTU_MCP_RESOURCE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
}) {
  const endpoint = metadata.token_endpoint
  if (!endpoint) throw new Error('FUTU OAuth metadata has no token_endpoint')
  return postTokenRequest({
    endpoint,
    params: {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      ...(resource ? { resource } : {}),
    },
    fetchImpl,
    timeoutMs,
    label: 'code exchange',
  })
}

export async function refreshFutuAccessToken({
  tokenEndpoint,
  clientId,
  refreshToken,
  resource = FUTU_MCP_RESOURCE,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
}) {
  if (!tokenEndpoint) throw new Error('refreshFutuAccessToken needs a tokenEndpoint')
  if (!refreshToken) throw new Error('refreshFutuAccessToken needs a refreshToken')
  return postTokenRequest({
    endpoint: tokenEndpoint,
    params: {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      ...(resource ? { resource } : {}),
    },
    fetchImpl,
    timeoutMs,
    label: 'refresh',
  })
}

export function readOAuthCache(path = DEFAULT_FUTU_OAUTH_CACHE) {
  const abs = resolve(path)
  if (!existsSync(abs)) return null
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Persist the token cache atomically.
 *
 * FUTU rotates the refresh token on every refresh, so a process that dies
 * mid-write would leave a truncated credential that can never be refreshed
 * again (the server answers `invalid_grant: sig is invalid`). Write to a
 * sibling temp file, fsync it, then rename over the live file.
 */
export function writeOAuthCache(path, cache) {
  const abs = resolve(path)
  mkdirSync(dirname(abs), { recursive: true })
  const body = `${JSON.stringify(cache, null, 2)}\n`
  const tmp = `${abs}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd = null
  try {
    fd = openSync(tmp, 'w', 0o600)
    writeFileSync(fd, body, { encoding: 'utf8' })
    try {
      fsyncSync(fd)
    } catch {
      /* best effort: not every filesystem supports fsync */
    }
    closeSync(fd)
    fd = null
    renameSync(tmp, abs)
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    // Fall back to a plain write rather than losing the rotated token.
    writeFileSync(abs, body, { encoding: 'utf8', mode: 0o600 })
  }
  try {
    chmodSync(abs, 0o600)
  } catch {
    /* Windows: POSIX modes are a no-op */
  }
  return abs
}

/**
 * Serialize refresh-token rotation across processes.
 *
 * Two overlapping syncs (a manual run plus the scheduled one) that both
 * redeem the same refresh token make FUTU treat the second redemption as
 * reuse and revoke the whole token family. The lock file keeps rotation
 * single-flight; `fn` is expected to re-read the cache under the lock.
 */
export async function withFutuRefreshLock(
  cachePath = DEFAULT_FUTU_OAUTH_CACHE,
  fn,
  {
    timeoutMs = REFRESH_LOCK_WAIT_MS,
    staleMs = REFRESH_LOCK_STALE_MS,
    logger = null,
    sleep = delay,
    now = Date.now,
  } = {},
) {
  const abs = resolve(cachePath)
  mkdirSync(dirname(abs), { recursive: true })
  const lockPath = `${abs}.lock`
  const deadline = now() + timeoutMs
  let handle = null
  while (handle === null) {
    try {
      handle = openSync(lockPath, 'wx')
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      let age = 0
      try {
        age = now() - statSync(lockPath).mtimeMs
      } catch {
        age = 0
      }
      if (age > staleMs) {
        logger?.log?.('[futu] removing stale refresh lock')
        try {
          unlinkSync(lockPath)
        } catch {
          /* someone else cleaned it up */
        }
        continue
      }
      if (now() >= deadline) {
        throw new Error(
          `FUTU OAuth refresh is already running (lock: ${lockPath}); another sync is rotating the token. Retry in a moment.`,
        )
      }
      await sleep(LOCK_POLL_MS)
    }
  }
  try {
    try {
      writeFileSync(handle, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    } catch {
      /* lock content is advisory only */
    }
    return await fn()
  } finally {
    try {
      closeSync(handle)
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(lockPath)
    } catch {
      /* ignore */
    }
  }
}

/** Track the refresh token's own lifetime when the server advertises one. */
function refreshTokenExpiresAt(cache, payload, now) {
  const expiresIn = Number(payload?.refresh_token_expires_in)
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    return new Date(now + expiresIn * 1000).toISOString()
  }
  const absolute = payload?.refresh_token_expires_at
  if (typeof absolute === 'string' && Number.isFinite(Date.parse(absolute))) {
    return new Date(Date.parse(absolute)).toISOString()
  }
  return cache?.refresh_token_expires_at ?? null
}

/** Merge a token response into the persisted cache shape. */
export function applyTokenResponse(cache, payload, { now = Date.now() } = {}) {
  const expiresIn = Number(payload.expires_in)
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(now + expiresIn * 1000).toISOString()
      : cache?.expires_at ?? null
  return {
    ...cache,
    access_token: payload.access_token,
    refresh_token: payload.refresh_token ?? cache?.refresh_token ?? null,
    token_type: payload.token_type ?? cache?.token_type ?? 'Bearer',
    scope: payload.scope ?? cache?.scope ?? null,
    expires_at: expiresAt,
    refresh_token_expires_at: refreshTokenExpiresAt(cache, payload, now),
    updated_at: new Date(now).toISOString(),
  }
}

export function isTokenFresh(cache, { now = Date.now(), skewMs = REFRESH_SKEW_MS } = {}) {
  if (!cache?.access_token || !cache?.expires_at) return false
  const expiresAt = Date.parse(cache.expires_at)
  if (!Number.isFinite(expiresAt)) return false
  return expiresAt - skewMs > now
}

/**
 * Resolve a bearer token for the sync run.
 *
 * Order: FUTU_MCP_TOKEN env override -> cached access token -> refresh.
 * Returns `{ token: null }` when no cache exists so callers can skip the stage;
 * a cache that exists but cannot be refreshed throws, because silently skipping
 * a configured live pull would hide a broken credential.
 */
export async function resolveFutuAccessToken({
  cachePath = DEFAULT_FUTU_OAUTH_CACHE,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  logger = null,
  timeoutMs = 20000,
  lockOptions = {},
} = {}) {
  const envToken = env?.FUTU_MCP_TOKEN
  if (envToken) return { token: envToken, source: 'env', cache: null }

  const cache = readOAuthCache(cachePath)
  if (!cache) return { token: null, source: 'missing', cache: null }

  if (isTokenFresh(cache, { now })) {
    return { token: cache.access_token, source: 'cache', cache }
  }
  if (!cache.refresh_token) {
    throw new Error(
      `FUTU OAuth cache at ${resolve(cachePath)} has no refresh_token and the access token expired; run "npm run auth:futu" again`,
    )
  }

  return withFutuRefreshLock(
    cachePath,
    async () => {
      // Another process may have refreshed while we waited for the lock; reuse
      // its token instead of redeeming our (now stale) refresh token again.
      const latest = readOAuthCache(cachePath) ?? cache
      if (isTokenFresh(latest, { now })) {
        return { token: latest.access_token, source: 'cache', cache: latest }
      }
      if (!latest.refresh_token) {
        throw new Error(
          `FUTU OAuth cache at ${resolve(cachePath)} has no refresh_token and the access token expired; run "npm run auth:futu" again`,
        )
      }
      logger?.log?.('[futu] access token expired, refreshing via OAuth refresh_token')
      let payload
      try {
        payload = await refreshFutuAccessToken({
          tokenEndpoint: latest.token_endpoint,
          clientId: latest.client_id,
          refreshToken: latest.refresh_token,
          resource: latest.resource ?? FUTU_MCP_RESOURCE,
          fetchImpl,
          timeoutMs,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (/invalid_grant/.test(message)) {
          throw new Error(
            `${message} - FUTU rejected the cached refresh token, so it cannot be renewed automatically. Run "npm run auth:futu" (and "codex mcp login futu" for the Codex connector) to re-authorize.`,
          )
        }
        throw err
      }
      const next = applyTokenResponse(latest, payload, { now })
      writeOAuthCache(cachePath, next)
      return { token: next.access_token, source: 'refresh', cache: next }
    },
    { logger, ...lockOptions },
  )
}

/** Parse a pasted redirect URL (or bare code) from the manual login fallback. */
export function parseRedirectInput(input, { expectedState = null } = {}) {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('empty authorization input')
  let code = text
  let state = null
  try {
    const url = new URL(text)
    code = url.searchParams.get('code') ?? ''
    state = url.searchParams.get('state')
    const error = url.searchParams.get('error')
    if (error) {
      const description = url.searchParams.get('error_description')
      throw new Error(`authorization rejected: ${description || error}`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('authorization rejected')) throw err
    /* not a URL: treat the input as a bare code */
  }
  if (!code) throw new Error('no authorization code in input')
  if (expectedState && state && state !== expectedState) {
    throw new Error('authorization state mismatch')
  }
  return { code, state }
}

/**
 * Bind a throwaway listener to learn whether a loopback port is usable.
 * Returns the bound port, or null when the bind fails (in use, reserved, ...).
 */
function probeLoopbackPort(port, { host = '127.0.0.1' } = {}) {
  return new Promise((res) => {
    const server = createServer()
    server.once('error', () => res(null))
    server.listen(port, host, () => {
      const address = server.address()
      const bound = address && typeof address === 'object' ? address.port : port
      server.close(() => res(bound))
    })
  })
}

/**
 * Return a redirect URI whose loopback port can actually be bound. Windows
 * sometimes reserves a port range (e.g. Hyper-V), which makes listen() fail
 * with EACCES on an otherwise free port; a busy port fails with EADDRINUSE.
 * In both cases we fall back to an ephemeral free port so a fresh
 * `npm run auth:futu` keeps working without manual --port juggling.
 */
export async function resolveLoopbackRedirectUri(redirectUri, { logger = null } = {}) {
  let url
  try {
    url = new URL(redirectUri)
  } catch {
    return redirectUri
  }
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return redirectUri
  const desiredPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!Number.isInteger(desiredPort) || desiredPort <= 0) return redirectUri
  const bound = await probeLoopbackPort(desiredPort, { host: url.hostname })
  if (bound === desiredPort) return redirectUri
  const freePort = await probeLoopbackPort(0, { host: url.hostname })
  if (!freePort) return redirectUri
  url.port = String(freePort)
  logger?.log?.(`[futu-auth] port ${desiredPort} is unavailable; using ${freePort} instead`)
  return url.toString()
}

/**
 * Local loopback receiver for the OAuth redirect (RFC 8252 native app flow).
 * Returns `{ redirectUri, waitForCode, close }`.
 */
export function startLoopbackReceiver({
  port = DEFAULT_FUTU_LOOPBACK_PORT,
  path = '/callback',
  host = '127.0.0.1',
  timeoutMs = 300000,
  expectedState = null,
  logger = null,
} = {}) {
  let settle
  let fail
  const done = new Promise((res, rej) => {
    settle = res
    fail = rej
  })
  let timer = null
  let closed = false

  const server = createServer((req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', `http://${host}:${port}`)
    } catch {
      res.writeHead(400).end('bad request')
      return
    }
    if (url.pathname !== path) {
      res.writeHead(404).end('not found')
      return
    }
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (error) {
      const description = url.searchParams.get('error_description') ?? error
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<h2>FUTU authorization failed</h2><p>${description}</p>`)
      fail(new Error(`authorization rejected: ${description}`))
      return
    }
    if (!code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h2>Missing authorization code</h2>')
      return
    }
    const state = url.searchParams.get('state')
    if (expectedState && state !== expectedState) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h2>State mismatch</h2>')
      fail(new Error('authorization state mismatch'))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<h2>FUTU 授权成功</h2><p>可以关闭此页面并回到终端。</p>',
    )
    settle({ code, state })
  })

  const listening = new Promise((res, rej) => {
    server.once('error', (err) => {
      const code = err?.code
      rej(
        new Error(
          code === 'EADDRINUSE'
            ? `port ${port} is already in use; pass --port=<free port>`
            : `cannot listen on ${host}:${port}: ${err.message}`,
        ),
      )
    })
    server.listen(port, host, () => res())
  })

  const waitForCode = (async () => {
    await listening
    timer = setTimeout(() => {
      fail(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for the OAuth redirect`))
    }, timeoutMs)
    timer.unref?.()
    try {
      return await done
    } finally {
      close()
    }
  })()

  // A browser may hit the callback before the caller awaits `waitForCode`
  // (e.g. the redirect lands while the CLI is still logging). Attach a no-op
  // handler so a pre-await rejection is not reported as an unhandled
  // rejection; callers that do await still receive the original error.
  waitForCode.catch(() => {})

  function close() {
    if (closed) return
    closed = true
    if (timer) clearTimeout(timer)
    server.close(() => {})
  }

  return {
    // Lazily resolved so port 0 (random free port) reports the real port.
    get redirectUri() {
      const address = server.address()
      const boundPort = address && typeof address === 'object' ? address.port : port
      return `http://${host}:${boundPort}${path}`
    },
    ready: listening,
    waitForCode,
    close,
    get closed() {
      return closed
    },
    logger,
  }
}

function openBrowser(url, { platform = process.platform, spawnImpl = null } = {}) {
  if (!spawnImpl) return false
  try {
    // On Windows, `cmd /c start` re-parses the URL: the `&` between OAuth
    // query parameters would end the command, so the browser would open a
    // truncated URL (missing client_id). rundll32 forwards the argument to
    // the URL handler verbatim, with no shell re-parsing.
    if (platform === 'win32') {
      spawnImpl('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref()
    } else if (platform === 'darwin') {
      spawnImpl('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawnImpl('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
    return true
  } catch {
    return false
  }
}

/**
 * One-time interactive login: register (if needed), open the consent page,
 * catch the redirect on loopback, exchange the code, and persist the tokens.
 */
export async function performFutuOAuthLogin({
  cachePath = DEFAULT_FUTU_OAUTH_CACHE,
  redirectUri = DEFAULT_FUTU_REDIRECT_URI,
  scope = DEFAULT_FUTU_SCOPE,
  resource = FUTU_MCP_RESOURCE,
  clientName = DEFAULT_FUTU_CLIENT_NAME,
  openInBrowser = true,
  manual = false,
  allowPortFallback = true,
  timeoutMs = 300000,
  fetchImpl = globalThis.fetch,
  logger = console,
  now = Date.now(),
  stdin = process.stdin,
  spawnImpl = null,
} = {}) {
  const metadata = await discoverFutuOAuthMetadata({ fetchImpl })
  const existing = readOAuthCache(cachePath)

  // An explicit non-default redirect wins over the cached one; otherwise keep
  // using the registered redirect so the cached client_id stays valid.
  const explicitRedirect = redirectUri !== DEFAULT_FUTU_REDIRECT_URI
  let desiredRedirect = explicitRedirect ? redirectUri : existing?.redirect_uri ?? redirectUri
  if (!manual && allowPortFallback) {
    desiredRedirect = await resolveLoopbackRedirectUri(desiredRedirect, { logger })
  }

  let clientId = existing?.client_id ?? null
  let effectiveRedirect = desiredRedirect
  if (!clientId || (existing?.redirect_uri && existing.redirect_uri !== desiredRedirect)) {
    logger.log?.(`[futu-auth] registering OAuth client at ${metadata.registration_endpoint}`)
    const registration = await registerFutuOAuthClient({
      metadata,
      redirectUri: desiredRedirect,
      clientName,
      scope,
      fetchImpl,
    })
    clientId = registration.client_id
    effectiveRedirect = desiredRedirect
  }

  const pkce = createPkcePair()
  const state = createState()
  const authorizeUrl = buildFutuAuthorizeUrl({
    metadata,
    clientId,
    redirectUri: effectiveRedirect,
    scope,
    state,
    codeChallenge: pkce.challenge,
    resource,
  })

  let code
  if (manual) {
    logger.log?.('[futu-auth] open this URL, approve access, then paste the full redirect URL:')
    logger.log?.(authorizeUrl)
    const readline = await import('node:readline/promises')
    const rl = readline.createInterface({ input: stdin, output: process.stdout })
    try {
      const answer = await rl.question('redirect URL> ')
      ;({ code } = parseRedirectInput(answer, { expectedState: state }))
    } finally {
      rl.close()
    }
  } else {
    const port = Number(new URL(effectiveRedirect).port || DEFAULT_FUTU_LOOPBACK_PORT)
    const receiver = startLoopbackReceiver({
      port,
      path: new URL(effectiveRedirect).pathname,
      timeoutMs,
      expectedState: state,
      logger,
    })
    logger.log?.('[futu-auth] waiting for browser consent...')
    logger.log?.(authorizeUrl)
    if (openInBrowser) openBrowser(authorizeUrl, { spawnImpl })
    const result = await receiver.waitForCode
    code = result.code
  }

  const tokenPayload = await exchangeFutuAuthorizationCode({
    metadata,
    clientId,
    code,
    codeVerifier: pkce.verifier,
    redirectUri: effectiveRedirect,
    resource,
    fetchImpl,
  })

  const cache = applyTokenResponse(
    {
      version: 1,
      issuer: metadata.issuer ?? null,
      client_id: clientId,
      client_name: clientName,
      redirect_uri: effectiveRedirect,
      scope: tokenPayload.scope ?? scope,
      resource,
      token_endpoint: metadata.token_endpoint,
      obtained_at: new Date(now).toISOString(),
    },
    tokenPayload,
    { now },
  )
  writeOAuthCache(cachePath, cache)
  logger.log?.(`[futu-auth] saved credentials to ${resolve(cachePath)}`)
  return cache
}

/** Secret-free status view for `npm run auth:futu:status`. */
export function describeOAuthCache(cache, { now = Date.now() } = {}) {
  if (!cache) return { configured: false }
  const expiresAt = cache.expires_at ? Date.parse(cache.expires_at) : null
  const refreshExpiresAt = cache.refresh_token_expires_at
    ? Date.parse(cache.refresh_token_expires_at)
    : null
  const fresh = isTokenFresh(cache, { now })
  const refreshUsable =
    Boolean(cache.refresh_token) &&
    !(Number.isFinite(refreshExpiresAt) && refreshExpiresAt <= now)
  return {
    configured: true,
    client_id: cache.client_id ?? null,
    scope: cache.scope ?? null,
    redirect_uri: cache.redirect_uri ?? null,
    expires_at: cache.expires_at ?? null,
    expires_in_seconds:
      Number.isFinite(expiresAt) ? Math.round((expiresAt - now) / 1000) : null,
    fresh,
    refreshable: refreshUsable,
    refresh_token_expires_at: cache.refresh_token_expires_at ?? null,
    refresh_token_expires_in_seconds: Number.isFinite(refreshExpiresAt)
      ? Math.round((refreshExpiresAt - now) / 1000)
      : null,
    needs_relogin: !fresh && !refreshUsable,
    updated_at: cache.updated_at ?? null,
  }
}
