export interface RiskConfig {
  symbol: string
  max_open_orders: number
  max_notional: number
  max_position: number
  kill_switch_active: boolean
  updated_at: string
}

export async function fetchRiskConfigs(): Promise<RiskConfig[]> {
  const res = await fetch('/api/risk')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export async function upsertRiskConfig(
  symbol: string,
  patch: Partial<Pick<RiskConfig, 'max_open_orders' | 'max_notional' | 'max_position' | 'kill_switch_active'>>,
): Promise<RiskConfig> {
  const res = await fetch(`/api/risk/${encodeURIComponent(symbol)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
  return body
}