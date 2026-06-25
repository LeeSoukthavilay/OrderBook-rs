import { useEffect, useMemo, useState } from 'react'
import { fetchPnLHistory, type PnLPoint } from '../api/pnl'
import { useToast } from './Toast'

const REFRESH_MS = 2000

function fmtUsd(n: number, digits = 2): string {
  const sign = n >= 0 ? '' : '-'
  return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString()
}

export function PnLCurve() {
  const toast = useToast()
  const [data, setData] = useState<PnLPoint[]>([])
  const [error, setError] = useState<string | null>(null)
  const [scope, setScope] = useState<'all' | 'BTC' | 'ETH'>('all')

  useEffect(() => {
    let cancelled = false
    const fetchOnce = async () => {
      try {
        const sym = scope === 'all' ? undefined : `${scope}-USDPERP`
        const list = await fetchPnLHistory(sym)
        if (!cancelled) {
          setData(list)
          setError(null)
        }
      } catch (e) {
        if (!cancelled) {
          const msg = e instanceof Error ? e.message : String(e)
          setError(msg)
          if (data.length === 0) toast.error(msg, 'P&L fetch failed')
        }
      }
    }
    fetchOnce()
    const t = setInterval(fetchOnce, REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [scope, toast, data.length])

  const filtered = useMemo(() => {
    if (scope === 'all') return data
    return data.filter((p) => p.symbol === `${scope}-USDPERP`)
  }, [data, scope])

  // Build the chart
  if (filtered.length < 2) {
    return (
      <div className="pnl-wrap">
        <div className="ticker-header">
          <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
            P&L Curve
          </h3>
          <div style={{ display: 'flex', gap: 6 }}>
            {(['all', 'BTC', 'ETH'] as const).map((s) => (
              <button key={s} onClick={() => setScope(s)} className={scope === s ? 'primary' : ''}>
                {s.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="pos-empty">
          No fills yet. Submit a few orders to populate the P&L curve.
          {error && <div className="form-error" style={{ marginTop: 8 }}>{error}</div>}
        </div>
      </div>
    )
  }

  const W = 800
  const H = 200
  const PAD_L = 50
  const PAD_R = 20
  const PAD_T = 20
  const PAD_B = 30
  const innerW = W - PAD_L - PAD_R
  const innerH = H - PAD_T - PAD_B

  const minP = Math.min(...filtered.map((p) => p.cum_realized))
  const maxP = Math.max(...filtered.map((p) => p.cum_realized))
  const range = Math.max(maxP - minP, 1.0)
  // Add some padding to the range
  const padRange = range * 0.1
  const yMin = minP - padRange
  const yMax = maxP + padRange
  const yRange = yMax - yMin

  const ts0 = filtered[0].ts_ms
  const tsN = filtered[filtered.length - 1].ts_ms
  const tsRange = Math.max(tsN - ts0, 1)

  const xOf = (ts: number) => PAD_L + ((ts - ts0) / tsRange) * innerW
  const yOf = (p: number) => PAD_T + (1 - (p - yMin) / yRange) * innerH

  const pathD = filtered
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(p.ts_ms).toFixed(1)} ${yOf(p.cum_realized).toFixed(1)}`)
    .join(' ')

  // Y-axis ticks
  const yTicks = 4
  const yLabels = Array.from({ length: yTicks + 1 }, (_, i) => yMin + (yRange * i) / yTicks)

  // X-axis: time
  const xTicks = 4
  const xLabels = Array.from({ length: xTicks + 1 }, (_, i) => ts0 + (tsRange * i) / xTicks)

  // Color based on sign
  const lastP = filtered[filtered.length - 1].cum_realized
  const firstP = filtered[0].cum_realized
  const color = lastP >= firstP ? 'var(--green)' : 'var(--red)'

  // Fill area under curve
  const areaPath =
    `${pathD} L ${xOf(filtered[filtered.length - 1].ts_ms).toFixed(1)} ${yOf(0).toFixed(1)} L ${xOf(filtered[0].ts_ms).toFixed(1)} ${yOf(0).toFixed(1)} Z`

  // Zero line position
  const zeroY = yOf(0)
  const zeroVisible = yMin <= 0 && yMax >= 0

  return (
    <div className="pnl-wrap">
      <div className="ticker-header">
        <h3 className="section-title" style={{ borderBottom: 'none', margin: 0 }}>
          P&L Curve ({filtered.length} fills)
        </h3>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="age-pill age-info">{fmtUsd(lastP)}</span>
          {(['all', 'BTC', 'ETH'] as const).map((s) => (
            <button key={s} onClick={() => setScope(s)} className={scope === s ? 'primary' : ''}>
              {s.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="depth-chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="depth-chart" preserveAspectRatio="xMidYMid meet">
          {/* y grid + labels */}
          {yLabels.map((y, i) => (
            <g key={i}>
              <line
                x1={PAD_L}
                x2={W - PAD_R}
                y1={yOf(y)}
                y2={yOf(y)}
                stroke="var(--border)"
                strokeOpacity={0.3}
                strokeDasharray="2,4"
              />
              <text
                x={PAD_L - 6}
                y={yOf(y) + 4}
                fill="var(--fg-2)"
                fontSize="10"
                textAnchor="end"
                fontFamily="var(--mono)"
              >
                {fmtUsd(y, 0)}
              </text>
            </g>
          ))}

          {/* zero line */}
          {zeroVisible && (
            <line
              x1={PAD_L}
              x2={W - PAD_R}
              y1={zeroY}
              y2={zeroY}
              stroke="var(--fg-2)"
              strokeOpacity={0.5}
              strokeDasharray="4,4"
            />
          )}

          {/* x labels */}
          {xLabels.map((ts, i) => (
            <text
              key={i}
              x={xOf(ts)}
              y={H - 8}
              fill="var(--fg-2)"
              fontSize="10"
              textAnchor="middle"
              fontFamily="var(--mono)"
            >
              {fmtTime(ts)}
            </text>
          ))}

          {/* area under curve */}
          <path d={areaPath} fill={color} fillOpacity={0.15} />

          {/* line */}
          <path d={pathD} fill="none" stroke={color} strokeWidth={2} />

          {/* latest dot */}
          <circle
            cx={xOf(filtered[filtered.length - 1].ts_ms)}
            cy={yOf(lastP)}
            r={4}
            fill={color}
          />
        </svg>
      </div>
    </div>
  )
}