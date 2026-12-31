/** Local stand-in for @deepseek-ai/dsh-client-ui-primitives Modal in unit/browser harnesses. NOT the real host. */
import React from 'react'
import { createPortal } from 'react-dom'
/** The staging editor imports a host Menu; it is not exercised by these Modal-only harnesses. */
export function Menu() { return null }
export function Modal({ open, onClose, title, closeLabel, description, className, footer, children }) {
  const dialogRef = React.useRef(null)
  const restoreRef = React.useRef(null)
  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    restoreRef.current = document.activeElement
    const node = dialogRef.current
    const target = node?.querySelector('[data-modal-autofocus]') || node?.querySelector('button, input, select, textarea, [tabindex]')
    if (target && typeof target.focus === 'function') target.focus()
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose?.() }
      if (event.key !== 'Tab' || !node) return
      const items = [...node.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
      if (items.length === 0) return
      const first = items[0], last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); restoreRef.current?.focus?.() }
  }, [open, onClose])
  if (!open || typeof document === 'undefined') return null
  return createPortal(
    React.createElement('div', { className: 'host-modal-backdrop', style: { position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: 'rgba(0,0,0,.42)' }, onMouseDown: (event) => { if (event.target === event.currentTarget) onClose?.() } },
      React.createElement('div', { ref: dialogRef, role: 'dialog', 'aria-modal': 'true', 'aria-label': title, className, 'data-modal-stub': 'true' },
        React.createElement('h3', { className: 'host-modal-title' }, title),
        closeLabel ? React.createElement('button', { type: 'button', onClick: onClose, 'aria-label': closeLabel }, '×') : null,
        description ? React.createElement('p', null, description) : null,
        children,
        footer || null)),
    document.body)
}
