export interface Symbol {
  id: string
  name: string
  base_asset: string
  quote_asset: string
  tick_size: number
  lot_size: number
  initial_price: number
  volatility: number
  spread_bps: number
  enabled: boolean
  created_at: string
  updated_at: string
}

export interface SymbolCreate {
  id: string
  name: string
  base_asset: string
  quote_asset: string
  tick_size: number
  lot_size: number
  initial_price: number
  volatility?: number
  spread_bps?: number
  enabled?: boolean
}

export interface SymbolPatch {
  name?: string
  base_asset?: string
  quote_asset?: string
  tick_size?: number
  lot_size?: number
  initial_price?: number
  volatility?: number
  spread_bps?: number
  enabled?: boolean
}

export interface AuditEntry {
  id: number
  ts: string
  actor: string
  action: 'create' | 'update' | 'delete'
  entity_type: string
  entity_id: string
  before: unknown
  after: unknown
}

async function jsonOrError<T>(res: Response): Promise<T> {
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
  if (res.status === 204) return undefined as unknown as T
  return res.json()
}

export async function listSymbols(): Promise<Symbol[]> {
  return jsonOrError(await fetch('/api/symbols'))
}

export async function createSymbol(s: SymbolCreate): Promise<Symbol> {
  return jsonOrError(await fetch('/api/symbols', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) }))
}

export async function updateSymbol(id: string, patch: SymbolPatch): Promise<Symbol> {
  return jsonOrError(await fetch(`/api/symbols/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }))
}

export async function deleteSymbol(id: string): Promise<void> {
  await jsonOrError<void>(await fetch(`/api/symbols/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}

export async function listAudit(opts: { entity_type?: string; entity_id?: string; limit?: number } = {}): Promise<AuditEntry[]> {
  const qs = new URLSearchParams()
  if (opts.entity_type) qs.set('entity_type', opts.entity_type)
  if (opts.entity_id) qs.set('entity_id', opts.entity_id)
  if (opts.limit) qs.set('limit', String(opts.limit))
  const url = '/api/audit' + (qs.toString() ? `?${qs}` : '')
  return jsonOrError(await fetch(url))
}