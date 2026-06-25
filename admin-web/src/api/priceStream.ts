export interface PriceTick {
  symbol: string
  ts_ms: number
  mid: number
  best_bid: number
  best_ask: number
  mark: number
}

export type PriceStreamStatus =
  | { kind: 'connecting' }
  | { kind: 'open'; receivedAt: number }
  | { kind: 'closed'; reason: string }
  | { kind: 'error'; error: string }

const RECONNECT_MS = 2000

export type PriceTickHandler = (tick: PriceTick) => void

export interface PriceStream {
  close(): void
}

/**
 * Connects to the admin-api WebSocket and invokes `onTick` for every price
 * frame. Auto-reconnects on close/error. Replay-safe: a stale `lastTickBySym`
 * map can be passed to keep the last known price between reconnects.
 */
export function connectPriceStream(
  onTick: PriceTickHandler,
  onStatus: (s: PriceStreamStatus) => void,
): PriceStream {
  let ws: WebSocket | null = null
  let stopped = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  const url = (() => {
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
    return `${proto}://${window.location.host}/ws/prices`
  })()

  const open = () => {
    if (stopped) return
    onStatus({ kind: 'connecting' })
    try {
      ws = new WebSocket(url)
    } catch (e) {
      onStatus({ kind: 'error', error: String(e) })
      scheduleReconnect()
      return
    }
    ws.onopen = () => onStatus({ kind: 'open', receivedAt: Date.now() })
    ws.onmessage = (e) => {
      try {
        const data = JSON.parse(typeof e.data === 'string' ? e.data : '')
        // Skip control frames (e.g. {"type":"hello",...})
        if (data && typeof data === 'object' && 'mid' in data && 'symbol' in data) {
          onTick(data as PriceTick)
        }
      } catch {
        // Ignore non-JSON frames
      }
    }
    ws.onerror = () => onStatus({ kind: 'error', error: 'websocket error' })
    ws.onclose = (ev) => {
      onStatus({ kind: 'closed', reason: `code=${ev.code}` })
      scheduleReconnect()
    }
  }

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      open()
    }, RECONNECT_MS)
  }

  open()

  return {
    close() {
      stopped = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (ws) {
        ws.onclose = null
        ws.close()
        ws = null
      }
    },
  }
}