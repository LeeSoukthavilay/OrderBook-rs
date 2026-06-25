import { useMemo } from 'react'
import { usePosition, unrealizedPnl, type SymbolPosition } from './PositionContext'

interface Props {
  /** Current mid prices keyed by symbol — used to compute unrealized PnL. */
  marks: Record<string, number>
}

function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtUsd(n: number, digits = 2): string {
  const sign = n >= 0 ? '' : '-'
  return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

interface SymbolRow extends SymbolPosition {
  mark: number
  unrealized: number
  total: number
}

export function PositionPanel({ marks }: Props) {
  const pos = usePosition()
  const symbols = Object.keys(pos.bySymbol).sort()

  const rows: SymbolRow[] = useMemo(() => {
    return symbols.map((sym) => {
      const p = pos.bySymbol[sym]
      const mark = marks[sym] ?? 0
      const u = unrealizedPnl(p, mark)
      return {
        ...p,
        mark,
        unrealized: u,
        total: p.realized_pnl + u,
      }
    })
  }, [symbols, pos.bySymbol, marks])

  const totalUnrealized = rows.reduce((s, r) => s + r.unrealized, 0)
  const totalRealized = rows.reduce((s, r) => s + r.realized_pnl, 0)
  const totalPnl = totalRealized + totalUnrealized
  const totalFills = pos.fills.length

  return (
    <div className="pos-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Account / Positions
        </h3>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="age-pill age-info">{totalFills} fills</span>
          {symbols.length > 0 && (
            <button onClick={() => pos.reset()} title="Reset all positions">
              reset
            </button>
          )}
        </div>
      </div>

      <div className="pos-summary">
        <div className="pos-stat">
          <span className="pos-stat-label">Realized PnL</span>
          <span
            className="pos-stat-val"
            style={{ color: totalRealized >= 0 ? 'var(--green)' : 'var(--red)' }}
          >
            {fmtUsd(totalRealized)}
          </span>
        </div>
        <div className="pos-stat">
          <span className="pos-stat-label">Unrealized PnL</span>
          <span
            className="pos-stat-val"
            style={{ color: totalUnrealized >= 0 ? 'var(--green)' : 'var(--red)' }}
          >
            {fmtUsd(totalUnrealized)}
          </span>
        </div>
        <div className="pos-stat pos-stat-total">
          <span className="pos-stat-label">Total PnL</span>
          <span
            className="pos-stat-val"
            style={{ color: totalPnl >= 0 ? 'var(--green)' : 'var(--red)' }}
          >
            {fmtUsd(totalPnl)}
          </span>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="pos-empty">
          No positions yet. Submit an order to open one.
          <br />
          <span style={{ fontSize: 11, color: 'var(--fg-2)' }}>
            Positions are tracked client-side from accepted orders and persist across reloads (localStorage).
            <br />
            When MVP 5 lands, fills will be sourced from NATS and these numbers will reflect actual matches.
          </span>
        </div>
      ) : (
        <div className="ticker-wrap" style={{ marginTop: 8 }}>
          <table className="ticker-table">
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Net Qty</th>
                <th>Side</th>
                <th>Avg Entry</th>
                <th>Mark</th>
                <th>Unrealized</th>
                <th>Realized</th>
                <th>Total</th>
                <th>Fills</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.symbol}>
                  <td className="ticker-symbol">{r.symbol}</td>
                  <td className="ticker-meta">{fmtQty(r.net_qty)}</td>
                  <td>
                    <span
                      className={`pill ${r.net_qty > 0 ? 'pill-on' : r.net_qty < 0 ? 'pill-off' : ''}`}
                      style={{
                        background:
                          r.net_qty > 0
                            ? 'rgba(63, 185, 80, 0.15)'
                            : r.net_qty < 0
                              ? 'rgba(248, 81, 73, 0.15)'
                              : 'rgba(110, 118, 129, 0.15)',
                        color:
                          r.net_qty > 0 ? 'var(--green)' : r.net_qty < 0 ? 'var(--red)' : 'var(--fg-2)',
                      }}
                    >
                      {r.net_qty > 0 ? 'long' : r.net_qty < 0 ? 'short' : 'flat'}
                    </span>
                  </td>
                  <td className="ticker-meta">{r.avg_entry > 0 ? fmtPrice(r.avg_entry) : '—'}</td>
                  <td className="ticker-meta">{r.mark > 0 ? fmtPrice(r.mark) : '—'}</td>
                  <td
                    className="ticker-meta"
                    style={{ color: r.unrealized >= 0 ? 'var(--green)' : 'var(--red)', fontWeight: 600 }}
                  >
                    {fmtUsd(r.unrealized)}
                  </td>
                  <td
                    className="ticker-meta"
                    style={{ color: r.realized_pnl >= 0 ? 'var(--green)' : 'var(--red)' }}
                  >
                    {fmtUsd(r.realized_pnl)}
                  </td>
                  <td
                    className="ticker-meta"
                    style={{ color: r.total >= 0 ? 'var(--green)' : 'var(--red)', fontWeight: 600 }}
                  >
                    {fmtUsd(r.total)}
                  </td>
                  <td className="ticker-meta">{r.fill_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}