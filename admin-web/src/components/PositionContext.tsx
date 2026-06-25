import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'

export interface Fill {
  /** unique id (client-assigned) */
  id: string
  ts_ms: number
  symbol: string
  side: 'buy' | 'sell'
  qty: number
  price: number
  /** account tag */
  account?: string
}

export interface SymbolPosition {
  symbol: string
  net_qty: number          // signed: + long, − short
  avg_entry: number        // weighted average cost basis per unit (>= 0)
  total_cost: number       // cumulative cost basis (signed by net_qty side)
  realized_pnl: number     // cumulative realized PnL (always >= 0 for gains)
  fill_count: number
  marks: { ts: number; mid: number }[]
  last_ts_ms: number
}

interface PositionApi {
  bySymbol: Record<string, SymbolPosition>
  fills: Fill[]
  /** Add a (filled) order to position accounting. */
  addFill(fill: Fill): void
  /** Update the mark (current mid) for a symbol — no PnL change, just for UI. */
  setMark(symbol: string, mid: number): void
  /** Reset all positions and fills. */
  reset(): void
}

const PosCtx = createContext<PositionApi | null>(null)

const STORAGE_KEY = 'trading-positions-v1'

interface PersistedState {
  bySymbol: Record<string, SymbolPosition>
  fills: Fill[]
}

function loadInitial(): PersistedState {
  if (typeof window === 'undefined') return { bySymbol: {}, fills: [] }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { bySymbol: {}, fills: [] }
    return JSON.parse(raw) as PersistedState
  } catch {
    return { bySymbol: {}, fills: [] }
  }
}

export function PositionProvider({ children }: { children: ReactNode }) {
  const initial = loadInitial()
  const [bySymbol, setBySymbol] = useState<Record<string, SymbolPosition>>(
    initial.bySymbol,
  )
  const [fills, setFills] = useState<Fill[]>(initial.fills)

  // Persist to localStorage
  useEffect(() => {
    try {
      const payload: PersistedState = { bySymbol, fills }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // ignore quota errors
    }
  }, [bySymbol, fills])

  const addFill = useCallback((fill: Fill) => {
    setFills((prev) => [...prev, fill])
    setBySymbol((prev) => {
      const cur =
        prev[fill.symbol] ??
        {
          symbol: fill.symbol,
          net_qty: 0,
          avg_entry: 0,
          total_cost: 0,
          realized_pnl: 0,
          fill_count: 0,
          marks: [],
          last_ts_ms: 0,
        }
      const next: SymbolPosition = { ...cur, fill_count: cur.fill_count + 1, last_ts_ms: fill.ts_ms }

      const signedQty = fill.side === 'buy' ? fill.qty : -fill.qty
      const signedCost = signedQty * fill.price // signed cash impact

      const newNet = cur.net_qty + signedQty

      // Realize PnL when position crosses zero or reduces
      let realizedDelta = 0
      if (cur.net_qty !== 0 && Math.sign(cur.net_qty) === Math.sign(signedQty) === false && signedQty !== 0) {
        // This fill REDUCES the position (opposite signs)
        const closingQty = Math.min(Math.abs(signedQty), Math.abs(cur.net_qty))
        // PnL per unit = entry - exit for long reduction (negative sign convention: short at 100, close at 90 = +10)
        const exitPrice = fill.price
        // For LONG: profit = (exit - entry) * qty
        // For SHORT: profit = (entry - exit) * qty
        const pnlPerUnit =
          cur.net_qty > 0 ? exitPrice - cur.avg_entry : cur.avg_entry - exitPrice
        realizedDelta = closingQty * pnlPerUnit
      } else if (cur.net_qty === 0 && newNet !== 0) {
        // opening a fresh position — no realization
      } else if (cur.net_qty !== 0 && Math.sign(cur.net_qty) === Math.sign(signedQty)) {
        // adding to existing same-side position — no realization
      }

      next.realized_pnl = cur.realized_pnl + realizedDelta

      if (newNet === 0) {
        next.net_qty = 0
        next.avg_entry = 0
        next.total_cost = 0
      } else if (
        cur.net_qty === 0 ||
        (cur.net_qty > 0 && signedQty > 0) ||
        (cur.net_qty < 0 && signedQty < 0)
      ) {
        // Adding to (or opening) a same-side position.
        // Use signed cost accounting: total_cost = sum of signed qty*price for entries
        // avg_entry is always positive (we use |net_qty| as denominator and |total_cost|)
        next.total_cost = cur.total_cost + signedCost
        next.net_qty = newNet
        next.avg_entry = Math.abs(next.total_cost / next.net_qty)
      } else {
        // Reducing (or flipping) the position
        next.total_cost = cur.total_cost + signedCost
        next.net_qty = newNet
        if (newNet !== 0) {
          // If we flipped sign, the residual becomes the entry for the new side
          next.avg_entry = fill.price
          next.total_cost = newNet * fill.price
        } else {
          next.avg_entry = 0
          next.total_cost = 0
        }
      }

      return { ...prev, [fill.symbol]: next }
    })
  }, [])

  const setMark = useCallback((symbol: string, mid: number) => {
    if (!isFinite(mid) || mid <= 0) return
    setBySymbol((prev) => {
      const cur =
        prev[symbol] ??
        {
          symbol,
          net_qty: 0,
          avg_entry: 0,
          total_cost: 0,
          realized_pnl: 0,
          fill_count: 0,
          marks: [],
          last_ts_ms: 0,
        }
      const now = Date.now()
      // Keep last 600 marks (~10 min at 1Hz, ~1 min at 10Hz) — throttled below.
      const marks = [...cur.marks, { ts: now, mid }]
      if (marks.length > 600) marks.splice(0, marks.length - 600)
      return { ...prev, [symbol]: { ...cur, marks, last_ts_ms: now } }
    })
  }, [])

  const reset = useCallback(() => {
    setBySymbol({})
    setFills([])
  }, [])

  const api: PositionApi = { bySymbol, fills, addFill, setMark, reset }

  return <PosCtx.Provider value={api}>{children}</PosCtx.Provider>
}

export function usePosition(): PositionApi {
  const ctx = useContext(PosCtx)
  if (!ctx) throw new Error('usePosition() must be used inside <PositionProvider>')
  return ctx
}

export function unrealizedPnl(p: SymbolPosition, mark: number): number {
  if (p.net_qty === 0 || mark <= 0) return 0
  if (p.net_qty > 0) return (mark - p.avg_entry) * p.net_qty
  return (p.avg_entry - mark) * Math.abs(p.net_qty)
}