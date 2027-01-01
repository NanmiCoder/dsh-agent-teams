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
import { NATIVE_NOTIFICATION_STORAGE_KEY } from "./dashboard-model.js";
function resolveStorage(deps) {
    try {
        if (typeof deps.storage === 'function')
            return deps.storage();
        if (deps.storage !== undefined)
            return deps.storage;
        return typeof localStorage === 'undefined' ? undefined : localStorage;
    }
    catch {
        return undefined;
    }
}
function resolveNotificationCtor(deps) {
    try {
        if (typeof deps.notification === 'function')
            return deps.notification();
        if (deps.notification !== undefined)
            return deps.notification;
        if (typeof globalThis === 'undefined')
            return undefined;
        const ctor = globalThis.Notification;
        return typeof ctor === 'function' ? ctor : undefined;
    }
    catch {
        return undefined;
    }
}
function readPermission(ctor) {
    if (ctor === undefined)
        return undefined;
    try {
        const permission = ctor.permission;
        return permission === 'granted' || permission === 'denied' || permission === 'default' ? permission : undefined;
    }
    catch {
        return undefined;
    }
}
export function nativeStatusLabelKey(status) {
    if (status === 'on')
        return 'dash.notif.native.on';
    if (status === 'off')
        return 'dash.notif.native.off';
    if (status === 'unsupported')
        return 'dash.notif.native.unsupported';
    if (status === 'denied')
        return 'dash.notif.native.denied';
    if (status === 'requesting')
        return 'dash.notif.native.requesting';
    return 'dash.notif.native.failed';
}
/** Create a notifier. State is per-instance (hold it in a ref or module singleton). */
export function createNativeNotifier(deps = {}) {
    const listeners = new Set();
    let status = 'off';
    let enabled = false;
    let busy = false;
    const storage = () => resolveStorage(deps);
    const ctor = () => resolveNotificationCtor(deps);
    try {
        enabled = storage()?.getItem(NATIVE_NOTIFICATION_STORAGE_KEY) === 'on';
    }
    catch {
        enabled = false;
    }
    const publish = (next) => {
        status = next;
        for (const listener of listeners) {
            try {
                listener();
            }
            catch { /* listener isolation */ }
        }
    };
    const initial = () => {
        const current = ctor();
        const permission = readPermission(current);
        if (current === undefined || permission === undefined)
            return 'unsupported';
        if (!enabled)
            return 'off';
        if (permission === 'granted')
            return 'on';
        // The stored preference outlived the granted permission (reset, revoked).
        enabled = false;
        try {
            storage()?.setItem(NATIVE_NOTIFICATION_STORAGE_KEY, 'off');
        }
        catch { /* ignore */ }
        return permission === 'denied' ? 'denied' : 'off';
    };
    status = initial();
    const persist = (value) => {
        try {
            storage()?.setItem(NATIVE_NOTIFICATION_STORAGE_KEY, value);
        }
        catch { /* preference simply not persisted */ }
    };
    return {
        status() {
            if (!busy)
                status = initial();
            return status;
        },
        isEnabled() {
            return enabled && readPermission(ctor()) === 'granted';
        },
        async enable() {
            const current = ctor();
            const permission = readPermission(current);
            if (current === undefined || permission === undefined) {
                publish('unsupported');
                return status;
            }
            if (permission === 'denied') {
                enabled = false;
                persist('off');
                publish('denied');
                return status;
            }
            busy = true;
            publish('requesting');
            try {
                let result = permission;
                if (permission === 'default') {
                    result = await current.requestPermission();
                }
                if (result === 'granted') {
                    enabled = true;
                    persist('on');
                    busy = false;
                    publish('on');
                }
                else if (result === 'denied') {
                    enabled = false;
                    persist('off');
                    busy = false;
                    publish('denied');
                }
                else {
                    enabled = false;
                    persist('off');
                    busy = false;
                    publish('failed');
                }
            }
            catch {
                enabled = false;
                persist('off');
                busy = false;
                publish('failed');
            }
            return status;
        },
        disable() {
            enabled = false;
            busy = false;
            persist('off');
            publish(readPermission(ctor()) === 'denied' ? 'denied' : readPermission(ctor()) === undefined ? 'unsupported' : 'off');
        },
        notify(title, body, tag) {
            if (!enabled)
                return false;
            const current = ctor();
            if (current === undefined || readPermission(current) !== 'granted')
                return false;
            try {
                new current(title, { body, tag });
                if (status !== 'on')
                    publish('on');
                return true;
            }
            catch {
                publish('failed');
                return false;
            }
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        statusLabelKey: nativeStatusLabelKey,
    };
}
/** Stable singleton bound to the host page globals. */
let singleton;
export function nativeNotifier() {
    if (singleton === undefined)
        singleton = createNativeNotifier();
    return singleton;
}
/**
 * Push fresh notifications through the opt-in bridge with a short localized
 * digest body. Returns the number delivered natively (0 when off/unsupported).
 */
export function pushNativeNotifications(notifier, fresh, translate) {
    if (fresh.length === 0 || !notifier.isEnabled())
        return 0;
    let delivered = 0;
    for (const item of fresh.slice(0, 3)) {
        const title = translate(item.titleKey, item.params);
        const body = translate(item.bodyKey, item.params);
        if (notifier.notify(title, body, item.id))
            delivered += 1;
    }
    return delivered;
}
