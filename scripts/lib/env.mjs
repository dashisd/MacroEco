import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Fill process.env from <dir>/.env without overriding variables that are
 * already set (non-empty). Shared by every sync/ingest script so the parsing
 * rules live in one place instead of being copy-pasted per script.
 */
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
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] == null || process.env[key] === '') process.env[key] = value
  }
}
