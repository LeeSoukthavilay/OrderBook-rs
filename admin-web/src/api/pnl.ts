export interface PnLPoint {
  ts_ms: number
  symbol: string
  side: string
  price: number
  quantity: number
  cum_realized: number
  mark_at_fill: number
  net_qty_after: number
}

export async function fetchPnLHistory(symbol?: string): Promise<PnLPoint[]> {
  const url = symbol ? `/api/pnl/history?symbol=${encodeURIComponent(symbol)}` : '/api/pnl/history'
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}