export interface HedgeStatus {
  symbol: string
  internal_net_qty: number
  external_hedge_target_qty: number
  last_fill_price: number | null
  last_fill_ts_ms: number
  fill_count: number
  cum_buy_qty: number
  cum_sell_qty: number
  avg_buy_price: number
  avg_sell_price: number
}

export async function fetchHedgeStatus(): Promise<HedgeStatus[]> {
  const res = await fetch('/api/hedge/status')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}