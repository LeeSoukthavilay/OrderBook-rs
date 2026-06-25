import { useEffect, useMemo, useState } from 'react'
import { fetchOrderbook, type BookSnapshot, type BookLevel } from '../api/orderbook'

const REFRESH_MS = 250
const NUM_LEVELS = 8

function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtUsd(n: number, digits = 0): string {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

interface Row {
  price: number
  qty: number
  cum: number
}

function LevelRow({
  side,
  row,
  maxCum,
  onClick,
}: {
  side: 'bid' | 'ask'
  row: Row
  maxCum: number
  onClick?: (price: number) => void
}) {
  const pct = maxCum > 0 ? (row.cum / maxCum) * 100 : 0
  return (
    <div
      className={`compact-row compact-${side}`}
      onClick={onClick ? () => onClick(row.price) : undefined}
      role={onClick ? 'button' : undefined}
    >
      <div className="compact-fill" style={{ width: `${pct}%` }} />
      <span className="compact-price">{fmtPrice(row.price)}</span>
      <span className="compact-qty">{fmtQty(row.qty)}</span>
    </div>
  )
}

interface Props {
  symbol: string
  onPriceClick?: (symbol: string, price: number) => void
}

export function CompactLadder({ symbol, onPriceClick }: Props) {
  const [snap, setSnap] = useState<BookSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | null = null
    const poll = async () => {
      try {
        const s = await fetchOrderbook(symbol)
        if (!cancelled) {
          setSnap(s)
          setError(null)
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    }
    poll()
    timer = setInterval(poll, REFRESH_MS)
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [symbol])

  const asksAsc = useMemo(() => (snap?.asks ?? []).slice().sort((a, b) => a.price - b.price).slice(0, NUM_LEVELS), [snap])
  const bidsDesc = useMemo(() => (snap?.bids ?? []).slice().sort((a, b) => b.price - a.price).slice(0, NUM_LEVELS), [snap])

  let cum = 0
  const askRows: Row[] = asksAsc.map((l: BookLevel) => {
    cum += l.quantity
    return { price: l.price, qty: l.quantity, cum }
  })
  cum = 0
  const bidRows: Row[] = bidsDesc.map((l: BookLevel) => {
    cum += l.quantity
    return { price: l.price, qty: l.quantity, cum }
  })
  const maxCum = Math.max(
    askRows[askRows.length - 1]?.cum ?? 0,
    bidRows[bidRows.length - 1]?.cum ?? 0,
    0.0001,
  )

  const totalBidNotional = bidRows.reduce((s, r) => s + r.price * r.qty, 0)
  const totalAskNotional = askRows.reduce((s, r) => s + r.price * r.qty, 0)

  const spreadBps = snap && snap.mid > 0 ? (snap.spread / snap.mid) * 10_000 : 0
  const handleClick = onPriceClick ? (p: number) => onPriceClick(symbol, p) : undefined

  return (
    <div className="compact-wrap">
      <div className="compact-h">
        <span className="compact-symbol">{symbol}</span>
        {snap && (
          <span className="compact-mid">
            {fmtPrice(snap.mid)}
          </span>
        )}
      </div>
      {error && <div className="compact-err">⚠ {error}</div>}
      {snap && (
        <>
          <div className="compact-stats">
            <div className="compact-stat">
              <span className="compact-stat-l">Bid</span>
              <span className="compact-stat-v bid">{fmtPrice(snap.best_bid)}</span>
            </div>
            <div className="compact-stat">
              <span className="compact-stat-l">Ask</span>
              <span className="compact-stat-v ask">{fmtPrice(snap.best_ask)}</span>
            </div>
            <div className="compact-stat">
              <span className="compact-stat-l">Spr</span>
              <span className="compact-stat-v">{spreadBps.toFixed(2)}bps</span>
            </div>
            <div className="compact-stat">
              <span className="compact-stat-l">Lvl</span>
              <span className="compact-stat-v">{snap.bid_levels}/{snap.ask_levels}</span>
            </div>
          </div>

          <div className="compact-ladder">
            <div className="compact-side compact-asks">
              {[...askRows].reverse().map((r, i) => {
                const idx = askRows.length - 1 - i
                return <LevelRow key={`a-${idx}`} side="ask" row={r} maxCum={maxCum} onClick={handleClick} />
              })}
            </div>
            <div className="compact-midline">
              <span>MID</span>
              <span className="compact-midval">{fmtPrice(snap.mid)}</span>
            </div>
            <div className="compact-side compact-bids">
              {bidRows.map((r, i) => (
                <LevelRow key={`b-${i}`} side="bid" row={r} maxCum={maxCum} onClick={handleClick} />
              ))}
            </div>
          </div>

          <div className="compact-foot">
            <span>Bid {fmtUsd(totalBidNotional, 0)}</span>
            <span>Ask {fmtUsd(totalAskNotional, 0)}</span>
            <span>seed {snap.seed_count}</span>
          </div>
        </>
      )}
    </div>
  )
}