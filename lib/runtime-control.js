/**
 * Durable runtime control plane for AgentTeams:
 * - Soft pause (drains member activations while preserving tasks, attemptIds,
 *   durable mailboxes, and full conversation JSONL histories)
 * - Mid-pause model & reasoning effort switching for members and captain
 * - Idempotent explicit resume with partial-failure continuation receipts
 * - Direct human steering / selective member wake
 * - Manual context compaction via Harness's CompactionEngine
 * @module dsh-agent-teams/runtime-control
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { randomBytes, randomUUID } from 'node:crypto';
import { agentTeamsSource, drainMemberChildren, flushAgentSession, isMaintenanceActivation, observedSessionFormatVersion, } from "./harness-compat.js";
import { applyCaptainModelSwitch, applyMemberModelSwitch, currentCaptainModelRoute, effectiveMemberRoute, resolveModelSwitchTarget, } from "./members.js";
import { canonicalTeamWorkspace } from "./workspace-identity.js";
import { appendMailbox, CAPTAIN_KEY, createMessage, effectiveRuntimeControl, markMailboxDelivered, PROCESS_RUNTIME_OWNER_ID, readTeam, releaseMailboxDelivery, resumeTeamState, unsatisfiedDependencies, withTeamLock, writeTeam, } from "./state.js";
import { mailboxPrompt } from "./mailbox.js";
import { isMemberSupervisionPaused } from "./human-supervision.js";
import { appendTeamEvent, captainSessionOf } from "./events.js";
import { reconcileRecoveryCheckpoint } from "./recovery-checkpoints.js";
import { controlRequestFingerprint, lookupControlReceipt, normalizeControlRequestId, recordControlReceipt, RuntimeControlError, updateControlReceiptResponse, } from "./control-receipts.js";
import { TERMINAL_TASK_STATUSES, } from "./types.js";
export { RuntimeControlError } from "./control-error.js";
function teamLockKey(stateRoot, teamId) {
    return `team:${stateRoot}:${teamId}`;
}
async function waitForIdleBounded(agent, timeoutMs = 5_000) {
    if (typeof agent.whenIdle !== 'function' || agent.status === 'idle')
        return;
    let timer;
    try {
        await Promise.race([
            agent.whenIdle(),
            new Promise((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/** Find unfinished open tasks (`claimed` / `in_progress`) owned by active members. */
function openMemberTasks(team) {
    const result = [];
    for (const member of team.members) {
        if (member.status === 'removed')
            continue;
        const open = team.tasks.find(task => task.assignee === member.name
            && (task.status === 'claimed' || task.status === 'in_progress'));
        if (open !== undefined)
            result.push({ member, task: open });
    }
    return result;
}
/** Compute member names eligible to wake on Resume (open attempt OR ready pending work). */
export function computeResumeEligibleMembers(team) {
    const names = new Set();
    for (const { member } of openMemberTasks(team))
        names.add(member.name);
    const readyPending = team.tasks.filter(task => (task.status === 'pending'
        && task.reassigning !== true
        && unsatisfiedDependencies(team.tasks, task.dependencies).length === 0));
    for (const task of readyPending) {
        if (task.assignee !== undefined && task.assignee !== CAPTAIN_KEY) {
            const assigned = team.members.find(member => member.name === task.assignee && member.status !== 'removed');
            if (assigned !== undefined)
                names.add(assigned.name);
        }
        else if (task.assignee === undefined) {
            for (const member of team.members) {
                if (member.status !== 'removed')
                    names.add(member.name);
            }
        }
    }
    return [...names].filter(name => !isMemberSupervisionPaused(team, name));
}
function assertExpectedRevision(team, expectedRevision) {
    if (expectedRevision === undefined)
        return;
    const current = effectiveRuntimeControl(team).revision;
    if (current !== expectedRevision) {
        throw new RuntimeControlError(409, `Runtime control state changed (expected revision ${expectedRevision}, current is ${current}). Refresh and retry.`, current);
    }
}
function hasLiveWorkingMembers(ctx, team) {
    for (const member of team.members) {
        if (member.status === 'removed' || member.id === '')
            continue;
        const live = ctx.agents.get(member.id);
        if (live !== undefined && live.status === 'running' && !isMaintenanceActivation(ctx.subagents, member.id)) {
            return true;
        }
    }
    return false;
}
/**
 * Soft-pause a running team without cancelling unfinished tasks or losing
 * member conversation histories.
 *
 * Uses `{ kind: 'user' }` cancellation on the captain (never `'disposed'`, so
 * Harness's optional `session-auto-resume` bundle will not wake a paused team
 * on restart) and drains active member activations (skipping `maintenance`
 * entries) so capacity slots are freed and cold `selectModel()` succeeds cleanly.
 */
