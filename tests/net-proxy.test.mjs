import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureNetworkProxy, resolveProxyUrl } from '../scripts/lib/net-proxy.mjs'

test('resolveProxyUrl normalises a bare host:port into an HTTP proxy URL', () => {
  assert.equal(resolveProxyUrl({ HTTPS_PROXY: '127.0.0.1:7892' }), 'http://127.0.0.1:7892')
})

test('resolveProxyUrl keeps an explicit http:// scheme', () => {
  assert.equal(resolveProxyUrl({ https_proxy: 'http://proxy.local:8080/' }), 'http://proxy.local:8080')
})

test('ensureNetworkProxy is a no-op when the process already has env-proxy support enabled', () => {
  const previous = process.env.NODE_USE_ENV_PROXY
  process.env.NODE_USE_ENV_PROXY = '1'
  try {
    assert.equal(ensureNetworkProxy(import.meta.url), false)
  } finally {
    if (previous === undefined) delete process.env.NODE_USE_ENV_PROXY
    else process.env.NODE_USE_ENV_PROXY = previous
  }
})
