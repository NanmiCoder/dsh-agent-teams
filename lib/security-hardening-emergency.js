/** Durable emergency stop control for AgentTeams members.
 *
 * A stop is persisted under <stateRoot>/security-emergency/<teamId>.json so it survives a
 * restart and is visible to every process sharing the state root. While stopped:
 * - new member tool calls are denied at tools/pre-execute (AGENT_TEAMS_EMERGENCY_STOP);
 * - in-flight calls and pending approval prompts are cancelled through the per-team
 *   AbortSignal fused into each call's exec.signal;
 * - the runtime revokes every active secret lease for the team.
 * Clearing the stop is an explicit, separately audited operator action.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
export const EMERGENCY_STATE_VERSION = 1;
const EMERGENCY_DIR = 'security-emergency';
const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 3_000;
export function emergencyStatePath(stateRoot, teamId) {
    if (typeof teamId !== 'string' || !TEAM_ID.test(teamId))
        throw new Error('agent-teams: invalid teamId for emergency state');
    return join(stateRoot, EMERGENCY_DIR, `${teamId}.json`);
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function withEmergencyLock(stateRoot, action) {
    const directory = join(stateRoot, EMERGENCY_DIR);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const lockPath = join(directory, '.emergency.lock');
    const started = Date.now();
    let fd;
    for (;;) {
        try {
            fd = openSync(lockPath, 'wx', 0o600);
            break;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
                    rmSync(lockPath, { force: true });
                    continue;
                }
            }
            catch {
                continue;
            }
            if (Date.now() - started > LOCK_TIMEOUT_MS)
                throw new Error('agent-teams: emergency control lock is unavailable; refusing concurrent state change');
            sleepSync(15);
        }
    }
    try {
        try {
            writeFileSync(fd, `${process.pid}\n`);
        }
        catch { /* descriptor ownership is the lock */ }
        return action();
    }
    finally {
        try {
            closeSync(fd);
        }
        catch { /* already closed */ }
        try {
            rmSync(lockPath, { force: true });
        }
        catch { /* best effort */ }
    }
}
/** Read the persisted stop state. A missing file means not stopped; unreadable/invalid state fails closed as stopped. */
export function readEmergencyStatus(stateRoot, teamId) {
    const file = emergencyStatePath(stateRoot, teamId);
    if (!existsSync(file))
        return { stopped: false, corrupt: false, reason: '' };
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1 || parsed.teamId !== teamId || typeof parsed.stopped !== 'boolean' || typeof parsed.reason !== 'string' || typeof parsed.actor !== 'string' || typeof parsed.updatedAt !== 'string' || typeof parsed.generation !== 'number') {
            return { stopped: true, corrupt: true, reason: 'emergency state file is malformed; failing closed until an operator clears it' };
        }
        return { stopped: parsed.stopped, corrupt: false, reason: parsed.reason, state: parsed };
    }
    catch {
        return { stopped: true, corrupt: true, reason: 'emergency state file cannot be read; failing closed until an operator clears it' };
    }
}
function writeEmergencyState(stateRoot, state) {
    const file = emergencyStatePath(stateRoot, state.teamId);
    mkdirSync(join(stateRoot, EMERGENCY_DIR), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
        renameSync(temporary, file);
    }
    catch (error) {
        try {
            rmSync(temporary, { force: true });
        }
        catch { /* best effort */ }
        throw error;
    }
}
/**
 * In-process registry of per-team AbortControllers paired with durable stop state.
 * One instance is owned by each installed TeamSecurityRuntime.
 */
export class EmergencyController {
    controllers = new Map();
    key(stateRoot, teamId) { return `${stateRoot}\u0000${teamId}`; }
    /** The AbortSignal for a team; aborted on emergency stop and replaced after an explicit clear. */
    signalFor(stateRoot, teamId) {
        if (typeof teamId !== 'string' || !TEAM_ID.test(teamId))
            throw new Error('agent-teams: invalid teamId for emergency control');
        const key = this.key(stateRoot, teamId);
        let entry = this.controllers.get(key);
        if (entry === undefined) {
            entry = new AbortController();
            this.controllers.set(key, entry);
        }
        return entry.signal;
    }
    status(stateRoot, teamId) { return readEmergencyStatus(stateRoot, teamId); }
    /** Persist the stop and abort all in-flight signals. Idempotent; an already-stopped team stays stopped. */
    engage(stateRoot, teamId, options) {
        const reason = String(options.reason ?? '').trim().slice(0, 240);
        if (reason === '')
            throw new Error('agent-teams: emergency stop requires a non-empty reason');
        const actor = String(options.actor ?? 'operator').trim().slice(0, 120) || 'operator';
        const key = this.key(stateRoot, teamId);
        const entry = this.controllers.get(key);
        const abortedInFlight = entry !== undefined && !entry.signal.aborted ? 1 : 0;
        const state = withEmergencyLock(stateRoot, () => {
            const previous = readEmergencyStatus(stateRoot, teamId);
            const next = {
                version: EMERGENCY_STATE_VERSION, teamId, stopped: true, reason, actor,
                updatedAt: new Date(options.now ?? Date.now()).toISOString(),
                generation: (previous.state?.generation ?? 0) + 1,
            };
            writeEmergencyState(stateRoot, next);
            return next;
        });
        const controller = entry ?? new AbortController();
        if (entry === undefined)
            this.controllers.set(key, controller);
        if (!controller.signal.aborted)
            controller.abort(new Error(`AgentTeams emergency stop for team ${teamId}: ${reason}`));
        return { state, abortedInFlight };
    }
    /** Explicitly lift a stop. Only an operator action through this method clears the durable flag. */
    clear(stateRoot, teamId, options = {}) {
        const actor = String(options.actor ?? 'operator').trim().slice(0, 120) || 'operator';
        const reason = String(options.reason ?? 'emergency stop cleared').trim().slice(0, 240);
        const state = withEmergencyLock(stateRoot, () => {
            const previous = readEmergencyStatus(stateRoot, teamId);
            const next = {
                version: EMERGENCY_STATE_VERSION, teamId, stopped: false, reason, actor,
                updatedAt: new Date(options.now ?? Date.now()).toISOString(),
                generation: (previous.state?.generation ?? 0) + 1,
            };
            writeEmergencyState(stateRoot, next);
            return next;
        });
        const key = this.key(stateRoot, teamId);
        const existing = this.controllers.get(key);
        if (existing === undefined || existing.signal.aborted)
            this.controllers.set(key, new AbortController());
        return state;
    }
}
export const EMERGENCY_CONTROL_LIMITATIONS = [
    'Emergency stop is a cooperative in-process AbortSignal plus a durable deny flag checked at tools/pre-execute. It cannot kill or suspend an OS process that ignores AbortSignal; only host process supervision can do that.',
    'Durable state is an ordinary file under the team state root; an attacker who can write that directory can clear it. It is not remote-attested.',
    'Pending approval prompts are withdrawn only when the host approval service observes the aborted call signal; hosts that ignore the signal keep showing the stale card, though the call is still cancelled at the tool boundary.',
    'Clearing a stop is permitted to any caller with filesystem/runtime access and is audited; AgentTeams does not implement an out-of-band operator authentication factor.',
];