export async function pauseTeamWork(input) {
    const { ctx, stateRoot, teamId, expectedRevision, signal } = input;
    const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        if (fresh.phase === 'staged')
            throw new RuntimeControlError(409, 'staged teams cannot be paused; review or discard the plan instead');
        if (fresh.halted === true)
            throw new RuntimeControlError(409, 'team is already halted; resume it first');
        assertExpectedRevision(fresh, expectedRevision);
        const current = effectiveRuntimeControl(fresh);
        if (current.status === 'paused' && !hasLiveWorkingMembers(ctx, fresh)) {
            // Persist restarted-owner adoption if needed so revision/ownerId stay durable.
            if (fresh.runtimeControl?.status !== 'paused' || fresh.runtimeControl.ownerId !== PROCESS_RUNTIME_OWNER_ID) {
                const now = Date.now();
                fresh.runtimeControl = {
                    status: 'paused',
                    revision: current.revision + 1,
                    epoch: current.epoch + (current.ownerRestarted ? 1 : 0),
                    ownerId: PROCESS_RUNTIME_OWNER_ID,
                    updatedAt: now,
                    pausedAt: current.pausedAt ?? now,
                };
                await writeTeam(stateRoot, fresh);
            }
            const rc = fresh.runtimeControl;
            return {
                alreadyPaused: true,
                teamName: fresh.name,
                captainSessionId: fresh.captainSessionId,
                status: rc.status,
                revision: rc.revision,
                epoch: rc.epoch,
                pausedAt: rc.pausedAt ?? rc.updatedAt,
                members: [],
            };
        }
        const now = Date.now();
        const nextRevision = current.revision + 1;
        const nextEpoch = current.epoch + 1;
        fresh.runtimeControl = {
            status: 'pausing',
            revision: nextRevision,
            epoch: nextEpoch,
            ownerId: PROCESS_RUNTIME_OWNER_ID,
            updatedAt: now,
            pausedAt: now,
        };
        await writeTeam(stateRoot, fresh);
        return {
            alreadyPaused: false,
            teamName: fresh.name,
            captainSessionId: fresh.captainSessionId,
            status: 'pausing',
            revision: nextRevision,
            epoch: nextEpoch,
            pausedAt: now,
            members: fresh.members
                .filter(member => member.id !== '' && member.status !== 'removed')
                .map(member => ({ ...member })),
        };
    });
    if (prepared.alreadyPaused) {
        return {
            ok: true,
            teamId,
            teamName: prepared.teamName,
            status: prepared.status,
            revision: prepared.revision,
            epoch: prepared.epoch,
            pausedAt: prepared.pausedAt,
            alreadyPaused: true,
        };
    }
    const liveCaptain = input.captain ?? ctx.agents.get(prepared.captainSessionId);
    // Abort the captain turn immediately with `{ kind: 'user' }` (never `'disposed'`).
    liveCaptain?.cancel({ kind: 'user' }, { keepInbox: true });
    const anchor = liveCaptain?.id === prepared.captainSessionId
        ? liveCaptain
        : ctx.agents.get(prepared.captainSessionId);
    const memberErrors = {};
    if (prepared.members.length > 0) {
        // Drain each spawned member individually so one teardown failure is isolated
        // and surfaced accurately in `memberErrors` rather than hiding other drains.
        for (const member of prepared.members) {
            if (signal?.aborted === true)
                break;
            const liveMember = ctx.agents.get(member.id);
            if (liveMember !== undefined && !isMaintenanceActivation(ctx.subagents, member.id)) {
                try {
                    liveMember.cancel({ kind: 'user' }, { keepInbox: true });
                }
                catch {
                    // Best-effort abort before draining activation below.
                }
            }
            if (anchor === undefined)
                continue;
            try {
                await drainMemberChildren(ctx.subagents, anchor, [member.id]);
            }
            catch (error) {
                memberErrors[member.name] = error instanceof Error ? error.message : String(error);
                ctx.logger.warn(`agent-teams: pause drain failed for member "${member.name}" (${member.id}): ${String(error)}`);
            }
        }
    }
    // Close out any trailing `subagent-settled` notification emitted while draining
    // children, then wait briefly for captain quiescence.
    if (liveCaptain !== undefined) {
        liveCaptain.cancel({ kind: 'user' }, { keepInbox: true });
        await waitForIdleBounded(liveCaptain);
    }
    const hasErrors = Object.keys(memberErrors).length > 0;
    const finalized = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        for (const member of fresh.members) {
            if (member.status === 'removed')
                continue;
            member.status = 'idle';
        }
        const current = effectiveRuntimeControl(fresh);
        const now = Date.now();
        const status = hasErrors ? 'partial' : 'paused';
        const revision = current.revision + 1;
        fresh.runtimeControl = {
            status,
            revision,
            epoch: prepared.epoch,
            ownerId: PROCESS_RUNTIME_OWNER_ID,
            updatedAt: now,
            pausedAt: prepared.pausedAt,
            ...hasErrors ? {
                error: `Some members did not confirm pause (${Object.keys(memberErrors).join(', ')})`,
                memberErrors,
            } : {},
        };
        await writeTeam(stateRoot, fresh);
        return { status, revision, epoch: prepared.epoch, pausedAt: prepared.pausedAt };
    });
    return {
        ok: !hasErrors,
        teamId,
        teamName: prepared.teamName,
        status: finalized.status,
        revision: finalized.revision,
        epoch: finalized.epoch,
        pausedAt: finalized.pausedAt,
        alreadyPaused: false,
        ...hasErrors ? { memberErrors } : {},
    };
}
/**
 * Switch captain and/or member models and reasoning efforts while a team is
 * durably paused (and zero non-maintenance members are actively running).
 */
