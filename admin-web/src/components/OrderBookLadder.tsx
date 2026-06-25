import { useEffect, useMemo, useState } from 'react'
import { fetchOrderbook, type BookSnapshot, type BookLevel } from '../api/orderbook'
import type { OrderAck } from '../api/orders'
import { MidSparkline } from './MidSparkline'
import { OrderBookAggregate } from './OrderBookAggregate'
import { OrderEntryForm } from './OrderEntryForm'
import { OrdersList } from './OrdersList'
import { RecentTrades } from './RecentTrades'
import { RiskConfigPanel } from './RiskConfigPanel'
import { HedgeStatusPanel } from './HedgeStatusPanel'
import { PnLCurve } from './PnLCurve'
import { TradeHistory } from './TradeHistory'
import { PositionPanel } from './PositionPanel'
import { CompactLadder } from './CompactLadder'
import { LiveFillsPanel } from './LiveFillsPanel'
import { usePosition } from './PositionContext'
import { useToast } from './Toast'

const SYMBOLS = ['BTC-USDPERP', 'ETH-USDPERP']
const REFRESH_MS = 250

function fmtPrice(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtUsd(n: number, digits = 0): string {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtQty(n: number, digits = 4): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtAgo(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

interface Row {
  level: BookLevel
  cum_qty: number
  cum_notional: number
  notional: number
}

function LadderRow({
  side,
  row,
  maxCumQty,
  maxCumNotional,
  bestRow,
}: {
  side: 'bid' | 'ask'
  row: Row
  maxCumQty: number
  maxCumNotional: number
  bestRow: boolean
}) {
  const qtyPct = maxCumQty > 0 ? (row.cum_qty / maxCumQty) * 100 : 0
  const notionPct = maxCumNotional > 0 ? (row.cum_notional / maxCumNotional) * 100 : 0
  return (
    <div className={`ladder-row ladder-${side}${bestRow ? ' ladder-best' : ''}`}>
      <div className="ladder-fill-qty" style={{ width: `${qtyPct}%` }} />
      <div className="ladder-fill-notion" style={{ width: `${notionPct}%` }} />
      <span className="ladder-price">{fmtPrice(row.level.price)}</span>
      <span className="ladder-qty">{fmtQty(row.level.quantity)}</span>
      <span className="ladder-cum-qty">{fmtQty(row.cum_qty)}</span>
      <span className="ladder-notion">{fmtUsd(row.notional, 2)}</span>
      <span className="ladder-cum-notion">{fmtUsd(row.cum_notional, 0)}</span>
      <span className="ladder-count">{row.level.order_count}</span>
    </div>
  )
}

/** Mini SVG depth chart: bids descending on the left, asks ascending on the right, mid in the middle. */
function DepthChart({
  bids,
  asks,
  mid,
}: {
  bids: BookLevel[]
  asks: BookLevel[]
  mid: number
}) {
  const W = 600
  const H = 140
  const PAD_L = 50
  const PAD_R = 50
  const PAD_T = 10
  const PAD_B = 24
  const innerW = W - PAD_L - PAD_R
  const innerH = H - PAD_T - PAD_B

  const allPrices = [...bids.map((b) => b.price), ...asks.map((a) => a.price)]
  const minP = Math.min(...allPrices, mid)
  const maxP = Math.max(...allPrices, mid)
  const range = Math.max(maxP - minP, 0.0001)
  const xOf = (p: number) => PAD_L + ((p - minP) / range) * innerW

  const cumBid: { p: number; q: number }[] = []
  let q = 0
  for (const b of [...bids].sort((a, b) => b.price - a.price)) {
    q += b.quantity
    cumBid.push({ p: b.price, q })
  }
  const cumAsk: { p: number; q: number }[] = []
  q = 0
  for (const a of [...asks].sort((a, b) => a.price - b.price)) {
    q += a.quantity
    cumAsk.push({ p: a.price, q })
  }
  const maxQ = Math.max(
    cumBid[cumBid.length - 1]?.q ?? 0,
    cumAsk[cumAsk.length - 1]?.q ?? 0,
    0.0001,
  )
  const yOf = (qq: number) => PAD_T + innerH - (qq / maxQ) * innerH

  const bidPath =
    cumBid.length > 0
      ? cumBid
          .map((pt, i) => {
            const x = xOf(pt.p)
            const y = yOf(pt.q)
            return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
          })
          .join(' ') +
        ` L ${xOf(cumBid[cumBid.length - 1].p).toFixed(1)} ${yOf(0).toFixed(1)} L ${xOf(cumBid[0].p).toFixed(1)} ${yOf(0).toFixed(1)} Z`
      : ''
  const askPath =
    cumAsk.length > 0
      ? cumAsk
          .map((pt, i) => {
            const x = xOf(pt.p)
            const y = yOf(pt.q)
            return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
          })
          .join(' ') +
        ` L ${xOf(cumAsk[cumAsk.length - 1].p).toFixed(1)} ${yOf(0).toFixed(1)} L ${xOf(cumAsk[0].p).toFixed(1)} ${yOf(0).toFixed(1)} Z`
      : ''

  const midX = xOf(mid)

  return (
    <div className="depth-chart-wrap">
      <div className="depth-chart-title">Cumulative Depth</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="depth-chart" preserveAspectRatio="xMidYMid meet">
        {/* axes */}
        <line x1={PAD_L} x2={W - PAD_R} y1={H - PAD_B} y2={H - PAD_B} stroke="var(--border)" />
        {/* y ticks */}
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const y = yOf(maxQ * t)
          return (
            <g key={t}>
              <line x1={PAD_L} x2={W - PAD_R} y1={y} y2={y} stroke="var(--border)" strokeOpacity={0.3} strokeDasharray="2,4" />
              <text x={PAD_L - 6} y={y + 4} fill="var(--fg-2)" fontSize="10" textAnchor="end" fontFamily="var(--mono)">
                {fmtQty(maxQ * t, 2)}
              </text>
            </g>
          )
        })}
        {/* x labels */}
        <text x={PAD_L} y={H - 6} fill="var(--fg-2)" fontSize="10" textAnchor="start" fontFamily="var(--mono)">
          {fmtPrice(minP)}
        </text>
        <text x={W - PAD_R} y={H - 6} fill="var(--fg-2)" fontSize="10" textAnchor="end" fontFamily="var(--mono)">
          {fmtPrice(maxP)}
        </text>
        <text x={midX} y={H - 6} fill="var(--accent)" fontSize="11" textAnchor="middle" fontFamily="var(--mono)" fontWeight="600">
          {fmtPrice(mid)}
        </text>
        {/* bid area (green, mirror) */}
        {bidPath && (
          <path d={bidPath} fill="var(--green)" fillOpacity={0.18} stroke="var(--green)" strokeWidth={1.5} />
        )}
        {/* ask area (red) */}
        {askPath && (
          <path d={askPath} fill="var(--red)" fillOpacity={0.18} stroke="var(--red)" strokeWidth={1.5} />
        )}
        {/* mid line */}
        <line x1={midX} x2={midX} y1={PAD_T} y2={H - PAD_B} stroke="var(--accent)" strokeDasharray="3,3" strokeOpacity={0.6} />
        {/* side labels */}
        <text x={PAD_L + 4} y={PAD_T + 12} fill="var(--green)" fontSize="10" fontFamily="var(--mono)" fontWeight="600">
          BIDS
        </text>
        <text x={W - PAD_R - 4} y={PAD_T + 12} fill="var(--red)" fontSize="10" fontFamily="var(--mono)" fontWeight="600" textAnchor="end">
          ASKS
        </text>
      </svg>
    </div>
  )
}

