/**
 * Node's built-in fetch (undici) ignores the operating-system proxy. On
 * networks where Yahoo Finance blocks the direct egress IP — common behind a
 * local Clash/V2Ray/system proxy — every Yahoo request would come back 403
 * even though a browser on the same machine reaches the same URL fine.
 *
 * Node 24+ honours a proxy only when the proxy env vars are present *and*
 * NODE_USE_ENV_PROXY=1 was set before the process started, so runtime mutation
 * of process.env is not enough. This helper detects the proxy (env first, then
 * the Windows/macOS system settings) and re-launches the same entry script with
 * the right environment. When no proxy is configured it is a no-op.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROXY_ENV_KEYS = [
  'MACRO_ECO_PROXY',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
]
const NO_PROXY_DEFAULT = 'localhost,127.0.0.1,::1'

/**
 * Well-known local proxy ports, most common first. The proxy client can keep
 * listening after the user switches off "system proxy", so the registry check
 * alone is not enough on this machine.
 */
const LOCAL_PROXY_PORTS = [7897, 7890, 7891, 7892, 10808, 10809, 1080, 8889]

function normaliseProxy(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const url = new URL(withScheme)
    if (!url.hostname) return null
    // undici's env-proxy agent speaks HTTP CONNECT, not SOCKS.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function windowsSystemProxy() {
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    )
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)
    if (!enabled || Number.parseInt(enabled[1], 16) !== 1) return null
    const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out)
    if (!server) return null
    const raw = server[1].trim()
    if (!raw) return null
    if (raw.includes('=')) {
      const map = new Map()
      for (const chunk of raw.split(';')) {
        const [scheme, address] = chunk.split('=')
        if (scheme && address) map.set(scheme.trim().toLowerCase(), address.trim())
      }
      // Prefer the https entry; undici tunnels both schemes with CONNECT.
      return map.get('https') ?? map.get('http') ?? null
    }
    return raw
  } catch {
    return null
  }
}

function windowsListeningProxy() {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    })
    const listening = new Set()
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)\s+\S+\s+LISTENING/i.exec(line)
      if (match) listening.add(Number(match[1]))
    }
    const port = LOCAL_PROXY_PORTS.find((p) => listening.has(p))
    return port ? `127.0.0.1:${port}` : null
  } catch {
    return null
  }
}

function macSystemProxy() {
  try {
    const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 5000 })
    const enabled = /HTTPSEnable\s*:\s*1/.test(out)
    if (!enabled) return null
    const host = /HTTPSProxy\s*:\s*(\S+)/.exec(out)?.[1]
    const port = /HTTPSPort\s*:\s*(\d+)/.exec(out)?.[1]
    return host && port ? `${host}:${port}` : null
  } catch {
    return null
  }
}

/** Proxy URL from the environment, then from the OS settings; null if none. */
export function resolveProxyUrl(env = process.env) {
  for (const key of PROXY_ENV_KEYS) {
    const value = normaliseProxy(env[key])
    if (value) return value
  }
  const system =
    process.platform === 'win32' ? windowsSystemProxy() : process.platform === 'darwin' ? macSystemProxy() : null
  if (normaliseProxy(system)) return normaliseProxy(system)
  // Windows: fall back to a local proxy listener when the system proxy is off.
  if (process.platform === 'win32') {
    const local = windowsListeningProxy()
    if (local) return normaliseProxy(local)
  }
  return null
}

/**
 * Re-run the current CLI entry with NODE_USE_ENV_PROXY=1 so fetch() uses the
 * detected proxy. Only call this from a CLI entry point (never from a module
 * that a test imports), because it terminates the current process on success.
 *
 * @param {string} entryUrl `import.meta.url` of the entry script
 * @returns {false} when no relaunch was needed
 */
export function ensureNetworkProxy(entryUrl, { argv = process.argv.slice(2) } = {}) {
  if (process.env.NODE_USE_ENV_PROXY === '1') return false
  const proxy = resolveProxyUrl()
  if (!proxy) return false

  const env = {
    ...process.env,
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    HTTP_PROXY: proxy,
    http_proxy: proxy,
    NODE_USE_ENV_PROXY: '1',
  }
  if (!env.NO_PROXY && !env.no_proxy) env.NO_PROXY = NO_PROXY_DEFAULT

  process.stderr.write(`[net] routing outbound fetch through proxy ${proxy}\n`)
  const child = spawnSync(process.execPath, [fileURLToPath(entryUrl), ...argv], {
    stdio: 'inherit',
    env,
    windowsHide: true,
  })
  if (child.error) {
    process.stderr.write(`[net] proxy relaunch failed: ${child.error.message}\n`)
    process.exit(1)
  }
  process.exit(child.status ?? 1)
}
