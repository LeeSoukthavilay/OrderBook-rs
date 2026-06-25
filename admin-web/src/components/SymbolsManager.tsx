import { useEffect, useState } from 'react'
import {
  listSymbols,
  createSymbol,
  updateSymbol,
  deleteSymbol,
  listAudit,
  type Symbol,
  type SymbolCreate,
  type SymbolPatch,
  type AuditEntry,
} from '../api/symbols'
import { useToast } from './Toast'

type Mode = 'list' | 'create' | 'edit'

interface FormState {
  id: string
  name: string
  base_asset: string
  quote_asset: string
  tick_size: string
  lot_size: string
  initial_price: string
  volatility: string
  spread_bps: string
  enabled: boolean
}

const EMPTY_FORM: FormState = {
  id: '',
  name: '',
  base_asset: '',
  quote_asset: 'USD',
  tick_size: '0.01',
  lot_size: '0.0001',
  initial_price: '',
  volatility: '0.0005',
  spread_bps: '2',
  enabled: true,
}

function fromSymbol(s: Symbol): FormState {
  return {
    id: s.id,
    name: s.name,
    base_asset: s.base_asset,
    quote_asset: s.quote_asset,
    tick_size: String(s.tick_size),
    lot_size: String(s.lot_size),
    initial_price: String(s.initial_price),
    volatility: String(s.volatility),
    spread_bps: String(s.spread_bps),
    enabled: s.enabled,
  }
}

function toCreate(f: FormState): SymbolCreate {
  return {
    id: f.id.trim(),
    name: f.name.trim(),
    base_asset: f.base_asset.trim().toUpperCase(),
    quote_asset: f.quote_asset.trim().toUpperCase(),
    tick_size: Number(f.tick_size),
    lot_size: Number(f.lot_size),
    initial_price: Number(f.initial_price),
    volatility: Number(f.volatility),
    spread_bps: Number(f.spread_bps),
    enabled: f.enabled,
  }
}

function toPatch(f: FormState): SymbolPatch {
  return {
    name: f.name.trim(),
    base_asset: f.base_asset.trim().toUpperCase(),
    quote_asset: f.quote_asset.trim().toUpperCase(),
    tick_size: Number(f.tick_size),
    lot_size: Number(f.lot_size),
    initial_price: Number(f.initial_price),
    volatility: Number(f.volatility),
    spread_bps: Number(f.spread_bps),
    enabled: f.enabled,
  }
}

