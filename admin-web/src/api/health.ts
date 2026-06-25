export type ServiceLayer = 'external' | 'matching' | 'risk' | 'data' | 'strategy' | 'admin'

export interface ServiceStatus {
  id: string
  name: string
  layer: string
  url: string
  healthy: boolean
  latency_ms: number | null
  detail: string | null
}

export interface ServicesHealthResponse {
  checked_at: string
  overall: 'healthy' | 'degraded'
  services: ServiceStatus[]
}

export async function fetchServicesHealth(): Promise<ServicesHealthResponse> {
  const res = await fetch('/api/services/health')
  if (!res.ok && res.status !== 503) {
    throw new Error(`HTTP ${res.status}`)
  }
  return res.json()
}