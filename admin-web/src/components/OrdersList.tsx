import type { OrderAck } from '../api/orders'
import { cancelOrder } from '../api/orders'
import { useToast } from './Toast'

interface Props {
  orders: Array<OrderAck & { local_id: string; symbol: string; status?: string }>
  onClear: () => void
  onCancel?: (orderId: number) => void
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString()
}

export function OrdersList({ orders, onClear, onCancel }: Props) {
  const toast = useToast()
  const handleCancel = async (id: number) => {
    if (!confirm(`Cancel order #${id}?`)) return
    try {
      await cancelOrder(id)
      toast.success(`Order #${id} cancelled`, 'Order')
      onCancel?.(id)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e), 'Cancel failed')
    }
  }

  return (
    <div className="orders-list-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Recent Orders ({orders.length})
        </h3>
        {orders.length > 0 && (
          <button onClick={onClear} disabled={orders.length === 0}>
            clear
          </button>
        )}
      </div>
      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Symbol</th>
              <th>Side</th>
              <th>Price</th>
              <th>Qty</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {orders.length === 0 && (
              <tr>
                <td colSpan={7} className="ticker-empty">
                  No orders submitted yet — fill the form to submit one.
                </td>
              </tr>
            )}
            {[...orders].reverse().map((o) => (
              <tr key={o.local_id}>
                <td className="ticker-meta">{fmtTime(o.ts_ms)}</td>
                <td className="ticker-symbol">{o.symbol}</td>
                <td>
                  <span className={`pill ${o.side === 'buy' ? 'pill-on' : 'pill-off'}`} style={{
                    background: o.side === 'buy' ? 'rgba(63, 185, 80, 0.15)' : 'rgba(248, 81, 73, 0.15)',
                    color: o.side === 'buy' ? 'var(--green)' : 'var(--red)',
                  }}>
                    {o.side}
                  </span>
                </td>
                <td className="ticker-meta">{o.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                <td className="ticker-meta">{o.quantity}</td>
                <td className="ticker-meta">
                  accepted · #{o.order_id}
                  <br />
                  <span style={{ fontSize: 10, color: 'var(--fg-2)' }}>{o.message}</span>
                </td>
                <td>
                  <button
                    onClick={() => handleCancel(o.order_id)}
                    disabled={o.status === 'cancelled'}
                    title={o.status === 'cancelled' ? 'Already cancelled' : 'Cancel this order'}
                  >
                    cancel
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}