export function SymbolsManager() {
  const toast = useToast()
  const [symbols, setSymbols] = useState<Symbol[] | null>(null)
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [mode, setMode] = useState<Mode>('list')
  const [editing, setEditing] = useState<Symbol | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const reload = async () => {
    try {
      const [list, au] = await Promise.all([
        listSymbols(),
        listAudit({ entity_type: 'symbol', limit: 30 }),
      ])
      setSymbols(list)
      setAudit(au)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  useEffect(() => {
    reload()
  }, [])

  const startCreate = () => {
    setForm(EMPTY_FORM)
    setEditing(null)
    setMode('create')
    setError(null)
  }

  const startEdit = (s: Symbol) => {
    setForm(fromSymbol(s))
    setEditing(s)
    setMode('edit')
    setError(null)
  }

  const cancelForm = () => {
    setMode('list')
    setEditing(null)
    setForm(EMPTY_FORM)
    setError(null)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      if (mode === 'create') {
        await createSymbol(toCreate(form))
        setInfo(`Symbol ${form.id} created`)
        toast.success(`Symbol ${form.id} created`, 'Symbols')
      } else if (mode === 'edit' && editing) {
        await updateSymbol(editing.id, toPatch(form))
        setInfo(`Symbol ${editing.id} updated`)
        toast.success(`Symbol ${editing.id} updated`, 'Symbols')
      }
      cancelForm()
      await reload()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg, 'Symbol save failed')
    } finally {
      setBusy(false)
    }
  }

  const doDelete = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await deleteSymbol(id)
      setInfo(`Symbol ${id} deleted`)
      toast.success(`Symbol ${id} deleted`, 'Symbols')
      setConfirmDelete(null)
      await reload()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg, 'Delete failed')
    } finally {
      setBusy(false)
    }
  }

  if (mode !== 'list') {
    return (
      <section>
        <h2 className="section-title">
          {mode === 'create' ? 'New Symbol' : `Edit Symbol: ${editing?.id}`}
        </h2>
        <form onSubmit={submit} className="symbol-form">
          <div className="form-grid">
            <label>
              <span>ID <em>(e.g. BTC-USDPERP)</em></span>
              <input
                value={form.id}
                disabled={mode === 'edit'}
                onChange={(e) => setForm({ ...form, id: e.target.value })}
                required
                pattern="[A-Za-z0-9_-]+"
                maxLength={64}
              />
            </label>
            <label>
              <span>Name</span>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
            </label>
            <label>
              <span>Base asset</span>
              <input value={form.base_asset} onChange={(e) => setForm({ ...form, base_asset: e.target.value })} required />
            </label>
            <label>
              <span>Quote asset</span>
              <input value={form.quote_asset} onChange={(e) => setForm({ ...form, quote_asset: e.target.value })} required />
            </label>
            <label>
              <span>Tick size</span>
              <input type="number" step="any" min="0" value={form.tick_size} onChange={(e) => setForm({ ...form, tick_size: e.target.value })} required />
            </label>
            <label>
              <span>Lot size</span>
              <input type="number" step="any" min="0" value={form.lot_size} onChange={(e) => setForm({ ...form, lot_size: e.target.value })} required />
            </label>
            <label>
              <span>Initial price</span>
              <input type="number" step="any" min="0" value={form.initial_price} onChange={(e) => setForm({ ...form, initial_price: e.target.value })} required />
            </label>
            <label>
              <span>Volatility</span>
              <input type="number" step="any" min="0" value={form.volatility} onChange={(e) => setForm({ ...form, volatility: e.target.value })} />
            </label>
            <label>
              <span>Spread (bps)</span>
              <input type="number" step="any" min="0" value={form.spread_bps} onChange={(e) => setForm({ ...form, spread_bps: e.target.value })} />
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
              <span>Enabled</span>
            </label>
          </div>
          {error && <div className="form-error">{error}</div>}
          <div className="form-actions">
            <button type="button" onClick={cancelForm} disabled={busy}>Cancel</button>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Saving…' : mode === 'create' ? 'Create' : 'Save'}
            </button>
          </div>
        </form>
      </section>
    )
  }

  return (
    <section>
      <div className="ticker-header">
        <h2 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          Symbols ({symbols?.length ?? '…'})
        </h2>
        <button className="primary" onClick={startCreate}>+ New Symbol</button>
      </div>

      {error && <div className="form-error">{error}</div>}
      {info && <div className="form-info">{info}</div>}

      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Base/Quote</th>
              <th>Tick</th>
              <th>Lot</th>
              <th>Initial</th>
              <th>Vol</th>
              <th>Spread</th>
              <th>Enabled</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {symbols === null && (
              <tr><td colSpan={10} className="ticker-empty">Loading…</td></tr>
            )}
            {symbols && symbols.length === 0 && (
              <tr><td colSpan={10} className="ticker-empty">No symbols yet — click "+ New Symbol"</td></tr>
            )}
            {symbols?.map((s) => (
              <tr key={s.id}>
                <td className="ticker-symbol">{s.id}</td>
                <td>{s.name}</td>
                <td>{s.base_asset}/{s.quote_asset}</td>
                <td className="ticker-meta">{s.tick_size}</td>
                <td className="ticker-meta">{s.lot_size}</td>
                <td className="ticker-meta">{s.initial_price}</td>
                <td className="ticker-meta">{s.volatility}</td>
                <td className="ticker-meta">{s.spread_bps}bps</td>
                <td>
                  <span className={`pill ${s.enabled ? 'pill-on' : 'pill-off'}`}>
                    {s.enabled ? 'on' : 'off'}
                  </span>
                </td>
                <td>
                  <button onClick={() => startEdit(s)} disabled={busy}>Edit</button>{' '}
                  <button
                    className="danger"
                    onClick={() => setConfirmDelete(s.id)}
                    disabled={busy}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {confirmDelete && (
        <div className="modal-backdrop" onClick={() => setConfirmDelete(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>Delete {confirmDelete}?</h3>
            <p>This will hard-delete the symbol and write an audit entry. This cannot be undone.</p>
            <div className="form-actions">
              <button onClick={() => setConfirmDelete(null)} disabled={busy}>Cancel</button>
              <button className="danger" onClick={() => doDelete(confirmDelete)} disabled={busy}>
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      <h2 className="section-title" style={{ marginTop: 24 }}>Recent Audit Log</h2>
      <div className="ticker-wrap">
        <table className="ticker-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Action</th>
              <th>Entity</th>
              <th>Actor</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody>
            {audit.length === 0 && (
              <tr><td colSpan={5} className="ticker-empty">No audit entries yet.</td></tr>
            )}
            {audit.map((a) => (
              <tr key={a.id}>
                <td className="ticker-meta">{new Date(a.ts).toLocaleString()}</td>
                <td>
                  <span className={`pill pill-${a.action}`}>{a.action}</span>
                </td>
                <td className="ticker-symbol">{a.entity_type}/{a.entity_id}</td>
                <td className="ticker-meta">{a.actor}</td>
                <td className="ticker-meta">{summarize(a)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function summarize(a: AuditEntry): string {
  if (a.action === 'create') return 'inserted'
  if (a.action === 'delete') return 'removed'
  if (a.action === 'update') {
    const before = (a.before ?? {}) as Record<string, unknown>
    const after = (a.after ?? {}) as Record<string, unknown>
    const changed: string[] = []
    for (const k of Object.keys(after)) {
      if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed.push(k)
    }
    return changed.length ? `Δ ${changed.join(', ')}` : 'no-op'
  }
  return ''
}