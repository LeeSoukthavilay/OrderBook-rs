import { useEffect, useState } from 'react'
import { fetchPnLHistory, type PnLPoint } from '../api/pnl'

const SYMBOLS = ['all', 'BTC-USDPERP', 'ETH-USDPERP']
const REFRESH_MS = 2000

function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtUsd(n: number, digits = 2): string {
  return (n >= 0 ? '+' : '-') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString()
}

export function TradeHistory() {
  const [data, setData] = useState<PnLPoint[]>([])
  const [error, setError] = useState<string | null>(null)
  const [scope, setScope] = useState<string>('all')

  useEffect(() => {
    let cancelled = false
    const fetchOnce = async () => {
      try {
        const sym = scope === 'all' ? undefined : scope
        const list = await fetchPnLHistory(sym)
        if (!cancelled) {
          setData([...list].reverse()) // newest first
          setError(null)
        }
      } catch (e) {
        if (!cancelled) {
          const msg = e instanceof Error ? e.message : String(e)
          setError(msg)
        }
      }
    }
    fetchOnce()
    const t = setInterval(fetchOnce, REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [scope])

  return (
    <div className="trade-history-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Trade History ({data.length})
        </h3>
        <select value={scope} onChange={(e) => setScope(e.target.value)}>
          {SYMBOLS.map((s) => (
            <option key={s} value={s}>{s === 'all' ? 'All symbols' : s}</option>
          ))}
        </select>
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Symbol</th>
              <th>Side</th>
              <th>Price</th>
              <th>Qty</th>
              <th>Net qty</th>
              <th>Cum PnL</th>
              <th>Mark</th>
            </tr>
          </thead>
          <tbody>
            {data.length === 0 && (
              <tr>
                <td colSpan={8} className="ticker-empty">
                  No fills in the database yet. Submit a few orders to populate history.
                </td>
              </tr>
            )}
            {data.slice(0, 100).map((p, i) => (
              <tr key={`${p.ts_ms}-${i}`}>
                <td className="ticker-meta">{fmtTime(p.ts_ms)}</td>
                <td className="ticker-symbol">{p.symbol}</td>
                <td>
                  <span
                    className={`pill ${p.side === 'buy' ? 'pill-on' : 'pill-off'}`}
                    style={{
                      background: p.side === 'buy' ? 'rgba(63, 185, 80, 0.15)' : 'rgba(248, 81, 73, 0.15)',
                      color: p.side === 'buy' ? 'var(--green)' : 'var(--red)',
                    }}
                  >
                    {p.side}
                  </span>
                </td>
                <td className="ticker-meta">{fmtPrice(p.price)}</td>
                <td className="ticker-meta">{fmtQty(p.quantity)}</td>
                <td className="ticker-meta" style={{ color: p.net_qty_after > 0 ? 'var(--green)' : p.net_qty_after < 0 ? 'var(--red)' : undefined }}>
                  {fmtQty(p.net_qty_after)}
                </td>
                <td className="ticker-meta" style={{ fontWeight: 600, color: p.cum_realized >= 0 ? 'var(--green)' : 'var(--red)' }}>
                  {fmtUsd(p.cum_realized)}
                </td>
                <td className="ticker-meta">{p.mark_at_fill > 0 ? fmtPrice(p.mark_at_fill) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}