export async function switchTeamModels(input) {
    const { ctx, selections, stateRoot, teamId, expectedRevision, captainModel, members = [], signal } = input;
    if (captainModel === undefined && members.length === 0) {
        throw new RuntimeControlError(400, 'at least one captain or member model update is required');
    }
    // Pre-validate every requested route against the host LLM registry before
    // acquiring the team lock or mutating any session.
    let resolvedCaptain;
    if (captainModel !== undefined) {
        try {
            resolvedCaptain = await resolveModelSwitchTarget(ctx, captainModel, signal);
        }
        catch (error) {
            throw new RuntimeControlError(400, error instanceof Error ? error.message : String(error));
        }
    }
    const resolvedMembers = [];
    for (const item of members) {
        const memberName = item.memberName.trim();
        if (memberName === '')
            throw new RuntimeControlError(400, 'memberName must not be empty');
        try {
            const target = await resolveModelSwitchTarget(ctx, item, signal);
            resolvedMembers.push({ memberName, target });
        }
        catch (error) {
            throw new RuntimeControlError(400, `member "${memberName}": ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // Resolve/attach captain outside the team lock if needed for captain model
    // switch or for DSH 0.2.3+ `subagents.selectModel()` on spawned members.
    const initialTeam = await readTeam(stateRoot, teamId);
    if (initialTeam === undefined)
        throw new RuntimeControlError(404, `team "${teamId}" not found`);
    const needsCaptainForSpawnedMembers = resolvedMembers.some(item => (initialTeam.members.some(member => member.name === item.memberName && member.status !== 'removed' && member.id !== '')));
    let leadCaptain = input.captain ?? ctx.agents.get(initialTeam.captainSessionId);
    if (leadCaptain === undefined && (resolvedCaptain !== undefined || needsCaptainForSpawnedMembers) && input.attachCaptain !== undefined) {
        leadCaptain = await input.attachCaptain(initialTeam);
    }
    if (resolvedCaptain !== undefined && leadCaptain === undefined) {
        throw new RuntimeControlError(409, 'captain session is not attached; open the captain conversation or resume to switch the captain model');
    }
    return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        if (fresh.phase === 'staged') {
            throw new RuntimeControlError(409, 'staged teams should edit models via the staged plan route');
        }
        if (fresh.halted === true) {
            throw new RuntimeControlError(409, 'halted teams cannot switch models until resumed or unhalted');
        }
        assertExpectedRevision(fresh, expectedRevision);
        const current = effectiveRuntimeControl(fresh);
        if (current.status !== 'paused' && current.status !== 'partial') {
            throw new RuntimeControlError(409, `team must be paused before switching models (current status: ${current.status})`, current.revision);
        }
        if (hasLiveWorkingMembers(ctx, fresh)) {
            throw new RuntimeControlError(409, 'one or more members are still running; wait for pause to settle before switching models', current.revision);
        }
        if (resolvedCaptain !== undefined && leadCaptain !== undefined && leadCaptain.status === 'running') {
            throw new RuntimeControlError(409, 'captain session is still running; wait for pause to settle before switching its model', current.revision);
        }
        // Verify all named members exist and are not removed before mutating any.
        for (const item of resolvedMembers) {
            const member = fresh.members.find(candidate => candidate.name === item.memberName && candidate.status !== 'removed');
            if (member === undefined) {
                throw new RuntimeControlError(404, `active member "${item.memberName}" not found in team "${fresh.name}"`, current.revision);
            }
        }
        const updatedMembers = [];
        let updatedCaptain;
        const mapSwitchError = (error) => {
            if (error instanceof RuntimeControlError)
                throw error;
            const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
            const name = error instanceof Error ? error.name : '';
            if (name === 'SubagentError' || code === 'CONTINUATION_UNAVAILABLE' || code === 'UNAUTHORIZED' || code === 'NOT_FOUND' || code === 'SESSION_NOT_FOUND') {
                throw new RuntimeControlError(409, error instanceof Error ? error.message : String(error), current.revision);
            }
            throw new RuntimeControlError(409, error instanceof Error ? error.message : String(error), current.revision);
        };
        if (resolvedCaptain !== undefined && leadCaptain !== undefined) {
            try {
                updatedCaptain = await applyCaptainModelSwitch(ctx, leadCaptain, resolvedCaptain);
            }
            catch (error) {
                mapSwitchError(error);
            }
        }
        for (const item of resolvedMembers) {
            const member = fresh.members.find(candidate => candidate.name === item.memberName && candidate.status !== 'removed');
            try {
                const applied = await applyMemberModelSwitch(ctx, selections, leadCaptain, member, item.target, signal);
                updatedMembers.push({ memberName: member.name, ...applied });
            }
            catch (error) {
                mapSwitchError(error);
            }
        }
        const now = Date.now();
        const nextRevision = current.revision + 1;
        fresh.runtimeControl = {
            status: current.status === 'partial' ? 'partial' : 'paused',
            revision: nextRevision,
            epoch: current.epoch + (current.ownerRestarted ? 1 : 0),
            ownerId: PROCESS_RUNTIME_OWNER_ID,
            updatedAt: now,
            ...current.pausedAt === undefined ? {} : { pausedAt: current.pausedAt },
            ...current.error === undefined ? {} : { error: current.error },
            ...current.memberErrors === undefined ? {} : { memberErrors: current.memberErrors },
            ...current.status === 'partial' && current.activeMemberNames !== undefined && current.activeMemberNames.length > 0
                ? { activeMemberNames: [...current.activeMemberNames] }
                : {},
            ...current.resume === undefined ? {} : { resume: current.resume },
        };
        await writeTeam(stateRoot, fresh);
        return {
            ok: true,
            teamId: fresh.id,
            revision: nextRevision,
            ...updatedCaptain === undefined ? {} : { captain: updatedCaptain },
            members: updatedMembers,
        };
    });
}
function newFenceToken() { return randomBytes(24).toString('base64url'); }
function memberResumePrompt(team, member, task) {
    const route = effectiveMemberRoute(member);
    const routeNote = route.provider !== '' && route.model !== ''
        ? ` Your active model route is ${route.provider}/${route.model}${route.reasoningEffort ? ` (reasoning: ${route.reasoningEffort})` : ''}.`
        : '';
    const fence = team.runtimeControl?.resume?.taskFencingTokens?.[task.id];
    const fenceText = fence !== undefined && fence.attemptId === task.attemptId ? ` and fencing_token=${fence.token}` : '';
    const taskInstruction = task.description !== undefined && task.description.trim() !== ''
        ? `\nLatest task instruction for ${task.id} (the authoritative work order for this attempt):\n${task.description.trim()}\n`
        : '';
    const memberInstruction = member.executionPrompt !== undefined && member.executionPrompt.trim() !== ''
        ? `\nLatest member instruction for ${member.name} (follow it for this and future work):\n${member.executionPrompt.trim()}\n`
        : '';
    return `[AgentTeams resumed] The user explicitly resumed team "${team.name}".${routeNote}
Continue your open task ${task.id} — ${task.subject} (attempt ${task.attempt ?? 1}, attempt_id ${task.attemptId ?? ''}) from your saved conversation history.${taskInstruction}${memberInstruction}
Do not repeat steps already completed in your conversation history. Work at a safe boundary: an earlier in-flight tool effect may have been applied even though its result was not recorded; inspect before repeating it.
When finished, update ${task.id} with attempt_id=${task.attemptId ?? ''}${fenceText} via agent_teams_update_task and report to captain via agent_teams_send_message${fenceText}.
Superseded turns from before this resume cannot update or report against it; do not reuse an old fencing token.`;
}
/**
 * Explicitly resume a paused, partial, restarted, or halted team.
 *
 * Idempotent by `requestId`, CAS-checked by `expectedRevision`, and safe across
 * partial failures: members recorded in `resume.startedMemberNames` are carried
 * forward on retry so they are never double-woken or double-billed.
 */
export async function resumeTeamWork(input) {
    const requestId = input.requestId?.trim() || randomUUID();
    const dedupeKey = `${input.stateRoot}\u0000${input.teamId}\u0000${requestId}`;
    const existing = input.inFlightResumes.get(dedupeKey);
    if (existing !== undefined)
        return existing;
    const promise = resumeTeamWorkOnce({ ...input, requestId }).finally(() => {
        if (input.inFlightResumes.get(dedupeKey) === promise) {
            input.inFlightResumes.delete(dedupeKey);
        }
    });
    input.inFlightResumes.set(dedupeKey, promise);
    return promise;
}
async function resumeTeamWorkOnce(input) {
    const { ctx, scheduler, dispatchMember, stateRoot, teamId, expectedRevision, requestId, reason, signal } = input;
    const runSignal = signal ?? new AbortController().signal;
    const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        if (fresh.phase === 'staged')
            throw new RuntimeControlError(409, 'staged teams must be approved rather than resumed');
        // Explicit resume is a recovery boundary: validate sidecar integrity and
        // reconcile legacy/stale metadata from team.json before waking anything.
        const recovery = await reconcileRecoveryCheckpoint(stateRoot, fresh);
        if (recovery.status === 'quarantined' || recovery.status === 'stale') {
            ctx.logger.warn(`agent-teams: recovery checkpoint for "${teamId}" ${recovery.status}: ${recovery.reason ?? 'rebuilt'}`);
        }
        const current = effectiveRuntimeControl(fresh);
        // Idempotent replay of an already-completed resume request.
        if (fresh.halted !== true && current.status === 'running' && current.resume?.requestId === requestId) {
            return {
                kind: 'already_running',
                revision: current.revision,
                epoch: current.epoch,
                eligibleCount: current.resume.eligibleMemberNames.length,
                resumedMembers: [...current.resume.startedMemberNames],
            };
        }
        assertExpectedRevision(fresh, expectedRevision);
        // Handle legacy halted team cleanly.
        if (fresh.halted === true) {
            const effectiveReason = reason?.trim() || 'Resumed from Team UI';
            const resumed = resumeTeamState(fresh, effectiveReason);
            if (resumed.status === 'rejected') {
                throw new RuntimeControlError(400, resumed.error ?? 'resume rejected', current.revision);
            }
            const now = Date.now();
            const eligible = computeResumeEligibleMembers(fresh);
            const nextRevision = current.revision + 1;
            const nextEpoch = current.epoch + 1;
            fresh.halted = false;
            fresh.haltedAt = undefined;
            fresh.runtimeControl = {
                status: 'running',
                revision: nextRevision,
                epoch: nextEpoch,
                ownerId: PROCESS_RUNTIME_OWNER_ID,
                updatedAt: now,
                resume: {
                    requestId,
                    epoch: nextEpoch,
                    createdAt: now,
                    eligibleMemberNames: eligible,
                    startedMemberNames: [],
                },
            };
            await writeTeam(stateRoot, fresh);
            return {
                kind: 'unhalted',
                team: structuredClone(fresh),
                revision: nextRevision,
                epoch: nextEpoch,
                eligibleMemberNames: eligible,
                reason: effectiveReason,
            };
        }
        if (current.status === 'running') {
            return {
                kind: 'already_running',
                revision: current.revision,
                epoch: current.epoch,
                eligibleCount: computeResumeEligibleMembers(fresh).length,
                resumedMembers: [],
            };
        }
        if (current.status === 'pausing' || current.status === 'resuming') {
            throw new RuntimeControlError(409, `team is currently ${current.status}; wait a moment and retry`, current.revision);
        }
        const now = Date.now();
        const eligibleMemberNames = computeResumeEligibleMembers(fresh);
        // A durable `resuming` record owned by another process is an interrupted
        // resume. Its started receipts are not live members any more: re-arm each
        // open attempt once with fresh fencing capabilities, never completed work.
        const interruptedResume = fresh.runtimeControl?.status === 'resuming'
            && fresh.runtimeControl.ownerId !== PROCESS_RUNTIME_OWNER_ID
            && fresh.runtimeControl.resume !== undefined;
        const retryingPartial = (current.status === 'partial' && current.resume !== undefined) || interruptedResume;
        const liveSelectiveRunning = !interruptedResume && current.status === 'partial' && current.activeMemberNames !== undefined
            ? current.activeMemberNames.filter(name => {
                if (!eligibleMemberNames.includes(name))
                    return false;
                const member = fresh.members.find(candidate => candidate.name === name && candidate.status !== 'removed');
                return member !== undefined && member.id !== '' && ctx.agents.get(member.id)?.status === 'running';
            })
            : [];
        const carried = interruptedResume
            ? []
            : retryingPartial
                ? [...new Set([...current.resume.startedMemberNames.filter(name => eligibleMemberNames.includes(name)), ...liveSelectiveRunning])]
                : liveSelectiveRunning;
        const nextEpoch = retryingPartial ? current.resume.epoch : current.epoch + 1;
        const nextRevision = current.revision + 1;
        const priorTokens = retryingPartial && !interruptedResume ? current.resume.taskFencingTokens ?? {} : {};
        const taskFencingTokens = { ...priorTokens };
        for (const { task } of openMemberTasks(fresh)) {
            if (task.attemptId === undefined || carried.includes(task.assignee ?? ''))
                continue;
            if (taskFencingTokens[task.id]?.attemptId !== task.attemptId) {
                taskFencingTokens[task.id] = { attemptId: task.attemptId, token: newFenceToken() };
            }
        }
        if (input.beforeResumeCommit !== undefined) {
            await input.beforeResumeCommit({ team: fresh, epoch: nextEpoch, revision: nextRevision });
        }
        fresh.runtimeControl = {
            status: 'resuming',
            revision: nextRevision,
            epoch: nextEpoch,
            ownerId: PROCESS_RUNTIME_OWNER_ID,
            updatedAt: now,
            resume: {
                requestId,
                epoch: nextEpoch,
                createdAt: now,
                eligibleMemberNames,
                startedMemberNames: [...carried],
                ...Object.keys(taskFencingTokens).length === 0 ? {} : { taskFencingTokens },
            },
        };
        await writeTeam(stateRoot, fresh);
        // The instruction revisions became part of the durable team snapshot above.
        // A failure in this observer must not roll back or re-run that commit; the
        // next explicit resume reconciles a still-pending finalization receipt.
        if (input.afterResumeCommit !== undefined) {
            try {
                await input.afterResumeCommit({ team: fresh, epoch: nextEpoch, revision: nextRevision });
            }
            catch (error) {
                ctx.logger.warn(`agent-teams: after-resume commit observer failed: ${String(error)}`);
            }
        }
        return {
            kind: 'resuming',
            team: structuredClone(fresh),
            revision: nextRevision,
            epoch: nextEpoch,
            eligibleMemberNames,
            carried: new Set(carried),
            openTasks: openMemberTasks(fresh),
        };
    });
    if (prepared.kind === 'already_running') {
        // The team commit may have landed while the sidecar finalization did not.
        // Reconciling here is idempotent and never wakes a member: only receipts
        // whose applied epoch is already committed can be finalized.
        if (input.afterAlreadyRunning !== undefined) {
            try {
                await input.afterAlreadyRunning({ epoch: prepared.epoch, revision: prepared.revision });
            }
            catch (error) {
                ctx.logger.warn(`agent-teams: already-running resume reconciliation failed: ${String(error)}`);
            }
        }
        return {
            ok: true,
            teamId,
            status: 'already_running',
            revision: prepared.revision,
            epoch: prepared.epoch,
            eligibleCount: prepared.eligibleCount,
            resumedMembers: prepared.resumedMembers,
        };
    }
    const teamSnapshot = prepared.team;
    let leadCaptain = input.captain ?? ctx.agents.get(teamSnapshot.captainSessionId);
    if (leadCaptain === undefined && input.attachCaptain !== undefined) {
        leadCaptain = await input.attachCaptain(teamSnapshot);
    }
    if (prepared.kind === 'unhalted') {
        if (leadCaptain !== undefined) {
            appendTeamEvent(ctx, captainSessionOf(ctx, teamSnapshot.captainSessionId, leadCaptain.session), 'agent-teams/team-resumed', {
                teamId: teamSnapshot.id,
                reason: prepared.reason,
            });
            const workspace = canonicalTeamWorkspace(leadCaptain.session.header.cwd ?? process.cwd());
            await scheduler.kickTeam(workspace, teamSnapshot.id, leadCaptain);
        }
        return {
            ok: true,
            teamId,
            status: 'running',
            revision: prepared.revision,
            epoch: prepared.epoch,
            eligibleCount: prepared.eligibleMemberNames.length,
            resumedMembers: [],
        };
    }
    if (leadCaptain === undefined) {
        const errorMessage = `captain session ${teamSnapshot.captainSessionId} could not be attached to resume team "${teamSnapshot.name}"`;
        const failed = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh === undefined)
                return { revision: prepared.revision };
            const current = effectiveRuntimeControl(fresh);
            const revision = current.revision + 1;
            fresh.runtimeControl = {
                status: 'partial',
                revision,
                epoch: prepared.epoch,
                ownerId: PROCESS_RUNTIME_OWNER_ID,
                updatedAt: Date.now(),
                ...current.pausedAt === undefined ? {} : { pausedAt: current.pausedAt },
                ...current.resume === undefined ? {} : { resume: current.resume },
                error: errorMessage,
                memberErrors: { captain: errorMessage },
            };
            await writeTeam(stateRoot, fresh);
            return { revision };
        });
        return {
            ok: false,
            teamId,
            status: 'partial',
            revision: failed.revision,
            epoch: prepared.epoch,
            eligibleCount: prepared.eligibleMemberNames.length,
            resumedMembers: [...prepared.carried],
            memberErrors: { captain: errorMessage },
        };
    }
    const workspace = canonicalTeamWorkspace(leadCaptain.session.header.cwd ?? process.cwd());
    const memberErrors = {};
    const resumedMembers = new Set(prepared.carried);
    // Step 1: Revive every member that owns an open `claimed`/`in_progress` attempt
    // on its exact preserved `attemptId` (triggering DSH `coldResume` with full
    // preserved conversation history + any newly switched model).
    for (const { member, task } of prepared.openTasks) {
        if (resumedMembers.has(member.name))
            continue;
        if (runSignal.aborted) {
            memberErrors[member.name] = 'resume was cancelled';
            continue;
        }
        if (member.id !== '')
            scheduler.clearParkedAttempt(member.id);
        const prompt = memberResumePrompt(teamSnapshot, member, task);
        try {
            const accepted = await dispatchMember(leadCaptain, teamId, member.name, prompt, runSignal, 'queue', task.attemptId);
            if (!accepted) {
                memberErrors[member.name] = `member "${member.name}" did not accept the resume prompt`;
                continue;
            }
            // Record the revived attempt as owned before Step 2 kicks the scheduler,
            // preventing kickTeam from misclassifying a cold/fast-settling member's
            // open task as an unobserved crash and rotating its preserved attemptId.
            if (member.id !== '' && task.attemptId !== undefined) {
                scheduler.parkAttempt?.(member.id, task.attemptId);
            }
            resumedMembers.add(member.name);
            // Persist the receipt immediately so a subsequent failure/reload will not double-wake this member.
            await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
                const fresh = await readTeam(stateRoot, teamId);
                if (fresh?.runtimeControl?.resume === undefined)
                    return;
                if (!fresh.runtimeControl.resume.startedMemberNames.includes(member.name)) {
                    fresh.runtimeControl.resume.startedMemberNames.push(member.name);
                }
                const m = fresh.members.find(candidate => candidate.name === member.name);
                if (m !== undefined && m.status !== 'removed') {
                    m.status = 'working';
                    delete m.lastError;
                }
                fresh.runtimeControl.updatedAt = Date.now();
                await writeTeam(stateRoot, fresh);
            });
        }
        catch (error) {
            memberErrors[member.name] = error instanceof Error ? error.message : String(error);
            ctx.logger.warn(`agent-teams: failed to resume member "${member.name}": ${String(error)}`);
        }
    }
    const hasErrors = Object.keys(memberErrors).length > 0;
    const finalized = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        const current = effectiveRuntimeControl(fresh);
        const revision = current.revision + 1;
        const status = hasErrors ? 'partial' : 'running';
        fresh.runtimeControl = {
            status,
            revision,
            epoch: prepared.epoch,
            ownerId: PROCESS_RUNTIME_OWNER_ID,
            updatedAt: Date.now(),
            resume: {
                requestId,
                epoch: prepared.epoch,
                createdAt: current.resume?.createdAt ?? Date.now(),
                eligibleMemberNames: prepared.eligibleMemberNames,
                startedMemberNames: [...resumedMembers],
                ...fresh.runtimeControl?.resume?.taskFencingTokens === undefined ? {} : { taskFencingTokens: fresh.runtimeControl.resume.taskFencingTokens },
            },
            ...hasErrors ? {
                error: `Resume partially failed for: ${Object.keys(memberErrors).join(', ')}`,
                memberErrors,
            } : {},
        };
        await writeTeam(stateRoot, fresh);
        return { status, revision };
    });
    // Step 2: Only when all open-attempt members resumed cleanly (`status === 'running'`),
    // kick the scheduler so dependency-ready `pending` tasks and queued mailbox items
    // start immediately. In `partial` state the scheduler stays suspended until retry.
    if (!hasErrors) {
        try {
            await scheduler.kickTeam(workspace, teamId, leadCaptain);
        }
        catch (error) {
            ctx.logger.warn(`agent-teams: post-resume kick failed for "${teamId}": ${String(error)}`);
        }
    }
    // Step 3: Notify the captain so it resumes coordinating reports without waiting blind.
    try {
        const captainRoute = currentCaptainModelRoute(leadCaptain);
        const routeText = captainRoute === undefined ? '' : ` (captain model: ${captainRoute.provider}/${captainRoute.model})`;
        const notice = `[AgentTeams resumed] Team "${teamSnapshot.name}" was explicitly resumed by the user${routeText}. `
            + `${resumedMembers.size} open-attempt member(s) revived and ready pending tasks scheduled. `
            + 'Wait for member reports and coordinate remaining work.';
        leadCaptain.steer(createUserMessage({
            content: [{ type: 'text', text: notice }],
            source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(leadCaptain)),
        }));
    }
    catch (error) {
        ctx.logger.warn(`agent-teams: resume notice to captain failed for "${teamId}": ${String(error)}`);
    }
    appendTeamEvent(ctx, captainSessionOf(ctx, teamSnapshot.captainSessionId, leadCaptain.session), 'agent-teams/team-resumed', {
        teamId: teamSnapshot.id,
        reason: reason?.trim() || 'Resumed from Team UI',
    });
    return {
        ok: !hasErrors,
        teamId,
        status: finalized.status,
        revision: finalized.revision,
        epoch: prepared.epoch,
        eligibleCount: prepared.eligibleMemberNames.length,
        resumedMembers: [...resumedMembers],
        ...hasErrors ? { memberErrors } : {},
    };
}
/**
 * Send direct human guidance from the UI to a specific member or the captain.
 * If sent to a member while paused, transitions runtime control to `partial`
 * (selective wake) so that member is admitted without bulk-resuming everyone.
 */
export async function sendDirectTeamMessage(input) {
    const { ctx, dispatchMember, stateRoot, teamId, signal } = input;
    const to = input.to.trim();
    const content = input.content.trim();
    if (to === '' || content === '') {
        throw new RuntimeControlError(400, 'recipient ("to") and non-empty "content" are required');
    }
    const requestId = normalizeControlRequestId(input.requestId);
    const receiptAction = 'message';
    const fingerprint = controlRequestFingerprint(receiptAction, { to, content });
    const runSignal = signal ?? new AbortController().signal;
    const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`);
        const replay = lookupControlReceipt(fresh, requestId, receiptAction, fingerprint);
        if (replay.kind === 'replay') {
            return { replay: true, response: replay.response };
        }
        if (fresh.phase === 'staged')
            throw new RuntimeControlError(409, 'cannot message members while team is still staged');
        if (fresh.halted === true)
            throw new RuntimeControlError(409, 'team is halted; resume it before messaging');
        let recipientKey = CAPTAIN_KEY;
        let openTask;
        if (to !== CAPTAIN_KEY) {
            const member = fresh.members.find(candidate => candidate.name === to && candidate.status !== 'removed');
            if (member === undefined)
                throw new RuntimeControlError(404, `active member "${to}" not found`);
            recipientKey = member.name;
            openTask = fresh.tasks.find(task => task.assignee === member.name
                && (task.status === 'claimed' || task.status === 'in_progress'));
        }
        let selectiveWake = false;
        const current = effectiveRuntimeControl(fresh);
        if (recipientKey !== CAPTAIN_KEY && !isMemberSupervisionPaused(fresh, recipientKey) && (current.status === 'paused' || current.status === 'partial')) {
            // Selective wake: admit ONLY this member (plus any previously selectively
            // woken members in the same partial state) without unsuspending the team
            // scheduler or waking untouched paused teammates.
            const existingActive = current.status === 'partial' && !current.ownerRestarted
                ? current.activeMemberNames ?? []
                : [];
            const nextActive = existingActive.includes(recipientKey)
                ? existingActive
                : [...existingActive, recipientKey];
            const now = Date.now();
            fresh.runtimeControl = {
                status: 'partial',
                revision: current.revision + 1,
                epoch: current.epoch + (current.status === 'paused' || current.ownerRestarted ? 1 : 0),
                ownerId: PROCESS_RUNTIME_OWNER_ID,
                updatedAt: now,
                ...current.pausedAt === undefined ? {} : { pausedAt: current.pausedAt },
                ...current.error === undefined ? {} : { error: current.error },
                ...current.memberErrors === undefined ? {} : { memberErrors: current.memberErrors },
                ...current.resume === undefined ? {} : { resume: current.resume },
                activeMemberNames: nextActive,
            };
            selectiveWake = true;
        }
        const message = {
            ...createMessage('user', recipientKey, content),
            ...openTask === undefined ? {} : { taskId: openTask.id, ...(openTask.attemptId ? { attemptId: openTask.attemptId } : {}) },
            ...requestId === undefined ? {} : { requestId },
            deliveryClaimedAt: Date.now(),
        };
        await appendMailbox(stateRoot, fresh.id, recipientKey, message);
        const provisional = {
            ok: true,
            messageId: message.id,
            delivered: false,
            selectiveWake,
            ...requestId === undefined ? {} : { requestId },
            deliveryState: 'queued',
        };
        // Persist the receipt together with any selective-wake transition. The
        // message file is already durable, so a replay or restart returns this
        // message instead of appending or dispatching it twice.
        if (requestId !== undefined)
            recordControlReceipt(fresh, receiptAction, requestId, fingerprint, provisional);
        if (requestId !== undefined || selectiveWake)
            await writeTeam(stateRoot, fresh);
        return {
            replay: false,
            team: structuredClone(fresh),
            recipientKey,
            message,
            openAttemptId: openTask?.attemptId,
            selectiveWake,
            provisional,
        };
    });
    if (prepared.replay)
        return { ...prepared.response, replayed: true };
    let leadCaptain = input.captain ?? ctx.agents.get(prepared.team.captainSessionId);
    if (leadCaptain === undefined && input.attachCaptain !== undefined) {
        leadCaptain = await input.attachCaptain(prepared.team);
    }
    let delivered = false;
    const supervisionPaused = prepared.recipientKey !== CAPTAIN_KEY && isMemberSupervisionPaused(prepared.team, prepared.recipientKey);
    if (leadCaptain !== undefined && !supervisionPaused) {
        if (prepared.recipientKey === CAPTAIN_KEY) {
            try {
                leadCaptain.steer(createUserMessage({
                    content: [{ type: 'text', text: `[AgentTeams direct message from user]\n\n${content}` }],
                    source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(leadCaptain)),
                }));
                delivered = true;
            }
            catch {
                delivered = false;
            }
        }
        else {
            const prompt = mailboxPrompt(teamId, prepared.recipientKey, [prepared.message]);
            delivered = await dispatchMember(leadCaptain, teamId, prepared.recipientKey, prompt, runSignal, 'steer', prepared.openAttemptId);
        }
    }
    const result = {
        ok: true,
        messageId: prepared.message.id,
        delivered,
        selectiveWake: prepared.selectiveWake,
        ...requestId === undefined ? {} : { requestId },
        deliveryState: delivered ? 'delivered' : 'queued',
    };
    await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        if (delivered)
            await markMailboxDelivered(stateRoot, teamId, prepared.recipientKey, [prepared.message.id]);
        else
            await releaseMailboxDelivery(stateRoot, teamId, prepared.recipientKey, [prepared.message.id]);
        if (requestId !== undefined) {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh !== undefined && updateControlReceiptResponse(fresh, requestId, result))
                await writeTeam(stateRoot, fresh);
        }
    });
    return result;
}
function resolveCompactionService(ctx, target, liveCaptain) {
    const targetCtx = target.ctx;
    const captainCtx = liveCaptain?.ctx;
    const rootGet = typeof ctx.get === 'function'
        ? (key) => {
            try {
                return ctx.get(key);
            }
            catch {
                return undefined;
            }
        }
        : () => undefined;
    return (targetCtx?.get?.('compaction')
        ?? captainCtx?.get?.('compaction')
        ?? rootGet('compaction'));
}
async function runCompactNowMapped(compaction, agent, signal) {
    try {
        return await compaction.compactNow(agent, signal);
    }
    catch (error) {
        if (error instanceof RuntimeControlError)
            throw error;
        if (error instanceof Error && error.name === 'ManualCompactionError') {
            const code = 'code' in error ? String(error.code) : '';
            const status = code === 'busy' || code === 'changed' || code === 'cancelled' ? 409 : 400;
            throw new RuntimeControlError(status, error.message);
        }
        throw error;
    }
}
/**
 * Manually trigger Harness's `ctx.compaction.compactNow()` on an idle member
 * or captain session.
 *
 * Continuable subagents in DSH are automatically disposed on `idle`, so a
 * paused or idle member is normally cold (`ctx.agents.get(member.id) === undefined`).
 * For cold members, temporarily restores the session in maintenance mode via
 * `ctx.agents.resume()`, runs `compactNow()`, flushes durable session events,
 * and disposes the temporary handle cleanly.
 */
