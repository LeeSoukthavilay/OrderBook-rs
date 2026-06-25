import type { PriceTick } from './priceStream'

export interface PriceSnapshot {
  symbol: string
  last_mid: number
  last_best_bid: number
  last_best_ask: number
  last_mark: number
  last_ts_ms: number
  seen: number
}

export async function fetchLatestPrices(): Promise<PriceSnapshot[]> {
  const res = await fetch('/api/prices/latest')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export function snapshotFromTick(t: PriceTick, seen = 1): PriceSnapshot {
  return {
    symbol: t.symbol,
    last_mid: t.mid,
    last_best_bid: t.best_bid,
    last_best_ask: t.best_ask,
    last_mark: t.mark,
    last_ts_ms: t.ts_ms,
    seen,
  }
}