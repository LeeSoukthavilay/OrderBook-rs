import { useEffect, useState, useCallback } from 'react'
import { fetchServicesHealth, type ServicesHealthResponse } from './api/health'
import { ServiceStatusGrid } from './components/ServiceStatusGrid'
import { PriceTicker } from './components/PriceTicker'
import { SymbolsManager } from './components/SymbolsManager'
import { OrderBookLadder } from './components/OrderBookLadder'
import { ToastProvider, ToastContainer, useToast } from './components/Toast'
import { PositionProvider } from './components/PositionContext'

type Tab = 'dashboard' | 'orderbook' | 'symbols'

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ok'; data: ServicesHealthResponse; at: number }
  | { kind: 'error'; message: string; at: number }

const REFRESH_MS = 3000

function AppShell() {
  const toast = useToast()
  const [tab, setTab] = useState<Tab>('dashboard')
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [lastToasted, setLastToasted] = useState<string>('')

  const reload = useCallback(async () => {
    try {
      const data = await fetchServicesHealth()
      setState({ kind: 'ok', data, at: Date.now() })
      // Toast on healthy→degraded transitions (once per change)
      if (data.overall === 'degraded' && lastToasted !== 'degraded') {
        const down = data.services.filter((s) => !s.healthy).map((s) => s.id)
        toast.warning(`${down.length} service(s) down: ${down.slice(0, 4).join(', ')}${down.length > 4 ? '…' : ''}`, 'Service health')
        setLastToasted('degraded')
      } else if (data.overall === 'healthy' && lastToasted !== 'healthy') {
        setLastToasted('healthy')
      }
    } catch (e) {
      setState({
        kind: 'error',
        message: e instanceof Error ? e.message : String(e),
        at: Date.now(),
      })
      if (lastToasted !== 'offline') {
        toast.error(`admin-api unreachable: ${e instanceof Error ? e.message : e}`, 'Connection lost')
        setLastToasted('offline')
      }
    }
  }, [toast, lastToasted])

  useEffect(() => {
    reload()
    const t = setInterval(reload, REFRESH_MS)
    return () => clearInterval(t)
  }, [reload])

  const overallLabel =
    state.kind === 'loading'
      ? 'Loading…'
      : state.kind === 'error'
        ? 'Offline'
        : state.data.overall === 'healthy'
          ? 'All Systems Operational'
          : 'Degraded'

  const overallClass =
    state.kind === 'loading'
      ? 'loading'
      : state.kind === 'error'
        ? 'degraded'
        : state.data.overall

  return (
    <div className="app">
      <header className="topbar">
        <h1>📈 Trading Platform — Admin</h1>
        <div className="meta">
          <span className={`overall ${overallClass}`}>
            <span
              className={`dot ${overallClass === 'loading' ? 'unknown' : overallClass}`}
            />
            {overallLabel}
          </span>
          <span>
            {state.kind === 'ok'
              ? `${state.data.services.filter((s) => s.healthy).length}/${state.data.services.length} up`
              : state.kind === 'error'
                ? '—'
                : '…'}
          </span>
        </div>
      </header>

      <nav className="tabs">
        <button className={`tab ${tab === 'dashboard' ? 'tab-active' : ''}`} onClick={() => setTab('dashboard')}>
          Dashboard
        </button>
        <button className={`tab ${tab === 'orderbook' ? 'tab-active' : ''}`} onClick={() => setTab('orderbook')}>
          Order Book
        </button>
        <button className={`tab ${tab === 'symbols' ? 'tab-active' : ''}`} onClick={() => setTab('symbols')}>
          Symbols
        </button>
      </nav>

      <main className="main">
        {tab === 'dashboard' && (
          <>
            <PriceTicker />
            <div className="controls" style={{ marginTop: 24 }}>
              <button onClick={reload} disabled={state.kind === 'loading'}>↻ Refresh</button>
              <div className="legend">
                <span className="legend-item"><span className="dot healthy" /> healthy</span>
                <span className="legend-item"><span className="dot unhealthy" /> unhealthy</span>
                <span className="legend-item"><span className="dot unknown" /> unknown</span>
              </div>
            </div>
            {state.kind === 'error' && (
              <div className="empty">⚠ Cannot reach admin-api: {state.message}</div>
            )}
            {state.kind === 'loading' && (
              <div className="empty">Loading service registry…</div>
            )}
            {state.kind === 'ok' && state.data.services.length === 0 && (
              <div className="empty">No services registered.</div>
            )}
            {state.kind === 'ok' && state.data.services.length > 0 && (
              <ServiceStatusGrid services={state.data.services} />
            )}
          </>
        )}

        {tab === 'symbols' && <SymbolsManager />}

        {tab === 'orderbook' && <OrderBookLadder />}
      </main>
      <ToastContainer />
    </div>
  )
}

export function App() {
  return (
    <ToastProvider>
      <PositionProvider>
        <AppShell />
      </PositionProvider>
    </ToastProvider>
  )
}