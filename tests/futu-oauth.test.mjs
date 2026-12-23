import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import {
  applyTokenResponse,
  buildFutuAuthorizeUrl,
  createPkcePair,
  describeOAuthCache,
  isTokenFresh,
  parseRedirectInput,
  readOAuthCache,
  resolveFutuAccessToken,
  resolveLoopbackRedirectUri,
  startLoopbackReceiver,
  writeOAuthCache,
} from '../scripts/sync/futu-oauth.mjs'

const METADATA = {
  issuer: 'https://mcp.futunn.com',
  authorization_endpoint: 'https://webapi.futunn.com/oauth2/authorize/confirm',
  token_endpoint: 'https://webapi.futunn.com/oauth2/token',
  registration_endpoint: 'https://webapi.futunn.com/oauth2/register',
}

function tempCache() {
  const dir = mkdtempSync(join(tmpdir(), 'futu-oauth-'))
  return { dir, path: join(dir, 'oauth.json') }
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body)
    },
  }
}

test('createPkcePair emits an RFC 7636 S256 verifier/challenge pair', () => {
  const pair = createPkcePair()
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43,128}$/)
  const expected = createHash('sha256')
    .update(pair.verifier)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  assert.equal(pair.challenge, expected)
  assert.equal(pair.method, 'S256')
  assert.notEqual(createPkcePair().verifier, pair.verifier)
})

test('buildFutuAuthorizeUrl carries PKCE, state and the MCP resource', () => {
  const url = new URL(
    buildFutuAuthorizeUrl({
      metadata: METADATA,
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:38765/callback',
      scope: 'quote:read',
      state: 'state-1',
      codeChallenge: 'challenge-1',
    }),
  )
  assert.equal(url.origin + url.pathname, METADATA.authorization_endpoint)
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('client_id'), 'client-1')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:38765/callback')
  assert.equal(url.searchParams.get('scope'), 'quote:read')
  assert.equal(url.searchParams.get('state'), 'state-1')
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-1')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('resource'), 'https://mcp.futunn.com')
})

test('parseRedirectInput accepts URLs and bare codes and rejects state mismatch', () => {
  assert.deepEqual(
    parseRedirectInput('http://127.0.0.1:38765/callback?code=abc&state=s1', { expectedState: 's1' }),
    { code: 'abc', state: 's1' },
  )
  assert.deepEqual(parseRedirectInput('  abc123  '), { code: 'abc123', state: null })
  assert.throws(
    () => parseRedirectInput('http://127.0.0.1:38765/callback?code=abc&state=bad', { expectedState: 's1' }),
    /state mismatch/,
  )
  assert.throws(
    () => parseRedirectInput('http://127.0.0.1:38765/callback?error=access_denied&error_description=nope'),
    /access_denied|nope/,
  )
})

test('resolveFutuAccessToken prefers FUTU_MCP_TOKEN over the cache', async () => {
  const resolved = await resolveFutuAccessToken({
    env: { FUTU_MCP_TOKEN: 'env-token' },
    cachePath: 'does-not-matter.json',
  })
  assert.equal(resolved.token, 'env-token')
  assert.equal(resolved.source, 'env')
})

