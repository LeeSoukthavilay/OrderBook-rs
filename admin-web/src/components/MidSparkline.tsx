import { useEffect, useRef, useState } from 'react'

interface SparkPoint {
  mid: number
  ts: number
}

const MAX_POINTS = 60
const W = 600
const H = 60
const PAD = 4

/**
 * Append-only buffer of mid prices. Exposed as a hook returning the
 * current buffer + an `append` callback.
 */
function useSparkline(key: string) {
  const bufRef = useRef<SparkPoint[]>([])
  const [version, setVersion] = useState(0)
  useEffect(() => {
    bufRef.current = [] // reset when key changes
    setVersion((v) => v + 1)
  }, [key])
  return {
    buffer: bufRef.current,
    version,
    append(mid: number) {
      if (!isFinite(mid) || mid <= 0) return
      const buf = bufRef.current
      buf.push({ mid, ts: Date.now() })
      if (buf.length > MAX_POINTS) buf.shift()
      setVersion((v) => v + 1)
    },
  }
}

export function MidSparkline({
  symbol,
  mid,
}: {
  symbol: string
  mid: number
}) {
  const { buffer, append, version } = useSparkline(symbol)

  useEffect(() => {
    append(mid)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mid])

  // Compute Y range
  const points = buffer
  if (points.length < 2) {
    return (
      <div className="spark-wrap">
        <div className="spark-title">Mid Price (last 15s)</div>
        <div className="spark-empty">collecting data…</div>
      </div>
    )
  }

  const minMid = Math.min(...points.map((p) => p.mid))
  const maxMid = Math.max(...points.map((p) => p.mid))
  const range = Math.max(maxMid - minMid, maxMid * 0.0001)
  const innerW = W - PAD * 2
  const innerH = H - PAD * 2

  const xOf = (i: number) => PAD + (i / (MAX_POINTS - 1)) * innerW
  const yOf = (m: number) => PAD + (1 - (m - minMid) / range) * innerH

  const pathD = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(i).toFixed(1)} ${yOf(p.mid).toFixed(1)}`)
    .join(' ')

  const last = points[points.length - 1]
  const first = points[0]
  const dir = last.mid >= first.mid ? 'up' : 'down'
  const color = dir === 'up' ? 'var(--green)' : 'var(--red)'

  // min/max labels
  const minP = points.reduce((m, p) => (p.mid < m.mid ? p : m), points[0])
  const maxP = points.reduce((m, p) => (p.mid > m.mid ? p : m), points[0])

  return (
    <div className="spark-wrap" data-version={version}>
      <div className="spark-header">
        <div className="spark-title">Mid Price (last {points.length} polls ≈ {((points.length * 250) / 1000).toFixed(1)}s)</div>
        <div className={`spark-delta spark-${dir}`}>
          {first.mid > 0 ? `${dir === 'up' ? '▲' : '▼'} ${((last.mid - first.mid) / first.mid * 100).toFixed(3)}%` : '—'}
        </div>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="spark-svg" preserveAspectRatio="none">
        <line x1={PAD} x2={W - PAD} y1={H / 2} y2={H / 2} stroke="var(--border)" strokeDasharray="2,4" />
        <path d={pathD} fill="none" stroke={color} strokeWidth={1.5} />
        <circle cx={xOf(points.length - 1)} cy={yOf(last.mid)} r={3} fill={color} />
      </svg>
      <div className="spark-axis">
        <span>min {minP.mid.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        <span>max {maxP.mid.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        <span>now {last.mid.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
      </div>
    </div>
  )
}