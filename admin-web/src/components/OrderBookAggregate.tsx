import { useEffect, useState } from 'react'
import { fetchOrderbook, type BookSnapshot } from '../api/orderbook'

const SYMBOLS = ['BTC-USDPERP', 'ETH-USDPERP']
const REFRESH_MS = 500

function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtUsd(n: number, digits = 0): string {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function computeTotals(snap: BookSnapshot) {
  let bidQty = 0
  let bidNotional = 0
  for (const b of snap.bids) {
    bidQty += b.quantity
    bidNotional += b.price * b.quantity
  }
  let askQty = 0
  let askNotional = 0
  for (const a of snap.asks) {
    askQty += a.quantity
    askNotional += a.price * a.quantity
  }
  const spreadBps = snap.mid > 0 ? (snap.spread / snap.mid) * 10_000 : 0
  const total = bidQty + askQty
  const imbalance = total > 0 ? ((bidQty - askQty) / total) * 100 : 0
  return { bidQty, bidNotional, askQty, askNotional, spreadBps, imbalance }
}

export function OrderBookAggregate() {
  const [snaps, setSnaps] = useState<Record<string, BookSnapshot | null>>({})
  const [errors, setErrors] = useState<Record<string, string | null>>({})

  useEffect(() => {
    let cancelled = false
    const fetchAll = async () => {
      const results = await Promise.allSettled(
        SYMBOLS.map(async (s) => ({ symbol: s, snap: await fetchOrderbook(s) })),
      )
      if (cancelled) return
      const next: Record<string, BookSnapshot | null> = {}
      const errs: Record<string, string | null> = {}
      for (const r of results) {
        if (r.status === 'fulfilled') {
          next[r.value.symbol] = r.value.snap
          errs[r.value.symbol] = null
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const sym = (r as any).reason?.message ?? 'unknown'
          errs[sym] = String(sym)
        }
      }
      setSnaps(next)
      setErrors(errs)
    }
    fetchAll()
    const t = setInterval(fetchAll, REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [])

  return (
    <div className="agg-wrap">
      <div className="agg-title">Cross-Symbol View</div>
      <div className="agg-grid">
        {SYMBOLS.map((sym) => {
          const snap = snaps[sym]
          const err = errors[sym]
          if (err) {
            return (
              <div key={sym} className="agg-card agg-error">
                <div className="agg-card-h">{sym}</div>
                <div className="agg-card-err">error: {err}</div>
              </div>
            )
          }
          if (!snap) {
            return (
              <div key={sym} className="agg-card agg-loading">
                <div className="agg-card-h">{sym}</div>
                <div className="agg-card-err">loading…</div>
              </div>
            )
          }
          const t = computeTotals(snap)
          const age = Date.now() - snap.ts_ms
          return (
            <div key={sym} className="agg-card">
              <div className="agg-card-h">
                <span className="agg-symbol">{snap.symbol}</span>
                <span className="agg-age">{age < 1000 ? `${age}ms` : `${(age / 1000).toFixed(1)}s`} ago</span>
              </div>
              <div className="agg-mid">{fmtPrice(snap.mid)}</div>
              <div className="agg-spread">Δ {fmtPrice(snap.spread)} ({t.spreadBps.toFixed(3)} bps)</div>
              <div className="agg-bars">
                <div className="agg-bar">
                  <span className="agg-bar-l">Bid</span>
                  <div className="agg-bar-track">
                    <div
                      className="agg-bar-fill bid"
                      style={{ width: `${Math.min(100, (t.bidQty / Math.max(t.bidQty, t.askQty, 0.0001)) * 100)}%` }}
                    />
                  </div>
                  <span className="agg-bar-v">{fmtUsd(t.bidNotional, 0)}</span>
                </div>
                <div className="agg-bar">
                  <span className="agg-bar-l">Ask</span>
                  <div className="agg-bar-track">
                    <div
                      className="agg-bar-fill ask"
                      style={{ width: `${Math.min(100, (t.askQty / Math.max(t.bidQty, t.askQty, 0.0001)) * 100)}%` }}
                    />
                  </div>
                  <span className="agg-bar-v">{fmtUsd(t.askNotional, 0)}</span>
                </div>
              </div>
              <div className="agg-meta">
                <span>Qty: {fmtQty(t.bidQty, 4)} / {fmtQty(t.askQty, 4)}</span>
                <span>Levels: {snap.bid_levels}/{snap.ask_levels}</span>
              </div>
              <div className="agg-imbal" style={{ color: t.imbalance >= 0 ? 'var(--green)' : 'var(--red)' }}>
                Imbalance: {t.imbalance >= 0 ? '+' : ''}{t.imbalance.toFixed(1)}%
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}