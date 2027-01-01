/**
 * Pure team-control policy for the member inspector.
 *
 * These are the team-scoped pause/resume/halt routes. The inspector keeps
 * them clearly labelled as team actions and derives availability from the
 * same host snapshot rules as RuntimeControls. Per-member message, stop and
 * retry live separately in agent-controls.ts / AgentControls.tsx.
 * @module dsh-agent-teams/client/member-controls
 */
import { ACTIVITY_HALT_URL, ACTIVITY_PAUSE_URL, ACTIVITY_RESUME_URL, } from "./activity-monitor.js";
import { teamIsActive } from "./activity-model.js";
import { effectiveControlStatus } from "./team-running.js";
import { redactSensitiveText } from "./member-observability.js";
function option(reasonKey) {
    return { available: reasonKey === null, reasonKey };
}
/**
 * Mirror the host snapshot's runtime-control capability flags. A control is
 * still rendered when unavailable (disabled with an explanatory title) so the
 * inspector never suggests an action the host cannot perform right now.
 */
export function teamControlAvailability(team, options = {}) {
    const status = effectiveControlStatus(team);
    const blocked = options.readOnly === true
        ? 'member.control.reason.readOnly'
        : options.historic === true
            ? 'member.control.reason.historic'
            : team.phase !== 'running'
                ? 'member.control.reason.staged'
                : null;
    let pauseReason = blocked;
    if (pauseReason === null) {
        if (team.halted === true)
            pauseReason = 'member.control.reason.stopped';
        else if (status === 'pausing')
            pauseReason = 'member.control.reason.pausing';
        else if (status === 'paused')
            pauseReason = 'member.control.reason.paused';
        else if (status === 'resuming')
            pauseReason = 'member.control.reason.resuming';
        else if (status !== 'running' && status !== 'partial')
            pauseReason = 'member.control.reason.runningPause';
    }
    let resumeReason = blocked;
    if (resumeReason === null) {
        if (status === 'resuming')
            resumeReason = 'member.control.reason.resuming';
        else if (status === 'pausing')
            resumeReason = 'member.control.reason.pausing';
        else if (!(team.halted === true || status === 'paused' || status === 'partial')) {
            resumeReason = 'member.control.reason.runningResume';
        }
    }
    let haltReason = blocked;
    if (haltReason === null) {
        if (team.halted === true)
            haltReason = 'member.control.reason.stopped';
        else if (status === 'paused' || status === 'pausing')
            haltReason = 'member.control.reason.paused';
        else if (!teamIsActive(team))
            haltReason = 'member.control.reason.noActiveWork';
    }
    return { status, pause: option(pauseReason), resume: option(resumeReason), halt: option(haltReason) };
}
/** Build the exact existing host request; never synthesizes an API route. */
export function buildTeamControlRequest(action, team, options = {}) {
    const availability = teamControlAvailability(team, options);
    if (!availability[action].available)
        throw new Error(`Team control is not available: ${action}`);
    const base = { sessionId: team.captainSessionId, teamId: team.teamId };
    const expectedRevision = team.runtimeControl?.revision ?? 0;
    if (action === 'pause') {
        return { url: ACTIVITY_PAUSE_URL, body: { ...base, expectedRevision } };
    }
    if (action === 'halt')
        return { url: ACTIVITY_HALT_URL, body: base };
    const requestId = options.requestId?.trim() ?? '';
    if (requestId === '')
        throw new Error('Resume requires a non-empty requestId');
    return { url: ACTIVITY_RESUME_URL, body: { ...base, expectedRevision, requestId } };
}
/** One idempotency key for retries of the same resume epoch. */
export function newTeamControlRequestId() {
    const cryptoApi = globalThis.crypto;
    if (typeof cryptoApi?.randomUUID === 'function')
        return cryptoApi.randomUUID();
    const random = Math.random().toString(36).slice(2, 12);
    return `at-${Date.now().toString(36)}-${random}`;
}
/** POST a supported team control and return the server JSON body. */
export async function postTeamControl(action, team, options = {}) {
    const request = buildTeamControlRequest(action, team, options);
    const doFetch = options.fetchImpl ?? fetch;
    let response;
    try {
        response = await doFetch(request.url, {
            method: 'POST',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request.body),
        });
    }
    catch (error) {
        throw new Error(redactSensitiveText(error instanceof Error ? error.message : String(error), 220));
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        const raw = typeof body['error'] === 'string' && body['error'].trim() !== ''
            ? body['error']
            : `HTTP ${response.status}`;
        throw new Error(redactSensitiveText(raw, 240));
    }
    return body;
}
/** Same impact counts as the console's stop-team confirmation. */
export function countUnfinishedTasks(team) {
    return team.tasks.filter((task) => (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled')).length;
}
export function countWorkingMembers(team) {
    return team.members.filter((member) => member.status !== 'removed' && member.activity === 'working').length;
}
