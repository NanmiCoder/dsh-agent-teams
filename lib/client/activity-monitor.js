/** Shared, demand-driven state for the AgentTeams browser monitor. */
const targets = new Map();
const targetListeners = new Set();
const snapshotListeners = new Set();
let targetSnapshot = [];
let activitySnapshots = { teams: [], archivedTeams: [] };
// Keep recent successful visits during reconnects without retaining every
// conversation's activity and full archive for the life of the tab.
const MAX_RETAINED_SCOPES = 8;
const scopedSnapshots = {
    teams: new Map(),
    archivedTeams: new Map(),
};
let hasGlobalTeamsSnapshot = false;
function targetKey(sessionId, teamId) {
    return `${sessionId}\u0000${teamId}`;
}
function publishTargets() {
    targetSnapshot = [...targets.values()]
        .filter((target) => target.active)
        .map(({ key, sessionId, teamId }) => ({ key, sessionId, teamId }));
    for (const listener of targetListeners)
        listener();
}
/** Subscribe to the active monitor-target list (React external-store shape). */
export function subscribeActivityMonitorTargets(listener) {
    targetListeners.add(listener);
    return () => { targetListeners.delete(listener); };
}
/** Read the stable active-target snapshot. */
export function getActivityMonitorTargetsSnapshot() {
    return targetSnapshot;
}
/**
 * Register one successful AgentTeams card as a monitoring demand.
 *
 * The returned cleanup is reference-counted so multiple cards and React
 * StrictMode remounts cannot stop another card's monitor.
 */
export function monitorAgentTeam(sessionId, teamId) {
    const owner = sessionId.trim();
    const id = teamId.trim();
    if (owner === '' || id === '')
        return () => { };
    const key = targetKey(owner, id);
    const existing = targets.get(key);
    if (existing === undefined) {
        targets.set(key, { key, sessionId: owner, teamId: id, refs: 1, active: true });
        publishTargets();
    }
    else {
        existing.refs += 1;
        if (!existing.active) {
            existing.active = true;
            publishTargets();
        }
    }
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        const current = targets.get(key);
        if (current === undefined)
            return;
        current.refs -= 1;
        if (current.refs <= 0) {
            targets.delete(key);
            if (current.active)
                publishTargets();
        }
    };
}
/** Stop polling targets whose final archived snapshot has been captured. */
export function settleActivityMonitorTargets(keys) {
    let changed = false;
    for (const key of keys) {
        const target = targets.get(key);
        if (target?.active !== true)
            continue;
        target.active = false;
        changed = true;
    }
    if (changed)
        publishTargets();
}
/** Subscribe to the shared live/archive snapshot. */
export function subscribeActivitySnapshots(listener) {
    snapshotListeners.add(listener);
    return () => { snapshotListeners.delete(listener); };
}
/** Read the stable shared live/archive snapshot. */
export function getActivitySnapshotsSnapshot() {
    return activitySnapshots;
}
/** Read the rows owned by one route and optional scope for ETag comparison. */
export function getPublishedActivityRows(field, scope) {
    return scope === undefined ? activitySnapshots[field] : scopedSnapshots[field].get(scope);
}
function replaceActivityRows(field, rows, scope) {
    const current = activitySnapshots[field];
    if (rows === undefined)
        return current;
    const recent = scopedSnapshots[field];
    if (scope === undefined) {
        recent.clear();
        return rows;
    }
    const previous = recent.get(scope);
    recent.delete(scope);
    recent.set(scope, rows);
    const oldest = recent.size > MAX_RETAINED_SCOPES ? recent.keys().next().value : undefined;
    if (oldest !== undefined)
        recent.delete(oldest);
    if (previous === rows)
        return current;
    const otherRows = current.filter(team => team.captainSessionId !== scope && team.captainSessionId !== oldest);
    return otherRows.length === current.length && rows.length === 0 ? current : [...otherRows, ...rows];
}
/** Read which scopes have been freshly fetched into the shared activity store. */
export function getActivityLiveCoverage() {
    return {
        global: hasGlobalTeamsSnapshot,
        scopes: new Set(scopedSnapshots.teams.keys()),
    };
}
/** Publish full state-route responses or replace the rows for just one captain. */
export function updateActivitySnapshots(update, scope) {
    const coverageChanged = update.teams !== undefined && (scope === undefined ? !hasGlobalTeamsSnapshot : !scopedSnapshots.teams.has(scope));
    if (update.teams !== undefined && scope === undefined) {
        hasGlobalTeamsSnapshot = true;
    }
    const next = {
        teams: replaceActivityRows('teams', update.teams, scope),
        archivedTeams: replaceActivityRows('archivedTeams', update.archivedTeams, scope),
    };
    if (!coverageChanged && next.teams === activitySnapshots.teams && next.archivedTeams === activitySnapshots.archivedTeams)
        return;
    activitySnapshots = next;
    for (const listener of snapshotListeners)
        listener();
}
/** Poll cadence for the live host snapshot route. */
export const ACTIVITY_POLL_MS = 1000;
/**
 * Low-frequency probe cadence while a cardless discovery session still owns
 * no team. The probe keeps the panel able to pick up a team created later in
 * that session (e.g. a run_code-wrapped agent_teams_create) without turning
 * every ordinary session into a one-second filesystem scan.
 */
