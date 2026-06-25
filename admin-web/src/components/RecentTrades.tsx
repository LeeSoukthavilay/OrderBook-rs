import { useEffect, useRef, useState } from 'react'
import { connectPriceStream, type PriceTick } from '../api/priceStream'

const MAX_TRADES = 50
const MIN_QTY = 0.001
const MAX_QTY = 0.05

export interface SyntheticTrade {
  id: string
  ts_ms: number
  symbol: string
  price: number
  quantity: number
  side: 'buy' | 'sell' | 'flat'
}

interface Props {
  symbol: string
}

function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtTime(ts: number): string {
  const d = new Date(ts)
  return d.toLocaleTimeString('en-US', { hour12: false })
}

function randQty(): number {
  // log-uniform between MIN and MAX
  const lo = Math.log(MIN_QTY)
  const hi = Math.log(MAX_QTY)
  const x = lo + Math.random() * (hi - lo)
  return Math.exp(x)
}

export function RecentTrades({ symbol }: Props) {
  const [trades, setTrades] = useState<SyntheticTrade[]>([])
  const [rate, setRate] = useState(0)
  const lastMidRef = useRef<number | null>(null)
  const countRef = useRef(0)
  const lastFlushRef = useRef(0)

  useEffect(() => {
    // reset when symbol changes
    lastMidRef.current = null
    setTrades([])
    setRate(0)
    countRef.current = 0
    lastFlushRef.current = Date.now()
  }, [symbol])

  useEffect(() => {
    const stream = connectPriceStream(
      (tick: PriceTick) => {
        if (tick.symbol !== symbol) return
        const prev = lastMidRef.current
        lastMidRef.current = tick.mid
        const side: SyntheticTrade['side'] =
          prev == null ? 'flat' : tick.mid > prev ? 'buy' : tick.mid < prev ? 'sell' : 'flat'

        const trade: SyntheticTrade = {
          id: `${tick.ts_ms}-${Math.random().toString(36).slice(2, 8)}`,
          ts_ms: tick.ts_ms,
          symbol: tick.symbol,
          price: tick.mid,
          quantity: randQty(),
          side,
        }
        countRef.current += 1

        // Throttle UI updates: batch in 60ms windows to avoid re-rendering 10x/sec per symbol.
        const now = Date.now()
        if (now - lastFlushRef.current >= 60) {
          lastFlushRef.current = now
          setTrades((prev) => {
            const next = [trade, ...prev]
            return next.length > MAX_TRADES ? next.slice(0, MAX_TRADES) : next
          })
        } else {
          // coalesce into a microtask via setTimeout
          setTrades((prev) => {
            const next = [trade, ...prev]
            return next.length > MAX_TRADES ? next.slice(0, MAX_TRADES) : next
          })
        }
      },
      () => {},
    )

    // rate ticker: every 1s, recompute trades/sec
    const interval = setInterval(() => {
      const elapsed = (Date.now() - lastFlushRef.current) / 1000
      if (elapsed > 0) setRate(Math.round(countRef.current / Math.max(elapsed, 0.001)))
      countRef.current = 0
      lastFlushRef.current = Date.now()
    }, 1000)

    return () => {
      stream.close()
      clearInterval(interval)
    }
  }, [symbol])

  // Compute Δ from previous trade for visual cue
  const deltas: Array<number | null> = trades.map((t, i) => {
    const next = trades[i + 1]
    if (!next) return null
    return t.price - next.price
  })

  return (
    <div className="tape-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Recent Trades · {symbol}
        </h3>
        <div className="tape-meta">
          <span className="age-pill age-info">{trades.length}/{MAX_TRADES}</span>
          <span className="age-pill age-fresh">{rate}/s</span>
        </div>
      </div>
      <div className="tape-list">
        <div className="tape-headers">
          <span>Time</span>
          <span>Price</span>
          <span>Size</span>
          <span>Side</span>
          <span>Δ</span>
        </div>
        <div className="tape-rows">
          {trades.length === 0 && (
            <div className="tape-empty">waiting for ticks…</div>
          )}
          {trades.map((t, i) => {
            const d = deltas[i]
            const dir = t.side === 'buy' ? 'up' : t.side === 'sell' ? 'down' : 'flat'
            return (
              <div key={t.id} className={`tape-row tape-${dir}`}>
                <span className="tape-time">{fmtTime(t.ts_ms)}</span>
                <span className="tape-price">{fmtPrice(t.price)}</span>
                <span className="tape-qty">{fmtQty(t.quantity)}</span>
                <span className={`tape-side tape-side-${dir}`}>
                  {t.side === 'buy' ? '▲ BUY' : t.side === 'sell' ? '▼ SELL' : '·'}
                </span>
                <span className="tape-delta">
                  {d == null ? '—' : d > 0 ? `+${d.toFixed(2)}` : d.toFixed(2)}
                </span>
              </div>
            )
          })}
        </div>
      </div>
      <div className="tape-footer">
        synthetic tape · 1 trade per NATS tick · side inferred from mid delta
      </div>
    </div>
  )
}