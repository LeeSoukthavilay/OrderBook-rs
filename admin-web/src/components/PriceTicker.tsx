import { useEffect, useRef, useState } from 'react'
import { connectPriceStream, type PriceStreamStatus, type PriceTick } from '../api/priceStream'
import { fetchLatestPrices, snapshotFromTick, type PriceSnapshot } from '../api/prices'

interface TickerState {
  bySymbol: Map<string, PriceSnapshot>
  /** Mid price before the latest tick — used to compute flash color */
  prevMid: Map<string, number>
}

const EMPTY: TickerState = { bySymbol: new Map(), prevMid: new Map() }

function fmt(n: number, digits = 2): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

function TickerRow({ snap, prevMid }: { snap: PriceSnapshot; prevMid: number | null }) {
  const direction =
    prevMid == null ? 'flat' : snap.last_mid > prevMid ? 'up' : snap.last_mid < prevMid ? 'down' : 'flat'
  const ageMs = Date.now() - snap.last_ts_ms
  const ageSec = (ageMs / 1000).toFixed(1)

  return (
    <tr>
      <td className="ticker-symbol">{snap.symbol}</td>
      <td className={`ticker-mid ticker-${direction}`}>{fmt(snap.last_mid)}</td>
      <td className="ticker-bid">{fmt(snap.last_best_bid)}</td>
      <td className="ticker-ask">{fmt(snap.last_best_ask)}</td>
      <td className="ticker-mark">{fmt(snap.last_mark)}</td>
      <td className="ticker-meta">{snap.seen.toLocaleString()}</td>
      <td className="ticker-meta">{ageSec}s ago</td>
    </tr>
  )
}

export function PriceTicker() {
  const [state, setState] = useState<TickerState>(EMPTY)
  const [streamStatus, setStreamStatus] = useState<PriceStreamStatus>({ kind: 'connecting' })
  const streamRef = useRef<ReturnType<typeof connectPriceStream> | null>(null)

  // Initial snapshot via REST so the table isn't empty before the first WS frame.
  useEffect(() => {
    let cancelled = false
    fetchLatestPrices()
      .then((list) => {
        if (cancelled) return
        setState((prev) => {
          const bySymbol = new Map(prev.bySymbol)
          for (const s of list) bySymbol.set(s.symbol, s)
          return { bySymbol, prevMid: prev.prevMid }
        })
      })
      .catch(() => {
        /* ignore — WS may provide data soon */
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Live stream
  useEffect(() => {
    const stream = connectPriceStream(
      (tick: PriceTick) => {
        setState((prev) => {
          const prevMidForSym = prev.bySymbol.get(tick.symbol)?.last_mid ?? null
          const next = new Map(prev.bySymbol)
          const existing = prev.bySymbol.get(tick.symbol)
          next.set(
            tick.symbol,
            snapshotFromTick(tick, (existing?.seen ?? 0) + 1),
          )
          const nextPrev = new Map(prev.prevMid)
          nextPrev.set(tick.symbol, prevMidForSym ?? tick.mid)
          return { bySymbol: next, prevMid: nextPrev }
        })
      },
      setStreamStatus,
    )
    streamRef.current = stream
    return () => stream.close()
  }, [])

  // Tick "age ago" display every second
  const [, setNow] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setNow((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])

  const rows = Array.from(state.bySymbol.values()).sort((a, b) =>
    a.symbol.localeCompare(b.symbol),
  )

  const statusBadge = (() => {
    switch (streamStatus.kind) {
      case 'connecting':
        return <span className="overall loading">● connecting</span>
      case 'open':
        return <span className="overall healthy">● live</span>
      case 'closed':
        return <span className="overall degraded">● closed ({streamStatus.reason})</span>
      case 'error':
        return <span className="overall degraded">● error ({streamStatus.error})</span>
    }
  })()

  return (
    <section>
      <div className="ticker-header">
        <h2 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Live Prices
        </h2>
        {statusBadge}
      </div>
      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>Symbol</th>
              <th>Mid</th>
              <th>Bid</th>
              <th>Ask</th>
              <th>Mark</th>
              <th>Seen</th>
              <th>Age</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="ticker-empty">
                  Waiting for first tick…
                </td>
              </tr>
            )}
            {rows.map((s) => (
              <TickerRow
                key={s.symbol}
                snap={s}
                prevMid={state.prevMid.get(s.symbol) ?? null}
              />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}