export function OrderBookLadder() {
  const pos = usePosition()
  const toast = useToast()
  const [symbol, setSymbol] = useState<string>(SYMBOLS[0])
  const [snap, setSnap] = useState<BookSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pollCount, setPollCount] = useState(0)
  const [, setTick] = useState(0) // for age refresh
  const [orders, setOrders] = useState<Array<OrderAck & { local_id: string; symbol: string; status?: string }>>([])
  const [marks, setMarks] = useState<Record<string, number>>({})
  // Lifted from OrderEntryForm so CompactLadder click can pre-fill it.
  const [pendingPrice, setPendingPrice] = useState<string>('')

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | null = null
    const poll = async () => {
      try {
        const s = await fetchOrderbook(symbol)
        if (!cancelled) {
          setSnap(s)
          setError(null)
          setPollCount((c) => c + 1)
          // Push mark into position context (throttled inside setMark)
          pos.setMark(symbol, s.mid)
          setMarks((prev) => ({ ...prev, [symbol]: s.mid }))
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
  }, [symbol, pos])

  // refresh age indicator every 250ms
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 250)
    return () => clearInterval(t)
  }, [])

  // Asks ascending (best ask first); bids descending (best bid first).
  const asksAsc = useMemo(() => snap?.asks.slice().sort((a, b) => a.price - b.price) ?? [], [snap])
  const bidsDesc = useMemo(() => snap?.bids.slice().sort((a, b) => b.price - a.price) ?? [], [snap])

  const askRows: Row[] = useMemo(() => {
    let cumQ = 0
    let cumN = 0
    return asksAsc.map((l) => {
      cumQ += l.quantity
      const notion = l.price * l.quantity
      cumN += notion
      return { level: l, cum_qty: cumQ, cum_notional: cumN, notional: notion }
    })
  }, [asksAsc])
  const bidRows: Row[] = useMemo(() => {
    let cumQ = 0
    let cumN = 0
    return bidsDesc.map((l) => {
      cumQ += l.quantity
      const notion = l.price * l.quantity
      cumN += notion
      return { level: l, cum_qty: cumQ, cum_notional: cumN, notional: notion }
    })
  }, [bidsDesc])

  // For ladder display: asks top→bottom = worst ask → best ask.
  const askRowsDisplay = useMemo(() => [...askRows].reverse(), [askRows])
  const bidRowsDisplay = bidRows

  const maxCumQty = Math.max(
    askRows[askRows.length - 1]?.cum_qty ?? 0,
    bidRows[bidRows.length - 1]?.cum_qty ?? 0,
    0.0001,
  )
  const maxCumNotional = Math.max(
    askRows[askRows.length - 1]?.cum_notional ?? 0,
    bidRows[bidRows.length - 1]?.cum_notional ?? 0,
    1,
  )

  const totalBidQty = bidRows[bidRows.length - 1]?.cum_qty ?? 0
  const totalAskQty = askRows[askRows.length - 1]?.cum_qty ?? 0
  const totalBidNotional = bidRows[bidRows.length - 1]?.cum_notional ?? 0
  const totalAskNotional = askRows[askRows.length - 1]?.cum_notional ?? 0
  const totalQty = totalBidQty + totalAskQty
  const imbalance = totalQty > 0 ? (totalBidQty - totalAskQty) / totalQty : 0
  const imbalancePct = (imbalance * 100).toFixed(1)

  const spreadBps = snap && snap.mid > 0 ? (snap.spread / snap.mid) * 10_000 : 0

  // Slippage: cost to buy $X worth from asks / sell $X worth into bids
  const SLIPPAGE_TARGETS_USD = [100, 1000, 10_000, 100_000]
  const slippageBuy = (targetUsd: number) => computeSlippage(asksAsc, targetUsd)
  const slippageSell = (targetUsd: number) => computeSlippage(bidsDesc, targetUsd)

  const bookAgeMs = snap ? Date.now() - snap.ts_ms : 0
  const tickAgeMs = snap && snap.last_seed_ts_ms > 0 ? Date.now() - snap.last_seed_ts_ms : 0
  const tickAgeClass = tickAgeMs < 500 ? 'age-fresh' : tickAgeMs < 2000 ? 'age-warm' : 'age-stale'
  const bookAgeClass = bookAgeMs < 1000 ? 'age-fresh' : bookAgeMs < 3000 ? 'age-warm' : 'age-stale'

  const ordersForSymbol = orders.filter((o) => o.symbol === symbol)

  return (
    <section>
      <div className="ticker-header">
        <h2 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Order Book
        </h2>
        <div className="meta" style={{ fontSize: 11, color: 'var(--fg-2)' }}>
          active for order entry: <span style={{ color: 'var(--accent)', fontFamily: 'var(--mono)' }}>{symbol}</span>
        </div>
      </div>

      {/* Multi-symbol side-by-side (UI pass 3F). Click price → switch symbol + pre-fill form. */}
      <div className="dual-row">
        {SYMBOLS.map((s) => (
          <CompactLadder
            key={s}
            symbol={s}
            onPriceClick={(sym, price) => {
              setSymbol(sym)
              setPendingPrice(price.toFixed(2))
              toast.info(`Switched to ${sym} @ ${price.toFixed(2)}`, 'Price picked')
            }}
          />
        ))}
      </div>

      {snap && (
        <div className="age-row">
          <div className="age-card">
            <span className="age-card-l">Mock feed</span>
            <span className={`age-pill ${tickAgeClass}`}>{fmtAgo(tickAgeMs)}</span>
            <span className="age-card-sub">mock-venue → NATS → matching</span>
          </div>
          <div className="age-card">
            <span className="age-card-l">Book snapshot</span>
            <span className={`age-pill ${bookAgeClass}`}>{fmtAgo(bookAgeMs)}</span>
            <span className="age-card-sub">matching → admin-api → browser</span>
          </div>
          <div className="age-card">
            <span className="age-card-l">Poll</span>
            <span className="age-pill age-info">×{pollCount}</span>
            <span className="age-card-sub">every {REFRESH_MS}ms</span>
          </div>
        </div>
      )}

      {error && <div className="form-error">Cannot load book: {error}</div>}

      {snap && (
        <>
          <MidSparkline symbol={symbol} mid={snap.mid} />

          <div className="ob-stats">
            <div className="ob-stat">
              <span className="ob-stat-label">Best Bid</span>
              <span className="ob-stat-val bid">{fmtPrice(snap.best_bid)}</span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Best Ask</span>
              <span className="ob-stat-val ask">{fmtPrice(snap.best_ask)}</span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Mid</span>
              <span className="ob-stat-val">{fmtPrice(snap.mid)}</span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Spread</span>
              <span className="ob-stat-val">
                {fmtPrice(snap.spread)} <span className="ob-stat-sub">({spreadBps.toFixed(3)} bps)</span>
              </span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Levels</span>
              <span className="ob-stat-val">{snap.bid_levels}/{snap.ask_levels}</span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Seeded</span>
              <span className="ob-stat-val">{snap.seed_count} @ {fmtPrice(snap.last_mid_seed)}</span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Bid depth</span>
              <span className="ob-stat-val bid">{fmtQty(totalBidQty, 4)} <span className="ob-stat-sub">{fmtUsd(totalBidNotional, 0)}</span></span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Ask depth</span>
              <span className="ob-stat-val ask">{fmtQty(totalAskQty, 4)} <span className="ob-stat-sub">{fmtUsd(totalAskNotional, 0)}</span></span>
            </div>
            <div className="ob-stat">
              <span className="ob-stat-label">Imbalance</span>
              <span
                className={`ob-stat-val ${imbalance >= 0 ? 'bid' : 'ask'}`}
                title={`(bid - ask) / (bid + ask)`}
              >
                {imbalance >= 0 ? '+' : ''}{imbalancePct}%
                <span className="ob-stat-sub"> bid-side</span>
              </span>
            </div>
          </div>

          <div className="ladder-wrap">
            <div className="ladder-headers">
              <span>Price</span>
              <span>Size</span>
              <span>Cum Qty</span>
              <span>Notional</span>
              <span>Cum $</span>
              <span>#Ord</span>
            </div>

            <div className="ladder-side ladder-asks">
              {askRowsDisplay.length === 0 && <div className="ladder-empty">no asks</div>}
              {askRowsDisplay.map((row, i) => {
                // best ask is the LAST in display (closest to mid)
                const isBest = i === askRowsDisplay.length - 1
                return (
                  <LadderRow
                    key={`a-${row.level.price}`}
                    side="ask"
                    row={row}
                    maxCumQty={maxCumQty}
                    maxCumNotional={maxCumNotional}
                    bestRow={isBest}
                  />
                )
              })}
            </div>

            {snap && (
              <div className="ladder-mid">
                <span className="ladder-mid-label">MID</span>
                <span className="ladder-mid-val">{fmtPrice(snap.mid)}</span>
                <span className="ladder-mid-spr">Δ {fmtPrice(snap.spread)} ({spreadBps.toFixed(3)} bps)</span>
                <span className="ladder-mid-imbal" style={{ color: imbalance >= 0 ? 'var(--green)' : 'var(--red)' }}>
                  imbal {imbalance >= 0 ? '+' : ''}{imbalancePct}%
                </span>
              </div>
            )}

            <div className="ladder-side ladder-bids">
              {bidRowsDisplay.length === 0 && <div className="ladder-empty">no bids</div>}
              {bidRowsDisplay.map((row, i) => {
                const isBest = i === 0 // first row in display is best bid
                return (
                  <LadderRow
                    key={`b-${row.level.price}`}
                    side="bid"
                    row={row}
                    maxCumQty={maxCumQty}
                    maxCumNotional={maxCumNotional}
                    bestRow={isBest}
                  />
                )
              })}
            </div>
          </div>

          {/* Slippage table */}
          <div className="slip-wrap">
            <div className="slip-title">Slippage estimate</div>
            <table className="slip-table">
              <thead>
                <tr>
                  <th>Side</th>
                  {SLIPPAGE_TARGETS_USD.map((t) => (
                    <th key={t}>{fmtUsd(t, 0)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="slip-side ask">Buy</td>
                  {SLIPPAGE_TARGETS_USD.map((t) => {
                    const r = slippageBuy(t)
                    return (
                      <td key={t} className={r.ok ? '' : 'slip-fail'}>
                        {r.ok ? `≤ ${fmtPrice(r.avgPrice)}` : '—'}
                      </td>
                    )
                  })}
                </tr>
                <tr>
                  <td className="slip-side bid">Sell</td>
                  {SLIPPAGE_TARGETS_USD.map((t) => {
                    const r = slippageSell(t)
                    return (
                      <td key={t} className={r.ok ? '' : 'slip-fail'}>
                        {r.ok ? `≥ ${fmtPrice(r.avgPrice)}` : '—'}
                      </td>
                    )
                  })}
                </tr>
              </tbody>
            </table>
          </div>

          {/* Depth chart */}
          <DepthChart bids={bidsDesc} asks={asksAsc} mid={snap.mid} />

          <div className="ladder-footer">
            <span>polled {pollCount}× · refresh {REFRESH_MS}ms · seed age {(Date.now() - snap.ts_ms) / 1000 | 0}s</span>
          </div>
        </>
      )}

      <div className="order-row">
        <OrderEntryForm
          symbol={symbol}
          snapshot={snap}
          prefillPrice={pendingPrice}
          onPrefillConsumed={() => setPendingPrice('')}
          onSubmitted={(ack) => {
            setOrders((prev) => [
              ...prev,
              { ...ack, local_id: `${ack.order_id}-${Date.now()}`, symbol },
            ])
          }}
          onSymbolShortcut={(sym) => setSymbol(sym)}
        />
        <RecentTrades symbol={symbol} />
      </div>

      <OrdersList
        orders={ordersForSymbol}
        onClear={() => setOrders((prev) => prev.filter((o) => o.symbol !== symbol))}
        onCancel={(id) => setOrders((prev) => prev.map((o) => o.order_id === id ? { ...o, status: 'cancelled' } : o))}
      />

      <LiveFillsPanel symbol={symbol} />

      <PositionPanel marks={marks} />

      <OrderBookAggregate />

      <div className="risk-hedge-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 20 }}>
        <RiskConfigPanel />
        <HedgeStatusPanel />
      </div>

      <div style={{ marginTop: 20 }}>
        <PnLCurve />
      </div>

      <div style={{ marginTop: 20 }}>
        <TradeHistory />
      </div>
    </section>
  )
}

interface SlipResult {
  ok: boolean
  avgPrice: number
}

function computeSlippage(levels: BookLevel[], targetUsd: number): SlipResult {
  let remaining = targetUsd
  let totalQty = 0
  let totalCost = 0
  for (const l of levels) {
    const maxCostAtLevel = l.price * l.quantity
    if (remaining <= maxCostAtLevel) {
      const qty = remaining / l.price
      totalQty += qty
      totalCost += remaining
      remaining = 0
      break
    } else {
      totalQty += l.quantity
      totalCost += maxCostAtLevel
      remaining -= maxCostAtLevel
    }
  }
  if (remaining > 0 || totalQty === 0) return { ok: false, avgPrice: 0 }
  return { ok: true, avgPrice: totalCost / totalQty }
}