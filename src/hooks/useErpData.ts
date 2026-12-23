import { useCallback, useEffect, useState } from 'react'
import type { ErpPayload } from '../lib/erp'

const STATIC_URL = `${import.meta.env.BASE_URL}data/erp-index.json`

export interface ErpState {
  payload: ErpPayload | null
  loading: boolean
  error: string | null
  refresh: () => void
}

export function useErpData(enabled: boolean): ErpState {
  const [payload, setPayload] = useState<ErpPayload | null>(null)
  const [loading, setLoading] = useState(false)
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
        const json = (await res.json()) as ErpPayload
        if (!json || !Array.isArray(json.indices)) throw new Error('ERP 数据格式无效')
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