export async function compactTeamSession(input) {
    const { ctx, selections, stateRoot, teamId, memberName, signal } = input;
    const runSignal = signal ?? new AbortController().signal;
    const team = await readTeam(stateRoot, teamId);
    if (team === undefined)
        throw new RuntimeControlError(404, `team "${teamId}" not found`);
    const targetName = memberName.trim();
    let sessionId = '';
    let targetMember;
    if (targetName === CAPTAIN_KEY) {
        sessionId = team.captainSessionId;
    }
    else {
        targetMember = team.members.find(candidate => candidate.name === targetName && candidate.status !== 'removed');
        if (targetMember === undefined)
            throw new RuntimeControlError(404, `member "${targetName}" not found`);
        if (targetMember.id === '')
            throw new RuntimeControlError(409, `member "${targetName}" has not spawned yet`);
        sessionId = targetMember.id;
    }
    let live = ctx.agents.get(sessionId);
    if (targetName === CAPTAIN_KEY && live === undefined && input.attachCaptain !== undefined) {
        live = await input.attachCaptain(team);
    }
    if (live !== undefined) {
        if (live.status === 'running') {
            throw new RuntimeControlError(409, `"${targetName}" is currently working; pause the team first before compacting`);
        }
        const liveCaptain = targetName === CAPTAIN_KEY ? live : ctx.agents.get(team.captainSessionId);
        const compaction = resolveCompactionService(ctx, live, liveCaptain);
        if (typeof compaction?.compactNow !== 'function') {
            throw new RuntimeControlError(409, 'compaction service is not mounted on this Harness host');
        }
        const result = await runCompactNowMapped(compaction, live, runSignal);
        await flushAgentSession(ctx, live.session);
        return { ok: true, compacted: result !== null && result !== undefined, sessionId, memberName: targetName };
    }
    if (targetName === CAPTAIN_KEY || targetMember === undefined) {
        throw new RuntimeControlError(409, `"${targetName}" session is currently cold/unloaded; open or resume it before compacting`);
    }
    // Cold continuable member path: attach captain (for Web preset `compaction` lookup),
    // restore the member in maintenance mode, compact, flush, and dispose immediately.
    const resumable = ctx.agents;
    if (typeof resumable.resume !== 'function') {
        throw new RuntimeControlError(409, `"${targetName}" session is currently cold/unloaded and this host does not expose agents.resume()`);
    }
    let liveCaptain = ctx.agents.get(team.captainSessionId);
    if (liveCaptain === undefined && input.attachCaptain !== undefined) {
        liveCaptain = await input.attachCaptain(team);
    }
    const route = effectiveMemberRoute(targetMember);
    const runUnderMaintenance = selections?.withMaintenance
        ? (op) => selections.withMaintenance(sessionId, op)
        : (op) => op();
    return runUnderMaintenance(async () => {
        let handle;
        try {
            handle = await resumable.resume({
                resumeSessionId: sessionId,
                ...route.provider !== '' && route.model !== ''
                    ? { agentOptions: { provider: route.provider, model: route.model } }
                    : {},
                signal: runSignal,
            });
        }
        catch (error) {
            throw new RuntimeControlError(409, `could not restore cold session for "${targetName}" to compact: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
            const tempAgent = handle.agent;
            if (tempAgent.status === 'running') {
                throw new RuntimeControlError(409, `"${targetName}" is currently working; pause the team first before compacting`);
            }
            const compaction = resolveCompactionService(ctx, tempAgent, liveCaptain);
            if (typeof compaction?.compactNow !== 'function') {
                throw new RuntimeControlError(409, 'compaction service is not mounted on this Harness host');
            }
            const result = await runCompactNowMapped(compaction, tempAgent, runSignal);
            await flushAgentSession(ctx, tempAgent.session);
            return { ok: true, compacted: result !== null && result !== undefined, sessionId, memberName: targetName };
        }
        finally {
            await handle.dispose().catch(() => undefined);
        }
    });
}
/** Count non-terminal tasks left in the team. */
export function unfinishedTaskCount(team) {
    return team.tasks.filter(task => !TERMINAL_TASK_STATUSES.includes(task.status)).length;
}