export const ACTIVITY_PROBE_MS = 5000;
/** Host routes serving snapshots and runtime-control mutations. */
export const ACTIVITY_STATE_URL = '/plugins/dsh-agent-teams/state';
export const ACTIVITY_HALT_URL = '/plugins/dsh-agent-teams/halt';
export const ACTIVITY_PAUSE_URL = '/plugins/dsh-agent-teams/pause';
export const ACTIVITY_RESUME_URL = '/plugins/dsh-agent-teams/resume';
export const ACTIVITY_MEMBER_MODEL_URL = '/plugins/dsh-agent-teams/member-model';
export const ACTIVITY_MODELS_URL = '/plugins/dsh-agent-teams/models';
export const ACTIVITY_MESSAGE_URL = '/plugins/dsh-agent-teams/message';
export const ACTIVITY_REASSIGN_URL = '/plugins/dsh-agent-teams/reassign';
export const ACTIVITY_ARCHIVE_URL = '/plugins/dsh-agent-teams/archive';
export const ACTIVITY_COMPACT_URL = '/plugins/dsh-agent-teams/compact';
/** Listeners notified when a UI mutation requests an immediate snapshot refresh. */
const refreshListeners = new Set();
/** Trigger an immediate poll across mounted activity & console controllers. */
export function requestActivityRefresh() {
    for (const listener of refreshListeners)
        listener();
}
/** Subscribe to immediate refresh triggers (used by console and session pollers). */
export function subscribeActivityRefresh(listener) {
    refreshListeners.add(listener);
    return () => { refreshListeners.delete(listener); };
}
async function readActivityTeams(response, scope) {
    if (!response.ok)
        throw new Error('Activity unavailable');
    const body = (await response.json());
    if (!Array.isArray(body?.teams) || body.teams.some(team => typeof team?.teamId !== 'string' || typeof team?.captainSessionId !== 'string')) {
        throw new Error('Invalid activity response');
    }
    const teams = body.teams;
    // Older hosts can ignore the query and send every team's row.
    return scope === undefined ? teams : teams.filter(team => team.captainSessionId === scope);
}
/**
 * Start the single polling loop for the current session's requested targets.
 *
 * With neither targets nor a discovery session this is deliberately inert.
 * Explicit card targets poll at the live cadence from the start. A discovery
 * session performs an immediate live+archive restore pass, then — while it
 * still owns no team — probes on a low-frequency cadence, so a team created
 * later in that session (e.g. a run_code-wrapped agent_teams_create) is
 * discovered without a manual reload, without turning every ordinary session
 * into a one-second filesystem scan. The moment a team for the discovery
 * session appears, the controller upgrades to the live one-second cadence for
 * the rest of its lifetime. The caller — the session view, which stops the
 * controller when the session is no longer current — bounds the lifetime, and
 * archive state is refreshed when a target or a previously discovered live
 * team disappears.
 */
