export interface BookLevel {
  price: number
  quantity: number
  order_count: number
}

export interface BookSnapshot {
  symbol: string
  ts_ms: number
  mid: number
  spread: number
  best_bid: number
  best_ask: number
  bid_levels: number
  ask_levels: number
  last_mid_seed: number
  last_seed_ts_ms: number
  seed_count: number
  bids: BookLevel[]
  asks: BookLevel[]
}

export async function fetchOrderbook(symbol: string): Promise<BookSnapshot> {
  const res = await fetch(`/api/orderbook/${encodeURIComponent(symbol)}/snapshot`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = await res.json()
      if (body?.error) msg = body.error
    } catch {
      /* ignore */
    }
    throw new Error(msg)
  }
  return res.json()
}