test('resolveFutuAccessToken reports missing credentials without throwing', async () => {
  const { dir, path } = tempCache()
  try {
    const resolved = await resolveFutuAccessToken({ env: {}, cachePath: path })
    assert.equal(resolved.token, null)
    assert.equal(resolved.source, 'missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveFutuAccessToken reuses a fresh cached token without network calls', async () => {
  const { dir, path } = tempCache()
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      token_endpoint: METADATA.token_endpoint,
      access_token: 'cached-token',
      refresh_token: 'refresh-1',
      expires_at: new Date(now + 3600_000).toISOString(),
    })
    let called = false
    const resolved = await resolveFutuAccessToken({
      env: {},
      cachePath: path,
      now,
      fetchImpl: async () => {
        called = true
        throw new Error('must not call the network')
      },
    })
    assert.equal(resolved.token, 'cached-token')
    assert.equal(resolved.source, 'cache')
    assert.equal(called, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveFutuAccessToken refreshes an expired token and persists the rotation', async () => {
  const { dir, path } = tempCache()
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      token_endpoint: METADATA.token_endpoint,
      access_token: 'stale-token',
      refresh_token: 'refresh-1',
      expires_at: new Date(now - 1000).toISOString(),
    })
    let body = null
    const resolved = await resolveFutuAccessToken({
      env: {},
      cachePath: path,
      now,
      fetchImpl: async (url, init) => {
        assert.equal(url, METADATA.token_endpoint)
        body = new URLSearchParams(init.body)
        return jsonResponse(200, {
          access_token: 'fresh-token',
          refresh_token: 'refresh-2',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'quote:read',
        })
      },
    })
    assert.equal(body.get('grant_type'), 'refresh_token')
    assert.equal(body.get('client_id'), 'client-1')
    assert.equal(body.get('refresh_token'), 'refresh-1')

    assert.equal(resolved.token, 'fresh-token')
    assert.equal(resolved.source, 'refresh')
    const saved = readOAuthCache(path)
    assert.equal(saved.access_token, 'fresh-token')
    assert.equal(saved.refresh_token, 'refresh-2')
    assert.equal(saved.expires_at, new Date(now + 3600_000).toISOString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refresh failures surface the OAuth error description', async () => {
  const { dir, path } = tempCache()
  const now = Date.now()
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      token_endpoint: METADATA.token_endpoint,
      access_token: 'stale-token',
      refresh_token: 'refresh-1',
      expires_at: new Date(now - 1000).toISOString(),
    })
    await assert.rejects(
      () =>
        resolveFutuAccessToken({
          env: {},
          cachePath: path,
          now,
          fetchImpl: async () =>
            jsonResponse(400, {
              error: 'invalid_grant',
              error_description: 'refresh token expired',
            }),
        }),
      /invalid_grant: refresh token expired/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('expired cache without a refresh token asks the user to re-run auth', async () => {
  const { dir, path } = tempCache()
  const now = Date.now()
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      access_token: 'stale-token',
      expires_at: new Date(now - 1000).toISOString(),
    })
    await assert.rejects(
      () => resolveFutuAccessToken({ env: {}, cachePath: path, now }),
      /npm run auth:futu/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyTokenResponse keeps the old refresh token when rotation omits it', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const next = applyTokenResponse(
    { refresh_token: 'refresh-old', expires_at: new Date(now + 10_000).toISOString() },
    { access_token: 'new-access', expires_in: 60 },
    { now },
  )
  assert.equal(next.access_token, 'new-access')
  assert.equal(next.refresh_token, 'refresh-old')
  assert.equal(next.expires_at, new Date(now + 60_000).toISOString())
})

test('isTokenFresh treats tokens inside the refresh skew as stale', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  assert.equal(
    isTokenFresh({ access_token: 't', expires_at: new Date(now + 60_000).toISOString() }, { now }),
    false,
  )
  assert.equal(
    isTokenFresh({ access_token: 't', expires_at: new Date(now + 600_000).toISOString() }, { now }),
    true,
  )
})

test('describeOAuthCache never exposes token values', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const status = describeOAuthCache(
    {
      client_id: 'client-1',
      access_token: 'secret-access',
      refresh_token: 'secret-refresh',
      scope: 'quote:read',
      expires_at: new Date(now + 120_000).toISOString(),
    },
    { now },
  )
  const text = JSON.stringify(status)
  assert.equal(text.includes('secret-access'), false)
  assert.equal(text.includes('secret-refresh'), false)
  assert.equal(status.refreshable, true)
})

test('loopback receiver captures the authorization code and validates state', async () => {
  const receiver = startLoopbackReceiver({ port: 0, timeoutMs: 5000, expectedState: 'state-1' })
  try {
    await receiver.ready
    const ok = await new Promise((res, rej) => {
      const req = request(`${receiver.redirectUri}?code=abc&state=state-1`, (response) => {
        response.resume()
        response.on('end', () => res(response.statusCode))
      })
      req.on('error', rej)
      req.end()
    })
    assert.equal(ok, 200)
    assert.deepEqual(await receiver.waitForCode, { code: 'abc', state: 'state-1' })
  } finally {
    receiver.close()
  }
})

