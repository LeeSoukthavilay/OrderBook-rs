import { useEffect, useRef, useState } from 'react'

export interface FillEvent {
  trade_id: string
  symbol: string
  ts_ms: number
  side: 'buy' | 'sell'
  price: number
  quantity: number
  taker_order_id: number
  maker_order_id: number
  taker_account?: string
}

const MAX_FILLS = 80

interface Props {
  symbol?: string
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

export function LiveFillsPanel({ symbol }: Props) {
  const [fills, setFills] = useState<FillEvent[]>([])
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed' | 'error'>('connecting')
  const [rate, setRate] = useState(0)
  const wsRef = useRef<WebSocket | null>(null)
  const countRef = useRef(0)
  const lastFlushRef = useRef(Date.now())

  useEffect(() => {
    const url = (() => {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
      return `${proto}://${window.location.host}/ws/fills`
    })()
    setStatus('connecting')
    setFills([])
    countRef.current = 0
    lastFlushRef.current = Date.now()
    const ws = new WebSocket(url)
    wsRef.current = ws
    ws.onopen = () => setStatus('open')
    ws.onerror = () => setStatus('error')
    ws.onclose = () => setStatus('closed')
    ws.onmessage = (e) => {
      try {
        const data = JSON.parse(typeof e.data === 'string' ? e.data : '')
        if (data && typeof data === 'object' && 'trade_id' in data && 'symbol' in data) {
          countRef.current += 1
          setFills((prev) => {
            const next = [data as FillEvent, ...prev]
            return next.length > MAX_FILLS ? next.slice(0, MAX_FILLS) : next
          })
        }
      } catch {
        /* ignore */
      }
    }
    const t = setInterval(() => {
      const elapsed = (Date.now() - lastFlushRef.current) / 1000
      if (elapsed > 0) setRate(Math.round(countRef.current / elapsed))
      countRef.current = 0
      lastFlushRef.current = Date.now()
    }, 1000)
    return () => {
      ws.close()
      clearInterval(t)
    }
  }, [])

  const filtered = symbol ? fills.filter((f) => f.symbol === symbol) : fills

  return (
    <div className="fills-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Live Fills {symbol ? `· ${symbol}` : '· all symbols'}
        </h3>
        <div className="fills-meta">
          <span className={`age-pill ${status === 'open' ? 'age-fresh' : status === 'error' || status === 'closed' ? 'age-stale' : 'age-warm'}`}>
            ● {status}
          </span>
          <span className="age-pill age-info">{rate}/s</span>
          <span className="age-pill age-info">{filtered.length}/{MAX_FILLS}</span>
        </div>
      </div>
      <div className="fills-list">
        <div className="fills-headers">
          <span>Time</span>
          <span>Symbol</span>
          <span>Price</span>
          <span>Qty</span>
          <span>Side</span>
          <span>#</span>
        </div>
        <div className="fills-rows">
          {filtered.length === 0 && (
            <div className="fills-empty">
              waiting for fills — submit an order that crosses the spread to generate one
            </div>
          )}
          {filtered.map((f) => (
            <div key={f.trade_id} className={`fills-row fills-${f.side}`}>
              <span className="fills-time">{fmtTime(f.ts_ms)}</span>
              <span className="fills-symbol">{f.symbol}</span>
              <span className="fills-price">{fmtPrice(f.price)}</span>
              <span className="fills-qty">{fmtQty(f.quantity)}</span>
              <span className={`fills-side fills-side-${f.side}`}>
                {f.side === 'buy' ? '▲ BUY' : '▼ SELL'}
              </span>
              <span className="fills-meta">
                t:{f.taker_order_id} m:{f.maker_order_id}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}