export function startActivityPolling(monitorTargets, runtime = {}) {
    const discoverySessionId = runtime.discoverySessionId?.trim();
    if (monitorTargets.length === 0 && (discoverySessionId === undefined || discoverySessionId === '')) {
        return { firstTick: Promise.resolve(), stop: () => { } };
    }
    const fetchState = runtime.fetchState ?? ((url, init) => fetch(url, init));
    const schedule = runtime.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
    const cancel = runtime.cancel ?? ((timer) => { clearInterval(timer); });
    const publishSnapshots = runtime.publishSnapshots ?? updateActivitySnapshots;
    const getPublishedRows = runtime.getPublishedRows
        ?? (runtime.publishSnapshots === undefined ? getPublishedActivityRows : undefined);
    const settleTargets = runtime.settleTargets ?? settleActivityMonitorTargets;
    const owners = new Set(monitorTargets.map(target => target.sessionId));
    if (discoverySessionId)
        owners.add(discoverySessionId);
    const scope = owners.size === 1 ? owners.values().next().value : undefined;
    const sessionQuery = scope ? new URLSearchParams({ session: scope }).toString() : '';
    const liveUrl = sessionQuery === '' ? ACTIVITY_STATE_URL : `${ACTIVITY_STATE_URL}?${sessionQuery}&summary=1`;
    const archiveUrl = `${ACTIVITY_STATE_URL}?archived=1${sessionQuery === '' ? '' : `&${sessionQuery}`}`;
    const conditionalHeaders = (tag) => tag === undefined ? {} : { headers: { 'if-none-match': tag } };
    // A manual retry can publish to the same store. A 304 only validates the
    // body this controller applied, so send its tag while that body is shown.
    const stillPublished = (field, snapshot) => getPublishedRows === undefined || getPublishedRows(field, scope) === snapshot?.teams;
    let cancelled = false;
    let inFlight = false;
    // Explicit card targets are demanded work: start at the live cadence. A
    // discovery session starts probing low-frequency and upgrades on detection.
    let hot = monitorTargets.length > 0;
    let discoveredLiveKeys = new Set();
    // Archive work stays pending after a failed request, even when the next live
    // request is a 304 and does not publish or recompute the live snapshot.
    let archiveRefreshPending = Boolean(discoverySessionId);
    let missingTargets = new Set();
    let publishedLive;
    let publishedArchive;
    let controller;
    let timer;
    let consecutiveErrors = 0;
    const usesDefaultSchedule = runtime.schedule === undefined;
    const intervalMs = () => {
        const base = hot ? ACTIVITY_POLL_MS : ACTIVITY_PROBE_MS;
        if (!usesDefaultSchedule || consecutiveErrors === 0)
            return base;
        return Math.min(30_000, base * (2 ** Math.min(consecutiveErrors, 5)));
    };
    const reschedule = () => {
        cancel(timer);
        timer = schedule(() => { void tick(); }, intervalMs());
    };
    const pageHidden = () => (usesDefaultSchedule && typeof document !== 'undefined' && document.visibilityState === 'hidden');
    const tick = async (force = false) => {
        if (inFlight || cancelled)
            return;
        if (!force && pageHidden())
            return;
        inFlight = true;
        controller = new AbortController();
        try {
            const liveTag = stillPublished('teams', publishedLive) ? publishedLive?.tag : undefined;
            const liveResponse = await fetchState(liveUrl, {
                cache: 'no-store',
                signal: controller.signal,
                ...conditionalHeaders(liveTag),
            });
            if (cancelled)
                return;
            if (liveResponse.status !== 304 || liveTag === undefined) {
                const liveTeams = await readActivityTeams(liveResponse, scope);
                if (cancelled)
                    return;
                publishSnapshots({ teams: liveTeams }, scope);
                if (cancelled)
                    return;
                publishedLive = { teams: liveTeams, tag: liveResponse.headers?.get('etag') ?? undefined };
                const previousDiscoveredKeys = discoveredLiveKeys;
                discoveredLiveKeys = new Set(discoverySessionId
                    ? liveTeams.filter(team => team.captainSessionId === discoverySessionId).map(team => team.teamId)
                    : []);
                archiveRefreshPending ||= [...previousDiscoveredKeys].some(teamId => !discoveredLiveKeys.has(teamId));
                missingTargets = new Set(monitorTargets.filter(target => !liveTeams.some(team => team.captainSessionId === target.sessionId && team.teamId === target.teamId)).map(target => target.key));
                // A discovery session found its first team: keep the live cadence.
                if (!hot && discoveredLiveKeys.size > 0) {
                    hot = true;
                    reschedule();
                }
            }
            else if (!stillPublished('teams', publishedLive)) {
                // A concurrent write landed while the conditional request was in flight.
                return;
            }
            if (consecutiveErrors > 0) {
                consecutiveErrors = 0;
                reschedule();
            }
            runtime.onStatus?.('ready');
            const archiveReplaced = publishedArchive !== undefined && !stillPublished('archivedTeams', publishedArchive);
            if (cancelled || (missingTargets.size === 0 && !archiveRefreshPending && !archiveReplaced))
                return;
            // Archives are immutable per team generation. A successful fallback
            // retires every missing explicit target, including legacy cards whose
            // host archive no longer exists; a discovery session that already
            // upgraded keeps polling, and a still-probing one keeps probing, so a
            // team created later in the same session stays discoverable.
            const archiveTag = archiveReplaced ? undefined : publishedArchive?.tag;
            const archivedResponse = await fetchState(archiveUrl, {
                cache: 'no-store',
                signal: controller.signal,
                ...conditionalHeaders(archiveTag),
            });
            if (cancelled)
                return;
            if (archivedResponse.status !== 304 || archiveTag === undefined) {
                const archivedTeams = await readActivityTeams(archivedResponse, scope);
                if (cancelled)
                    return;
                publishSnapshots({ archivedTeams }, scope);
                if (cancelled)
                    return;
                publishedArchive = { teams: archivedTeams, tag: archivedResponse.headers?.get('etag') ?? undefined };
            }
            else if (!stillPublished('archivedTeams', publishedArchive)) {
                return;
            }
            archiveRefreshPending = false;
            const settled = missingTargets;
            missingTargets = new Set();
            settleTargets(settled);
        }
        catch (error) {
            if (error?.name === 'AbortError')
                return;
            if (!cancelled) {
                if (usesDefaultSchedule) {
                    consecutiveErrors += 1;
                    reschedule();
                }
                runtime.onStatus?.('error');
            }
            // Host restarting; keep the last snapshot and retry on the next tick.
        }
        finally {
            inFlight = false;
        }
    };
    const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
            void tick(true);
        }
    };
    if (usesDefaultSchedule && typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
    }
    const stopRefresh = subscribeActivityRefresh(() => { void tick(true); });
    const firstTick = tick(true);
    if (timer === undefined)
        timer = schedule(() => { void tick(); }, intervalMs());
    return {
        firstTick,
        stop: () => {
            if (cancelled)
                return;
            cancelled = true;
            stopRefresh();
            if (usesDefaultSchedule && typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', onVisibility);
            }
            controller?.abort();
            cancel(timer);
        },
    };
}
