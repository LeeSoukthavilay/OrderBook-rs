import type { ServiceLayer, ServiceStatus } from '../api/health'

const LAYER_ORDER: ServiceLayer[] = ['external', 'matching', 'risk', 'data', 'strategy', 'admin']

const LAYER_LABELS: Record<ServiceLayer, string> = {
  external: 'External Layer',
  matching: 'Matching Layer',
  risk: 'Risk Layer',
  data: 'Data Layer',
  strategy: 'Strategy & Hedging',
  admin: 'Admin & Auth',
}

function ServiceCard({ s }: { s: ServiceStatus }) {
  const state = s.healthy ? 'healthy' : 'unhealthy'
  return (
    <div className={`card ${state}`}>
      <div className="card-header">
        <div>
          <div className="card-name">{s.name}</div>
          <div className="card-id">{s.id}</div>
        </div>
        <span className={`dot ${state}`} />
      </div>
      <div className="card-url">{s.url}</div>
      {s.detail && !s.healthy && <div className="detail">{s.detail}</div>}
      <div className="card-footer">
        <span>{s.layer}</span>
        <span>{s.latency_ms != null ? `${s.latency_ms} ms` : '—'}</span>
      </div>
    </div>
  )
}

export function ServiceStatusGrid({ services }: { services: ServiceStatus[] }) {
  const byLayer: Record<string, ServiceStatus[]> = {}
  for (const s of services) {
    ;(byLayer[s.layer] ||= []).push(s)
  }

  const layers = LAYER_ORDER.filter((l) => byLayer[l]?.length)

  return (
    <div>
      {layers.map((layer) => (
        <div key={layer}>
          <h2 className="section-title">{LAYER_LABELS[layer] ?? layer}</h2>
          <div className="grid">
            {byLayer[layer].map((s) => (
              <ServiceCard key={s.id} s={s} />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}