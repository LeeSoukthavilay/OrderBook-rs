import { useEffect, useState } from 'react'
import { fetchHedgeStatus, type HedgeStatus } from '../api/hedge'
import { useToast } from './Toast'

function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function HedgeStatusPanel() {
  const toast = useToast()
  const [status, setStatus] = useState<HedgeStatus[]>([])
  const [error, setError] = useState<string | null>(null)
  const [pollCount, setPollCount] = useState(0)

  useEffect(() => {
    let cancelled = false
    const fetchOnce = async () => {
      try {
        const list = await fetchHedgeStatus()
        if (!cancelled) {
          setStatus(list)
          setError(null)
          setPollCount((c) => c + 1)
        }
      } catch (e) {
        if (!cancelled) {
          const msg = e instanceof Error ? e.message : String(e)
          setError(msg)
          if (pollCount === 0) toast.error(msg, 'Hedge fetch failed')
        }
      }
    }
    fetchOnce()
    const t = setInterval(fetchOnce, 1000)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [toast, pollCount])

  return (
    <div className="hedge-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Hedge Status (Internal vs External)
        </h3>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="age-pill age-info">×{pollCount} polls</span>
          <span className="age-pill age-info">target: -internal</span>
        </div>
      </div>
      <div style={{ fontSize: 11, color: 'var(--fg-2)', padding: '4px 14px' }}>
        H1 model: internal positions should be hedged externally with opposite sign at mock-venue.
        Internal = taker side; External target = -internal (what hedger should post to mirror).
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="ticker-wrap" style={{ marginTop: 8 }}>
        <table className="ticker-table">
          <thead>
            <tr>
              <th>Symbol</th>
              <th>Fills</th>
              <th>Internal net</th>
              <th>External target</th>
              <th>Cum buy</th>
              <th>Cum sell</th>
              <th>Avg buy</th>
              <th>Avg sell</th>
              <th>Last fill</th>
            </tr>
          </thead>
          <tbody>
            {status.length === 0 && (
              <tr>
                <td colSpan={9} className="ticker-empty">
                  No fills yet — submit an order to populate hedge status.
                </td>
              </tr>
            )}
            {status.map((h) => (
              <tr key={h.symbol}>
                <td className="ticker-symbol">{h.symbol}</td>
                <td className="ticker-meta">{h.fill_count}</td>
                <td
                  className="ticker-meta"
                  style={{ color: h.internal_net_qty > 0 ? 'var(--green)' : h.internal_net_qty < 0 ? 'var(--red)' : undefined, fontWeight: 600 }}
                >
                  {fmtQty(h.internal_net_qty)}
                </td>
                <td
                  className="ticker-meta"
                  style={{ color: h.external_hedge_target_qty > 0 ? 'var(--green)' : h.external_hedge_target_qty < 0 ? 'var(--red)' : undefined, fontWeight: 600 }}
                >
                  {fmtQty(h.external_hedge_target_qty)}
                </td>
                <td className="ticker-meta">{fmtQty(h.cum_buy_qty)}</td>
                <td className="ticker-meta">{fmtQty(h.cum_sell_qty)}</td>
                <td className="ticker-meta">{h.avg_buy_price > 0 ? fmtPrice(h.avg_buy_price) : '—'}</td>
                <td className="ticker-meta">{h.avg_sell_price > 0 ? fmtPrice(h.avg_sell_price) : '—'}</td>
                <td className="ticker-meta">
                  {h.last_fill_price != null ? fmtPrice(h.last_fill_price) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}