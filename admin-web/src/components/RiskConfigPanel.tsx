import { useEffect, useState } from 'react'
import { fetchRiskConfigs, upsertRiskConfig, type RiskConfig } from '../api/risk'
import { useToast } from './Toast'

const SYMBOLS = ['BTC-USDPERP', 'ETH-USDPERP']

export function RiskConfigPanel() {
  const toast = useToast()
  const [configs, setConfigs] = useState<Record<string, RiskConfig>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [form, setForm] = useState<Partial<RiskConfig>>({})
  const [busy, setBusy] = useState(false)

  const reload = async () => {
    try {
      const list = await fetchRiskConfigs()
      const map: Record<string, RiskConfig> = {}
      list.forEach((c) => (map[c.symbol] = c))
      setConfigs(map)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e), 'Risk fetch failed')
    }
  }

  useEffect(() => {
    reload()
    const t = setInterval(reload, 5000)
    return () => clearInterval(t)
  }, [])

  const startEdit = (c: RiskConfig) => {
    setEditing(c.symbol)
    setForm({
      max_open_orders: c.max_open_orders,
      max_notional: c.max_notional,
      max_position: c.max_position,
      kill_switch_active: c.kill_switch_active,
    })
  }

  const save = async () => {
    if (!editing) return
    setBusy(true)
    try {
      await upsertRiskConfig(editing, form)
      toast.success(`Risk config for ${editing} updated`, 'Risk')
      setEditing(null)
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e), 'Risk save failed')
    } finally {
      setBusy(false)
    }
  }

  const toggleKill = async (sym: string, current: boolean) => {
    try {
      await upsertRiskConfig(sym, { kill_switch_active: !current })
      toast.warning(`${sym} kill switch: ${!current ? 'ACTIVATED' : 'cleared'}`, 'Kill switch')
      await reload()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e), 'Kill switch failed')
    }
  }

  return (
    <div className="risk-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Risk Configuration
        </h3>
        <button onClick={reload}>refresh</button>
      </div>
      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>Symbol</th>
              <th>Max open orders</th>
              <th>Max notional ($)</th>
              <th>Max position</th>
              <th>Kill switch</th>
              <th>Updated</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {SYMBOLS.map((sym) => {
              const c = configs[sym]
              if (!c) {
                return (
                  <tr key={sym}>
                    <td className="ticker-symbol">{sym}</td>
                    <td colSpan={6} className="ticker-empty">loading…</td>
                  </tr>
                )
              }
              const editingThis = editing === sym
              return (
                <tr key={sym}>
                  <td className="ticker-symbol">{sym}</td>
                  <td className="ticker-meta">
                    {editingThis ? (
                      <input
                        type="number"
                        min="1"
                        value={form.max_open_orders ?? 0}
                        onChange={(e) => setForm((f) => ({ ...f, max_open_orders: Number(e.target.value) }))}
                        style={{ width: 80 }}
                      />
                    ) : c.max_open_orders}
                  </td>
                  <td className="ticker-meta">
                    {editingThis ? (
                      <input
                        type="number"
                        min="0"
                        step="100"
                        value={form.max_notional ?? 0}
                        onChange={(e) => setForm((f) => ({ ...f, max_notional: Number(e.target.value) }))}
                        style={{ width: 120 }}
                      />
                    ) : c.max_notional.toLocaleString()}
                  </td>
                  <td className="ticker-meta">
                    {editingThis ? (
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={form.max_position ?? 0}
                        onChange={(e) => setForm((f) => ({ ...f, max_position: Number(e.target.value) }))}
                        style={{ width: 80 }}
                      />
                    ) : c.max_position}
                  </td>
                  <td>
                    <span
                      className={`pill ${c.kill_switch_active ? 'pill-off' : 'pill-on'}`}
                      style={{
                        background: c.kill_switch_active ? 'rgba(248, 81, 73, 0.18)' : 'rgba(63, 185, 80, 0.12)',
                        color: c.kill_switch_active ? 'var(--red)' : 'var(--green)',
                        cursor: 'pointer',
                      }}
                      onClick={() => toggleKill(sym, c.kill_switch_active)}
                      title="Click to toggle"
                    >
                      {c.kill_switch_active ? 'HALTED' : 'live'}
                    </span>
                  </td>
                  <td className="ticker-meta">{new Date(c.updated_at).toLocaleTimeString()}</td>
                  <td>
                    {editingThis ? (
                      <>
                        <button onClick={save} disabled={busy} className="primary">
                          save
                        </button>
                        <button onClick={() => setEditing(null)} disabled={busy}>
                          cancel
                        </button>
                      </>
                    ) : (
                      <button onClick={() => startEdit(c)}>edit</button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}