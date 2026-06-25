export interface OrderRequest {
  side: 'buy' | 'sell'
  price: number
  quantity: number
  account?: string
  client_order_id?: string
}

export interface TradeFill {
  trade_id: string
  price: number
  quantity: number
  side: string
  taker_order_id: number
  maker_order_id: number
}

export interface OrderAck {
  order_id: number
  accepted: boolean
  side: string
  price: number
  quantity: number
  filled_quantity: number
  remaining_quantity: number
  average_fill_price: number | null
  ts_ms: number
  message: string
  trades: TradeFill[]
}

export async function submitOrder(symbol: string, req: OrderRequest): Promise<OrderAck> {
  const res = await fetch(`/api/orders/${encodeURIComponent(symbol)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`)
  }
  return body as OrderAck
}

export async function cancelOrder(orderId: number): Promise<void> {
  const res = await fetch(`/api/orders/${orderId}/cancel`, { method: 'DELETE' })
  if (!res.ok && res.status !== 404) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body?.error || `HTTP ${res.status}`)
  }
}