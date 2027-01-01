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
import { type DashboardNotification } from './dashboard-model.ts';
import type { AgentTeamsLocaleKey } from './locales.ts';
export type NativeNotificationStatus = 'off' | 'on' | 'unsupported' | 'denied' | 'requesting' | 'failed';
export interface NativeNotificationPermission {
    readonly permission: 'default' | 'granted' | 'denied';
    requestPermission(): Promise<'default' | 'granted' | 'denied'>;
}
export type NativeNotificationCtor = new (title: string, options?: {
    readonly body?: string;
    readonly tag?: string;
}) => unknown;
export interface NativeNotifierStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export interface NativeNotifierDeps {
    readonly storage?: NativeNotifierStorage | (() => NativeNotifierStorage | undefined);
    readonly notification?: NativeNotificationCtor | (() => NativeNotificationCtor | undefined);
}
export interface NativeNotifier {
    status(): NativeNotificationStatus;
    isEnabled(): boolean;
    enable(): Promise<NativeNotificationStatus>;
    disable(): void;
    notify(title: string, body: string, tag: string): boolean;
    subscribe(listener: () => void): () => void;
    statusLabelKey(status?: NativeNotificationStatus): AgentTeamsLocaleKey;
}
export declare function nativeStatusLabelKey(status: NativeNotificationStatus): AgentTeamsLocaleKey;
/** Create a notifier. State is per-instance (hold it in a ref or module singleton). */
export declare function createNativeNotifier(deps?: NativeNotifierDeps): NativeNotifier;
export declare function nativeNotifier(): NativeNotifier;
/**
 * Push fresh notifications through the opt-in bridge with a short localized
 * digest body. Returns the number delivered natively (0 when off/unsupported).
 */
export declare function pushNativeNotifications(notifier: NativeNotifier, fresh: readonly DashboardNotification[], translate: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): number;
