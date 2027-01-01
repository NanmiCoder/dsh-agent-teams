/**
 * Opt-in native notifications for the dashboard.
 *
 * Uses the standard Web Notification API exposed by the host page (on Windows
 * this is the browser/WebView2 notification bridge). It never claims a native
 * desktop bridge when the host page does not expose one: every failure mode
 * (unsupported context, denied permission, localStorage unavailable) degrades
 * to the in-panel notification centre. Nothing is requested until the user
 * explicitly enables the toggle.
 */

import { NATIVE_NOTIFICATION_STORAGE_KEY, type DashboardNotification } from './dashboard-model.ts'
import type { AgentTeamsLocaleKey } from './locales.ts'

export type NativeNotificationStatus = 'off' | 'on' | 'unsupported' | 'denied' | 'requesting' | 'failed'

export interface NativeNotificationPermission {
  readonly permission: 'default' | 'granted' | 'denied'
  requestPermission(): Promise<'default' | 'granted' | 'denied'>
}

export type NativeNotificationCtor = new (title: string, options?: { readonly body?: string; readonly tag?: string }) => unknown

export interface NativeNotifierStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface NativeNotifierDeps {
  readonly storage?: NativeNotifierStorage | (() => NativeNotifierStorage | undefined)
  readonly notification?: NativeNotificationCtor | (() => NativeNotificationCtor | undefined)
}

export interface NativeNotifier {
  status(): NativeNotificationStatus
  isEnabled(): boolean
  enable(): Promise<NativeNotificationStatus>
  disable(): void
  notify(title: string, body: string, tag: string): boolean
  subscribe(listener: () => void): () => void
  statusLabelKey(status?: NativeNotificationStatus): AgentTeamsLocaleKey
}

function resolveStorage(deps: NativeNotifierDeps): NativeNotifierStorage | undefined {
  try {
    if (typeof deps.storage === 'function') return deps.storage()
    if (deps.storage !== undefined) return deps.storage
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

function resolveNotificationCtor(deps: NativeNotifierDeps): NativeNotificationCtor | undefined {
  try {
    if (typeof deps.notification === 'function') return (deps.notification as unknown as () => NativeNotificationCtor)()
    if (deps.notification !== undefined) return deps.notification
    if (typeof globalThis === 'undefined') return undefined
    const ctor = (globalThis as { Notification?: unknown }).Notification
    return typeof ctor === 'function' ? ctor as NativeNotificationCtor : undefined
  } catch {
    return undefined
  }
}

function readPermission(ctor: NativeNotificationCtor | undefined): 'default' | 'granted' | 'denied' | undefined {
  if (ctor === undefined) return undefined
  try {
    const permission = (ctor as unknown as { permission?: unknown }).permission
    return permission === 'granted' || permission === 'denied' || permission === 'default' ? permission : undefined
  } catch {
    return undefined
  }
}

export function nativeStatusLabelKey(status: NativeNotificationStatus): AgentTeamsLocaleKey {
  if (status === 'on') return 'dash.notif.native.on'
  if (status === 'off') return 'dash.notif.native.off'
  if (status === 'unsupported') return 'dash.notif.native.unsupported'
  if (status === 'denied') return 'dash.notif.native.denied'
  if (status === 'requesting') return 'dash.notif.native.requesting'
  return 'dash.notif.native.failed'
}

/** Create a notifier. State is per-instance (hold it in a ref or module singleton). */
export function createNativeNotifier(deps: NativeNotifierDeps = {}): NativeNotifier {
  const listeners = new Set<() => void>()
  let status: NativeNotificationStatus = 'off'
  let enabled = false
  let busy = false

  const storage = (): NativeNotifierStorage | undefined => resolveStorage(deps)
  const ctor = (): NativeNotificationCtor | undefined => resolveNotificationCtor(deps)

  try {
    enabled = storage()?.getItem(NATIVE_NOTIFICATION_STORAGE_KEY) === 'on'
  } catch {
    enabled = false
  }

  const publish = (next: NativeNotificationStatus): void => {
    status = next
    for (const listener of listeners) {
      try { listener() } catch { /* listener isolation */ }
    }
  }

  const initial = (): NativeNotificationStatus => {
    const current = ctor()
    const permission = readPermission(current)
    if (current === undefined || permission === undefined) return 'unsupported'
    if (!enabled) return 'off'
    if (permission === 'granted') return 'on'
    // The stored preference outlived the granted permission (reset, revoked).
    enabled = false
    try { storage()?.setItem(NATIVE_NOTIFICATION_STORAGE_KEY, 'off') } catch { /* ignore */ }
    return permission === 'denied' ? 'denied' : 'off'
  }
  status = initial()

  const persist = (value: 'on' | 'off'): void => {
    try { storage()?.setItem(NATIVE_NOTIFICATION_STORAGE_KEY, value) } catch { /* preference simply not persisted */ }
  }

  return {
    status(): NativeNotificationStatus {
      if (!busy) status = initial()
      return status
    },
    isEnabled(): boolean {
      return enabled && readPermission(ctor()) === 'granted'
    },
    async enable(): Promise<NativeNotificationStatus> {
      const current = ctor()
      const permission = readPermission(current)
      if (current === undefined || permission === undefined) { publish('unsupported'); return status }
      if (permission === 'denied') { enabled = false; persist('off'); publish('denied'); return status }
      busy = true
      publish('requesting')
      try {
        let result: 'default' | 'granted' | 'denied' = permission
        if (permission === 'default') {
          result = await (current as unknown as NativeNotificationPermission).requestPermission()
        }
        if (result === 'granted') {
          enabled = true
          persist('on')
          busy = false
          publish('on')
        } else if (result === 'denied') {
          enabled = false
          persist('off')
          busy = false
          publish('denied')
        } else {
          enabled = false
          persist('off')
          busy = false
          publish('failed')
        }
      } catch {
        enabled = false
        persist('off')
        busy = false
        publish('failed')
      }
      return status
    },
    disable(): void {
      enabled = false
      busy = false
      persist('off')
      publish(readPermission(ctor()) === 'denied' ? 'denied' : readPermission(ctor()) === undefined ? 'unsupported' : 'off')
    },
    notify(title: string, body: string, tag: string): boolean {
      if (!enabled) return false
      const current = ctor()
      if (current === undefined || readPermission(current) !== 'granted') return false
      try {
        new current(title, { body, tag })
        if (status !== 'on') publish('on')
        return true
      } catch {
        publish('failed')
        return false
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    statusLabelKey: nativeStatusLabelKey,
  }
}

/** Stable singleton bound to the host page globals. */
let singleton: NativeNotifier | undefined
export function nativeNotifier(): NativeNotifier {
  if (singleton === undefined) singleton = createNativeNotifier()
  return singleton
}

/**
 * Push fresh notifications through the opt-in bridge with a short localized
 * digest body. Returns the number delivered natively (0 when off/unsupported).
 */
export function pushNativeNotifications(
  notifier: NativeNotifier,
  fresh: readonly DashboardNotification[],
  translate: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string,
): number {
  if (fresh.length === 0 || !notifier.isEnabled()) return 0
  let delivered = 0
  for (const item of fresh.slice(0, 3)) {
    const title = translate(item.titleKey, item.params)
    const body = translate(item.bodyKey, item.params)
    if (notifier.notify(title, body, item.id)) delivered += 1
  }
  return delivered
}
