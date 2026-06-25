import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'

export type ToastType = 'success' | 'error' | 'info' | 'warning'

export interface Toast {
  id: string
  type: ToastType
  title?: string
  message: string
  /** Auto-dismiss after this many ms. 0 = persistent. */
  ttl: number
}

interface ToastApi {
  toasts: Toast[]
  show(type: ToastType, message: string, opts?: { title?: string; ttl?: number }): string
  success(message: string, title?: string): string
  error(message: string, title?: string): string
  info(message: string, title?: string): string
  warning(message: string, title?: string): string
  dismiss(id: string): void
  clear(): void
}

const ToastCtx = createContext<ToastApi | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const show = useCallback<ToastApi['show']>(
    (type, message, opts) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ttl = opts?.ttl ?? (type === 'error' ? 6000 : 4000)
      setToasts((prev) => [...prev, { id, type, message, title: opts?.title, ttl }])
      return id
    },
    [],
  )

  const api: ToastApi = {
    toasts,
    show,
    success: (m, t) => show('success', m, { title: t }),
    error: (m, t) => show('error', m, { title: t }),
    info: (m, t) => show('info', m, { title: t }),
    warning: (m, t) => show('warning', m, { title: t }),
    dismiss,
    clear: () => setToasts([]),
  }

  return <ToastCtx.Provider value={api}>{children}</ToastCtx.Provider>
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastCtx)
  if (!ctx) throw new Error('useToast() must be used inside <ToastProvider>')
  return ctx
}

function ToastItem({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  // Auto-dismiss timer
  useEffect(() => {
    if (toast.ttl <= 0) return
    const t = setTimeout(onClose, toast.ttl)
    return () => clearTimeout(t)
  }, [toast.ttl, onClose])

  const icon = (() => {
    switch (toast.type) {
      case 'success': return '✅'
      case 'error':   return '✖'
      case 'info':    return 'ⓘ'
      case 'warning': return '⚠'
    }
  })()

  return (
    <div className={`toast toast-${toast.type}`} role="status" aria-live="polite">
      <div className="toast-icon">{icon}</div>
      <div className="toast-body">
        {toast.title && <div className="toast-title">{toast.title}</div>}
        <div className="toast-msg">{toast.message}</div>
      </div>
      <button className="toast-close" onClick={onClose} aria-label="dismiss">×</button>
    </div>
  )
}

export function ToastContainer() {
  const ctx = useContext(ToastCtx)
  if (!ctx) return null
  return (
    <div className="toast-container">
      {ctx.toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onClose={() => ctx.dismiss(t.id)} />
      ))}
    </div>
  )
}