test('resolveLoopbackRedirectUri falls back when the port is taken', async () => {
  const blocker = startLoopbackReceiver({ port: 0, timeoutMs: 5000 })
  await blocker.ready
  try {
    const busy = new URL(blocker.redirectUri).port
    const resolved = await resolveLoopbackRedirectUri(`http://127.0.0.1:${busy}/callback`)
    const url = new URL(resolved)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.pathname, '/callback')
    assert.notEqual(url.port, busy)
    assert.ok(Number(url.port) > 0)
  } finally {
    blocker.close()
  }
})

test('loopback receiver rejects a mismatched state', async () => {
  const receiver = startLoopbackReceiver({ port: 0, timeoutMs: 5000, expectedState: 'state-1' })
  try {
    await receiver.ready
    await new Promise((res, rej) => {
      const req = request(`${receiver.redirectUri}?code=abc&state=evil`, (response) => {
        response.resume()
        response.on('end', res)
      })
      req.on('error', rej)
      req.end()
    })
    await assert.rejects(() => receiver.waitForCode, /state mismatch/)
  } finally {
    receiver.close()
  }
})

test('writeOAuthCache replaces the file atomically without leaving temp files', () => {
  const { dir, path } = tempCache()
  try {
    writeOAuthCache(path, { access_token: 'a1', refresh_token: 'r1' })
    writeOAuthCache(path, { access_token: 'a2', refresh_token: 'r2' })
    assert.equal(readOAuthCache(path).refresh_token, 'r2')
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('withFutuRefreshLock serializes concurrent rotation and reuses the first token', async () => {
  const { dir, path } = tempCache()
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      token_endpoint: METADATA.token_endpoint,
      access_token: 'stale-token',
      refresh_token: 'refresh-1',
      expires_at: new Date(now - 1000).toISOString(),
    })
    let refreshes = 0
    // Poll the lock every ≤5ms instead of the production 250ms so the waiter
    // acquires it immediately after the first rotation releases it.
    const lockOptions = {
      sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 5))),
    }
    const fetchImpl = async () => {
      refreshes += 1
      await new Promise((done) => setTimeout(done, 50))
      return jsonResponse(200, {
        access_token: 'fresh-token',
        refresh_token: 'refresh-2',
        expires_in: 7200,
        token_type: 'Bearer',
      })
    }
    const results = await Promise.all([
      resolveFutuAccessToken({ env: {}, cachePath: path, now, fetchImpl, lockOptions }),
      resolveFutuAccessToken({ env: {}, cachePath: path, now, fetchImpl, lockOptions }),
    ])
    assert.equal(refreshes, 1, 'only one redemption may hit the token endpoint')
    for (const result of results) {
      assert.equal(result.token, 'fresh-token')
    }
    assert.equal(readOAuthCache(path).refresh_token, 'refresh-2')
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.lock')),
      [],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('invalid_grant tells the operator to re-run the consent flow', async () => {
  const { dir, path } = tempCache()
  const now = Date.now()
  try {
    writeOAuthCache(path, {
      client_id: 'client-1',
      token_endpoint: METADATA.token_endpoint,
      access_token: 'stale-token',
      refresh_token: 'refresh-1',
      expires_at: new Date(now - 1000).toISOString(),
    })
    await assert.rejects(
      () =>
        resolveFutuAccessToken({
          env: {},
          cachePath: path,
          now,
          fetchImpl: async () => jsonResponse(400, { error: 'invalid_grant', error_description: 'sig is invalid' }),
        }),
      /npm run auth:futu/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('describeOAuthCache flags a dead refresh token as needing a relogin', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const status = describeOAuthCache(
    {
      client_id: 'client-1',
      access_token: 'a',
      refresh_token: 'r',
      expires_at: new Date(now - 1000).toISOString(),
      refresh_token_expires_at: new Date(now - 1000).toISOString(),
    },
    { now },
  )
  assert.equal(status.fresh, false)
  assert.equal(status.refreshable, false)
  assert.equal(status.needs_relogin, true)
})

test('applyTokenResponse records the refresh token lifetime when provided', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z')
  const next = applyTokenResponse(
    { refresh_token: 'r1' },
    { access_token: 'a1', expires_in: 7200, refresh_token: 'r2', refresh_token_expires_in: 1296000 },
    { now },
  )
  assert.equal(next.refresh_token_expires_at, new Date(now + 1296000_000).toISOString())
})

