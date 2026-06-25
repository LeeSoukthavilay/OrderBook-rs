import { useEffect, useState } from 'react'
import { submitOrder, type OrderAck } from '../api/orders'
import type { BookSnapshot } from '../api/orderbook'
import { useToast } from './Toast'
import { usePosition } from './PositionContext'

interface Props {
  symbol: string
  snapshot: BookSnapshot | null
  prefillPrice?: string
  onPrefillConsumed?: () => void
  onSubmitted: (ack: OrderAck) => void
  onSymbolShortcut?: (symbol: string) => void
}

export function OrderEntryForm({
  symbol,
  snapshot,
  prefillPrice,
  onPrefillConsumed,
  onSubmitted,
  onSymbolShortcut,
}: Props) {
  // Apply prefill from CompactLadder click.
  useEffect(() => {
    if (prefillPrice) {
      setPriceStr(prefillPrice)
      onPrefillConsumed?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillPrice])
  const toast = useToast()
  const pos = usePosition()
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [priceStr, setPriceStr] = useState('')
  const [qtyStr, setQtyStr] = useState('')
  const [account, setAccount] = useState('admin-ui')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastAck, setLastAck] = useState<OrderAck | null>(null)

  // Suggest price relative to current book
  const suggestedPrice = side === 'buy' ? snapshot?.best_ask : snapshot?.best_bid

  const fillSuggested = () => {
    if (suggestedPrice != null && suggestedPrice > 0) {
      setPriceStr(suggestedPrice.toFixed(2))
    }
  }
  const fillMid = () => {
    if (snapshot && snapshot.mid > 0) setPriceStr(snapshot.mid.toFixed(2))
  }
  const fillSmall = () => setQtyStr('0.001')
  const clearForm = () => {
    setPriceStr('')
    setQtyStr('')
    setError(null)
    setLastAck(null)
  }

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    setError(null)
    setLastAck(null)
    const price = Number(priceStr)
    const quantity = Number(qtyStr)
    if (!price || price <= 0) {
      setError('price must be > 0')
      toast.warning('price must be > 0', 'Invalid input')
      return
    }
    if (!quantity || quantity <= 0) {
      setError('quantity must be > 0')
      toast.warning('quantity must be > 0', 'Invalid input')
      return
    }
    setBusy(true)
    try {
      const ack = await submitOrder(symbol, {
        side,
        price,
        quantity,
        account: account || undefined,
      })
      setLastAck(ack)
      onSubmitted(ack)
      // MVP 5: feed REAL fills (from ack.trades) into position accounting.
      // If no fills (resting order), book 1 fill at the submitted price.
      if (ack.trades && ack.trades.length > 0) {
        for (const t of ack.trades) {
          pos.addFill({
            id: t.trade_id,
            ts_ms: ack.ts_ms,
            symbol,
            side: t.side as 'buy' | 'sell',
            qty: t.quantity,
            price: t.price,
            account: account || undefined,
          })
        }
      } else {
        // Order is resting on book — record a "pending fill" so positions
        // reflect exposure even before matching. (Cancelled orders would
        // need a cancel API; not in MVP scope.)
        pos.addFill({
          id: `${ack.order_id}-pending-${Date.now()}`,
          ts_ms: ack.ts_ms,
          symbol,
          side,
          qty: quantity,
          price,
          account: account || undefined,
        })
      }
      toast.success(
        ack.filled_quantity > 0
          ? `FILLED ${ack.filled_quantity} @ ${ack.average_fill_price?.toFixed(2) ?? '?'} (order #${ack.order_id})`
          : `Resting on book (order #${ack.order_id})`,
        `${symbol}`,
      )
      setQtyStr('')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      toast.error(msg, `Order rejected`)
    } finally {
      setBusy(false)
    }
  }

  // Global keyboard shortcuts. Active when NOT typing in an input.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      const isInput =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT'
      // Allow Escape + some keys even inside inputs.
      const key = e.key.toLowerCase()

      // Always: Esc clears form
      if (key === 'escape') {
        clearForm()
        if (target instanceof HTMLElement) target.blur()
        e.preventDefault()
        return
      }

      if (isInput) return
      if (busy) return

      switch (key) {
        case 'b':
          setSide('buy')
          toast.info('Side → BUY', 'Keyboard')
          e.preventDefault()
          break
        case 's':
          setSide('sell')
          toast.info('Side → SELL', 'Keyboard')
          e.preventDefault()
          break
        case 'm':
          if (snapshot && snapshot.mid > 0) {
            setPriceStr(snapshot.mid.toFixed(2))
            toast.info(`Price = mid ${snapshot.mid.toFixed(2)}`, 'Keyboard')
            e.preventDefault()
          }
          break
        case 'a':
          if (suggestedPrice && suggestedPrice > 0) {
            setPriceStr(suggestedPrice.toFixed(2))
            toast.info(
              `Price = ${side === 'buy' ? 'best ask' : 'best bid'} ${suggestedPrice.toFixed(2)}`,
              'Keyboard',
            )
            e.preventDefault()
          }
          break
        case '1':
          if (onSymbolShortcut) {
            onSymbolShortcut('BTC-USDPERP')
            e.preventDefault()
          }
          break
        case '2':
          if (onSymbolShortcut) {
            onSymbolShortcut('ETH-USDPERP')
            e.preventDefault()
          }
          break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, snapshot, suggestedPrice, side, toast, onSymbolShortcut])

  const isBuy = side === 'buy'

  return (
    <div className="order-form-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Submit Order · {symbol}
        </h3>
        <div className="side-toggle">
          <button
            type="button"
            className={isBuy ? 'side-btn side-buy active' : 'side-btn side-buy'}
            onClick={() => setSide('buy')}
            disabled={busy}
            title="Shortcut: B"
          >
            BUY
          </button>
          <button
            type="button"
            className={!isBuy ? 'side-btn side-sell active' : 'side-btn side-sell'}
            onClick={() => setSide('sell')}
            disabled={busy}
            title="Shortcut: S"
          >
            SELL
          </button>
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        onKeyDown={(e) => {
          // Allow Enter to submit even when typing in input
          if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
            e.preventDefault()
            submit()
          }
        }}
        className="order-form"
      >
        <label>
          <span>Price</span>
          <div className="input-row">
            <input
              type="number"
              step="any"
              min="0"
              value={priceStr}
              onChange={(e) => setPriceStr(e.target.value)}
              placeholder={suggestedPrice ? suggestedPrice.toFixed(2) : '0.00'}
              required
            />
            <div className="quick-btns">
              <button type="button" onClick={fillMid} disabled={busy || !snapshot} title="M">mid</button>
              <button type="button" onClick={fillSuggested} disabled={busy || suggestedPrice == null} title="A">
                {isBuy ? 'best ask' : 'best bid'}
              </button>
            </div>
          </div>
        </label>

        <label>
          <span>Quantity</span>
          <div className="input-row">
            <input
              type="number"
              step="any"
              min="0"
              value={qtyStr}
              onChange={(e) => setQtyStr(e.target.value)}
              placeholder="0.0000"
              required
            />
            <div className="quick-btns">
              <button type="button" onClick={fillSmall} disabled={busy}>0.001</button>
            </div>
          </div>
        </label>

        <label>
          <span>Account (optional)</span>
          <input
            type="text"
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            maxLength={32}
            placeholder="admin-ui"
          />
        </label>

        {snapshot && (
          <div className="order-summary">
            <span>Notional: ${(Number(priceStr || 0) * Number(qtyStr || 0)).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
            {suggestedPrice != null && Number(priceStr) > 0 && (
              <span className={Number(priceStr) >= snapshot.mid ? 'price-above' : 'price-below'}>
                {Number(priceStr) >= snapshot.mid ? '↑ above mid' : '↓ below mid'}
              </span>
            )}
          </div>
        )}

        {error && <div className="form-error">{error}</div>}
        {lastAck && (
          <div className="form-info">
            ✅ Order #{lastAck.order_id} accepted · {lastAck.side} {lastAck.quantity} @ {lastAck.price.toFixed(2)} · {lastAck.message}
          </div>
        )}

        <div className="form-actions">
          <button
            type="submit"
            className={isBuy ? 'primary buy-btn' : 'primary sell-btn'}
            disabled={busy}
            title="Enter"
          >
            {busy ? 'Submitting…' : `${isBuy ? 'BUY' : 'SELL'} ${symbol} (↵)`}
          </button>
        </div>
      </form>

      <div className="kbd-hints">
        <span className="kbd-hint-label">Shortcuts</span>
        <kbd>B</kbd>/<kbd>S</kbd> side
        <kbd>M</kbd> mid
        <kbd>A</kbd> best {isBuy ? 'ask' : 'bid'}
        <kbd>1</kbd>/<kbd>2</kbd> BTC/ETH
        <kbd>↵</kbd> submit
        <kbd>Esc</kbd> clear
      </div>
    </div>
  )
}