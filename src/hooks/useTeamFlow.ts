import { useCallback, useEffect, useState } from 'react'
import type { TeamFlowPayload } from '../lib/teamFlow'

const STATIC_URL = `${import.meta.env.BASE_URL}data/national-team-flow.json`

export interface TeamFlowState {
  payload: TeamFlowPayload | null
  loading: boolean
  error: string | null
  refresh: () => void
}

/** “国家队”与托底指纹 · 四只沪深300ETF 净申购观察（静态快照，独立于评分）。 */
export function useTeamFlow(enabled = true): TeamFlowState {
  const [payload, setPayload] = useState<TeamFlowPayload | null>(null)
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)

  const refresh = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const res = await fetch(STATIC_URL, { cache: 'no-cache' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = (await res.json()) as TeamFlowPayload
        if (!json || !Array.isArray(json.history) || !json.latest) {
          throw new Error('国家队净申购数据格式无效')
        }
        if (!cancelled) setPayload(json)
      } catch (err: unknown) {
        if (!cancelled) setError(err instanceof Error ? err.message : '加载失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [enabled, nonce])

  return { payload, loading, error, refresh }
}

export type { TeamFlowPayload }
