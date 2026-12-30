import { drainMemberChildren } from "./harness-compat.js";
import { isCurrentMail } from "./mailbox.js";
import { deliverToMember } from "./members.js";
import { reviewAssigneeError } from "./quality-gates.js";
import { CAPTAIN_KEY, cancelUnfinishedTask, discardMailboxMessages, effectiveRuntimeControl, invalidateTaskAttempt, readMailbox, readTeam, readUnreadMailbox, unsatisfiedDependencies, withTeamLock, writeTeam, } from "./state.js";
import { RuntimeControlError, controlRequestFingerprint, lookupControlReceipt, normalizeControlRequestId, recordControlReceipt, removeControlReceipt, updateControlReceiptResponse, } from "./control-receipts.js";
function lockKey(stateRoot, teamId) {
    return `team:${stateRoot}:${teamId}`;
}
function runtimeSummary(team) {
    const control = effectiveRuntimeControl(team);
    return { status: control.status, revision: control.revision, epoch: control.epoch };
}
function reason(code, message) {
    return { code, message };
}
/** Team-level gate shared by every retry eligibility decision. */
function teamRetryGate(team, control = effectiveRuntimeControl(team)) {
    if (team.phase === 'staged')
        return reason('team_staged', 'team is still staged; approve it before retrying work');
    if (team.halted === true)
        return reason('team_halted', 'team is halted; resume it before retrying work');
    if (control.status !== 'running' || control.ownerRestarted === true) {
        return reason('team_not_running', `team runtime is "${control.status}"; resume it before retrying work`);
    }
    return undefined;
}
function memberStoppingReason(member) {
    return member.stopping === true
        ? reason('member_stopping', `member "${member.name}" is stopping or being handed off; wait for that operation to finish`)
        : undefined;
}
function taskAssigneeMember(team, task) {
    if (task.assignee === undefined || task.assignee === CAPTAIN_KEY)
        return undefined;
    return team.members.find(member => member.name === task.assignee && member.status !== 'removed');
}
/** Reasons a concrete task cannot be retried right now (empty means eligible). */
export function taskRetryDisabledReasons(team, task, control = effectiveRuntimeControl(team)) {
    const reasons = [];
    const gate = teamRetryGate(team, control);
    if (gate !== undefined)
        reasons.push(gate);
    if (task.status === 'completed')
        reasons.push(reason('task_completed', `task "${task.id}" is completed and cannot be retried`));
    else if (task.status === 'claimed' || task.status === 'in_progress')
        reasons.push(reason('task_running', `task "${task.id}" is still running; stop it or wait for it to finish before retrying`));
    else if (task.status === 'pending')
        reasons.push(reason('task_pending', `task "${task.id}" is already pending and waiting to run`));
    if (task.reassigning === true)
        reasons.push(reason('task_reassigning', `task "${task.id}" is being reassigned`));
    if (task.assignee === undefined) {
        reasons.push(reason('assignee_missing', `task "${task.id}" has no member assignee to retry`));
    }
    else if (task.assignee === CAPTAIN_KEY) {
        reasons.push(reason('captain_assignee', `task "${task.id}" is assigned to the captain and cannot be retried as member work`));
    }
    else {
        const member = taskAssigneeMember(team, task);
        if (member === undefined)
            reasons.push(reason('assignee_unavailable', `assignee "${task.assignee}" for task "${task.id}" is not an active member`));
        else {
            const stopping = memberStoppingReason(member);
            if (stopping !== undefined)
                reasons.push(stopping);
        }
    }
    if (task.status === 'failed' || task.status === 'cancelled') {
        const unsatisfied = unsatisfiedDependencies(team.tasks, task.dependencies);
        if (unsatisfied.length > 0)
            reasons.push(reason('dependencies_unsatisfied', `task "${task.id}" still waits on unfinished dependencies: ${unsatisfied.join(', ')}`));
        if (typeof task.assignee === 'string' && task.kind === 'review') {
            const independence = reviewAssigneeError(team.tasks, task.reviewedTaskId, task.assignee);
            if (independence !== undefined)
                reasons.push(reason('quality_contract_violation', `task "${task.id}" cannot run under the review contract: ${independence}`));
        }
    }
    return reasons;
}
function stopDisabledReasons(team, member, liveStatus) {
    if (member.status === 'removed')
        return [reason('member_removed', `member "${member.name}" has been removed`)];
    const reasons = [];
    if (team.phase === 'staged')
        reasons.push(reason('team_staged', 'team is still staged; discard or edit the draft instead'));
    if (team.halted === true)
        reasons.push(reason('team_halted', 'team is already halted'));
    const hasWork = team.tasks.some(task => task.assignee === member.name && !['completed', 'failed', 'cancelled'].includes(task.status));
    if (!hasWork && liveStatus !== 'running' && member.stopping !== true) {
        reasons.push(reason('no_unfinished_work', `member "${member.name}" has no unfinished work to stop`));
    }
    return reasons;
}
/** Compute member-level retry capability from the same per-task rules. */
export function memberRetryDisabledReasons(team, member, control = effectiveRuntimeControl(team)) {
    const reasons = [];
    const gate = teamRetryGate(team, control);
    if (gate !== undefined)
        reasons.push(gate);
    if (member.status === 'removed')
        reasons.push(reason('member_removed', `member "${member.name}" has been removed`));
    const stopping = memberStoppingReason(member);
    if (stopping !== undefined)
        reasons.push(stopping);
    const eligibleTaskIds = team.tasks
        .filter(task => task.assignee === member.name && taskRetryDisabledReasons(team, task, control).length === 0)
        .map(task => task.id);
    if (eligibleTaskIds.length === 0)
        reasons.push(reason('no_retryable_tasks', `member "${member.name}" has no eligible failed or cancelled task`));
    return reasons;
}
function messageDeliveryState(team, message) {
    if (message.discardedAt !== undefined)
        return 'discarded';
    if (message.readAt !== undefined)
        return 'read';
    const scoped = message.attemptId !== undefined || message.sourceAttemptId !== undefined;
    if (scoped && !isCurrentMail(team, message))
        return 'invalidated';
    if (message.deliveredAt !== undefined)
        return 'delivered';
    if (message.deliveryClaimedAt !== undefined)
        return 'sending';
    return 'queued';
}
/**
 * Build the stable per-agent control snapshot. Pure read: eligibility is
 * derived from the same helpers stop/retry enforce, never from UI guesses.
 */
export async function buildAgentControlSnapshot(input) {
    const team = await readTeam(input.stateRoot, input.teamId);
    if (team === undefined)
        throw new RuntimeControlError(404, `team "${input.teamId}" not found`, undefined, 'team_not_found');
    const control = effectiveRuntimeControl(team);
    const liveStatus = (member) => {
        if (member.id === '')
            return 'absent';
        const live = input.ctx?.agents.get(member.id);
        if (live === undefined)
            return 'absent';
        return live.status === 'running' ? 'running' : 'idle';
    };
    const members = team.members.map(member => {
        const live = liveStatus(member);
        const stopReasons = stopDisabledReasons(team, member, live);
        const retryReasons = memberRetryDisabledReasons(team, member, control);
        const eligibleTaskIds = team.tasks
            .filter(task => task.assignee === member.name && taskRetryDisabledReasons(team, task, control).length === 0)
            .map(task => task.id);
        const current = team.tasks.find(task => task.assignee === member.name && (task.status === 'claimed' || task.status === 'in_progress'));
        return {
            memberName: member.name,
            memberId: member.id,
            ...member.role === undefined ? {} : { role: member.role },
            status: member.status,
            stopping: member.stopping === true,
            liveStatus: live,
            ...current === undefined ? {} : { currentTaskId: current.id },
            stop: { eligible: stopReasons.length === 0, disabledReasons: stopReasons },
            retry: { eligible: retryReasons.length === 0, disabledReasons: retryReasons, eligibleTaskIds },
        };
    });
    const tasks = team.tasks.map(task => {
        const reasons = taskRetryDisabledReasons(team, task, control);
        return {
            taskId: task.id,
            subject: task.subject,
            status: task.status,
            ...task.assignee === undefined ? {} : { assignee: task.assignee },
            attempt: task.attempt ?? 0,
            ...task.attemptId === undefined ? {} : { attemptId: task.attemptId },
            ...task.kind === undefined ? {} : { kind: task.kind },
            dependencies: [...task.dependencies],
            unsatisfiedDependencies: unsatisfiedDependencies(team.tasks, task.dependencies),
            eligible: reasons.length === 0,
            disabledReasons: reasons,
        };
    });
    const recipients = [CAPTAIN_KEY];
    for (const member of team.members) {
        if (member.status !== 'removed' && !recipients.includes(member.name))
            recipients.push(member.name);
    }
    const all = [];
    for (const recipient of recipients) {
        try {
            const messages = await readMailbox(input.stateRoot, team.id, recipient);
            all.push(...messages);
        }
        catch {
            // A malformed mailbox must not hide every other control surface.
        }
    }
    all.sort((left, right) => left.ts - right.ts || left.id.localeCompare(right.id));
    const limit = Math.max(1, Math.min(500, input.messageLimit ?? 100));
    const selected = all.slice(-limit);
    const messages = selected.map(message => ({
        id: message.id,
        from: message.from,
        to: message.to,
        content: message.content,
        ts: message.ts,
        ...message.requestId === undefined ? {} : { requestId: message.requestId },
        ...message.taskId === undefined ? {} : { taskId: message.taskId },
        ...message.attemptId === undefined ? {} : { attemptId: message.attemptId },
        deliveryState: messageDeliveryState(team, message),
        ...message.deliveredAt === undefined ? {} : { deliveredAt: message.deliveredAt },
        ...message.readAt === undefined ? {} : { readAt: message.readAt },
        ...message.discardedAt === undefined ? {} : { discardedAt: message.discardedAt },
        ...message.deliveryClaimedAt === undefined ? {} : { deliveryClaimedAt: message.deliveryClaimedAt },
    }));
    return {
        ok: true,
        teamId: team.id,
        teamName: team.name,
        phase: team.phase === 'staged' ? 'staged' : 'running',
        runtime: {
            status: control.status,
            revision: control.revision,
            epoch: control.epoch,
            halted: team.halted === true,
            ownerRestarted: control.ownerRestarted === true,
            ...control.pausedAt === undefined ? {} : { pausedAt: control.pausedAt },
            activeMemberNames: control.status === 'partial' ? [...control.activeMemberNames ?? []] : [],
        },
        members,
        tasks,
        messages,
        totalMessages: all.length,
        truncatedMessages: all.length > messages.length,
    };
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
/**
 * Stop one chosen member's unfinished work: cancel its pending/claimed/in_progress
 * tasks, revoke their attempt ids, discard unread guidance, fence new dispatch via
 * stopping, interrupt a live turn, then leave the member idle and retryable.
 */
export async function stopTeamMember(input) {
    const memberName = input.memberName.trim();
    if (memberName === '' || memberName === CAPTAIN_KEY) {
        throw new RuntimeControlError(400, 'memberName must name a team member (not the captain)', undefined, 'invalid_member');
    }
    const requestId = normalizeControlRequestId(input.requestId);
    const reasonText = input.reason?.trim() || undefined;
    const action = 'stop_member';
    const fingerprint = controlRequestFingerprint(action, { memberName, reason: reasonText ?? '' });
    const { ctx, stateRoot, teamId } = input;
    let memberId = '';
    let captainSessionId = '';
    const prepared = await withTeamLock(lockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found');
        const replay = lookupControlReceipt(fresh, requestId, action, fingerprint);
        if (replay.kind === 'replay')
            return { replay: true, response: replay.response };
        if (fresh.phase === 'staged')
            throw new RuntimeControlError(409, 'team is still staged; discard or edit the draft instead', fresh.runtimeControl?.revision, 'team_staged');
        if (fresh.halted === true)
            throw new RuntimeControlError(409, 'team is already halted', fresh.runtimeControl?.revision, 'team_halted');
        const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed');
        if (member === undefined)
            throw new RuntimeControlError(404, `active member "${memberName}" not found`, undefined, 'member_not_found');
        const control = effectiveRuntimeControl(fresh);
        if (control.revision !== fresh.runtimeControl?.revision && fresh.runtimeControl?.ownerId !== undefined) {
            // Stale process ownership is a read-time pause; stopping is still safe.
        }
        const open = fresh.tasks.filter(task => task.assignee === member.name
            && (task.status === 'pending' || task.status === 'claimed' || task.status === 'in_progress'));
        const cancelledTasks = [];
        const now = Date.now();
        for (const task of open) {
            const previousStatus = task.status;
            cancelledTasks.push({
                taskId: task.id,
                subject: task.subject,
                previousStatus,
                previousAttempt: task.attempt ?? 0,
                ...task.attemptId === undefined ? {} : { previousAttemptId: task.attemptId },
            });
            cancelUnfinishedTask(task, reasonText ?? `Stopped for member "${member.name}" from the user control.`);
            delete task.retryAfter;
        }
        const unread = await readUnreadMailbox(stateRoot, fresh.id, member.name);
        const discardedMessageIds = unread.map(message => message.id);
        if (discardedMessageIds.length > 0)
            await discardMailboxMessages(stateRoot, fresh.id, member.name, discardedMessageIds);
        member.stopping = true;
        member.status = 'idle';
        // Revoke selective admission for this member while preserving other
        // selectively active teammates and the paused control state.
        const stored = fresh.runtimeControl;
        if (stored !== undefined && stored.status === 'partial') {
            const active = stored.activeMemberNames ?? [];
            const nextActive = active.filter(name => name !== member.name);
            const started = stored.resume?.startedMemberNames ?? [];
            const nextStarted = started.filter(name => name !== member.name);
            if (nextActive.length !== active.length || nextStarted.length !== started.length) {
                fresh.runtimeControl = {
                    ...stored,
                    revision: stored.revision + 1,
                    updatedAt: now,
                    ...(nextActive.length === 0 ? {} : { activeMemberNames: nextActive }),
                    ...(stored.resume === undefined ? {} : { resume: { ...stored.resume, startedMemberNames: nextStarted } }),
                    ...(nextActive.length === 0 && stored.activeMemberNames !== undefined ? { activeMemberNames: [] } : {}),
                };
            }
        }
        memberId = member.id;
        captainSessionId = fresh.captainSessionId;
        const result = {
            ok: true,
            teamId: fresh.id,
            memberName: member.name,
            ...requestId === undefined ? {} : { requestId },
            replayed: false,
            cancelledTasks,
            cancelledCount: cancelledTasks.length,
            discardedMessageIds,
            interrupted: false,
            notified: false,
            runtime: runtimeSummary(fresh),
        };
        recordControlReceipt(fresh, action, requestId, fingerprint, result);
        await writeTeam(stateRoot, fresh);
        return { replay: false, result, team: structuredClone(fresh), memberId: member.id, captainSessionId: fresh.captainSessionId };
    });
    if (prepared.replay)
        return { ...prepared.response, replayed: true };
    let interrupted = false;
    let notified = false;
    try {
        let anchor = input.captain ?? ctx.agents.get(captainSessionId);
        if (anchor === undefined && input.attachCaptain !== undefined)
            anchor = await input.attachCaptain(prepared.team);
        const live = memberId === '' ? undefined : ctx.agents.get(memberId);
        if (live !== undefined) {
            const wasRunning = live.status === 'running';
            if (anchor !== undefined) {
                if (wasRunning)
                    live.cancel({ kind: 'user' }, { keepInbox: true });
                await drainMemberChildren(ctx.subagents, anchor, [memberId]);
                const notice = `[AgentTeams control] The user stopped your unfinished work in team "${teamId}". Cancelled tasks: ${prepared.result.cancelledTasks.length === 0 ? 'none' : prepared.result.cancelledTasks.map(task => task.taskId).join(', ')}. Do not continue cancelled tasks; wait for a new assignment.`;
                notified = await deliverToMember(ctx, anchor, memberId, notice, input.signal ?? new AbortController().signal, 'queue');
            }
            else {
                if (wasRunning)
                    live.cancel({ kind: 'user' }, { keepInbox: true });
                await waitForIdleBounded(live);
            }
            interrupted = wasRunning;
        }
    }
    catch (error) {
        await withTeamLock(lockKey(stateRoot, teamId), async () => {
            try {
                const fresh = await readTeam(stateRoot, teamId);
                if (fresh !== undefined) {
                    removeControlReceipt(fresh, requestId);
                    await writeTeam(stateRoot, fresh);
                }
            }
            catch {
                // Best effort: the provisional receipt is replayed only if cleanup itself fails.
            }
        });
        throw new RuntimeControlError(409, `unfinished work was revoked, but the member turn could not be interrupted: ${error instanceof Error ? error.message : String(error)}`, undefined, 'interrupt_failed', { teamId, memberName, cancelledTasks: prepared.result.cancelledTasks });
    }
    const finalResult = await withTeamLock(lockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found');
        const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed');
        if (member !== undefined) {
            delete member.stopping;
            member.status = 'idle';
        }
        const result = {
            ...prepared.result,
            interrupted,
            notified,
            runtime: runtimeSummary(fresh),
            replayed: false,
        };
        updateControlReceiptResponse(fresh, requestId, result);
        await writeTeam(stateRoot, fresh);
        return result;
    });
    return finalResult;
}
function skippedFromTask(task, reasons) {
    const first = reasons[0];
    const all = reasons.map(item => item.code).join(', ');
    return {
        taskId: task.id,
        subject: task.subject,
        status: task.status,
        code: first?.code ?? 'not_retryable',
        message: reasons.map(item => item.message).join('; '),
        ...all === '' ? {} : {},
    };
}
function resetTaskForRetry(task, memberName) {
    const previousStatus = task.status;
    const previousAttempt = task.attempt ?? 0;
    const previousAttemptId = task.attemptId;
    invalidateTaskAttempt(task, memberName, false);
    // A fresh execution owns all attempt artifacts; nothing from the failed or
    // stopped try may satisfy a verdict, finding, or retry budget check.
    delete task.retryCount;
    delete task.retryReason;
    delete task.retryCode;
    delete task.retryAfter;
    delete task.handoffFromMemberId;
    delete task.handoffProgress;
    delete task.reviewedAttempt;
    return {
        taskId: task.id,
        memberName,
        previousStatus,
        previousAttempt,
        ...previousAttemptId === undefined ? {} : { previousAttemptId },
    };
}
function pendingSnapshot(team, item) {
    const task = team.tasks.find(candidate => candidate.id === item.taskId);
    return {
        taskId: item.taskId,
        subject: task?.subject ?? '',
        previousStatus: item.previousStatus,
        previousAttempt: item.previousAttempt,
        ...item.previousAttemptId === undefined ? {} : { previousAttemptId: item.previousAttemptId },
        status: task?.status ?? 'pending',
        assignee: item.memberName,
        attempt: task?.attempt ?? item.previousAttempt,
        ...task?.attemptId === undefined ? {} : { attemptId: task.attemptId },
        started: false,
    };
}
async function prepareRetry(input) {
    const { stateRoot, teamId, action, requestId, fingerprint } = input;
    return withTeamLock(lockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found');
        const replay = lookupControlReceipt(fresh, requestId, action, fingerprint);
        if (replay.kind === 'replay')
            return { replay: true, response: replay.response };
        const control = effectiveRuntimeControl(fresh);
        const gate = teamRetryGate(fresh, control);
        if (gate !== undefined) {
            const code = gate.code === 'team_staged' ? 'team_staged' : gate.code === 'team_halted' ? 'team_halted' : 'team_not_running';
            throw new RuntimeControlError(409, gate.message, control.revision, code, { teamId, runtimeStatus: control.status, ownerRestarted: control.ownerRestarted === true });
        }
        const eligible = [];
        const skipped = [];
        const memberNames = new Set();
        if (action === 'retry_task') {
            const task = fresh.tasks.find(candidate => candidate.id === input.taskId);
            if (task === undefined)
                throw new RuntimeControlError(404, `task "${input.taskId}" not found`, control.revision, 'task_not_found');
            const reasons = taskRetryDisabledReasons(fresh, task, control);
            if (reasons.length > 0) {
                const first = reasons[0];
                throw new RuntimeControlError(409, reasons.map(item => item.message).join('; '), control.revision, first?.code ?? 'task_not_retryable', {
                    teamId, taskId: task.id, status: task.status, assignee: task.assignee ?? null, disabledReasons: reasons,
                });
            }
            eligible.push(resetTaskForRetry(task, task.assignee));
            memberNames.add(task.assignee);
        }
        else {
            const memberName = input.memberName;
            const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed');
            if (member === undefined)
                throw new RuntimeControlError(404, `active member "${memberName}" not found`, control.revision, 'member_not_found');
            const stopping = memberStoppingReason(member);
            if (stopping !== undefined) {
                throw new RuntimeControlError(409, stopping.message, control.revision, stopping.code, {
                    teamId, memberName, disabledReasons: [stopping],
                });
            }
            const assigned = fresh.tasks.filter(task => task.assignee === member.name);
            for (const task of assigned) {
                const reasons = taskRetryDisabledReasons(fresh, task, control);
                if (reasons.length === 0) {
                    eligible.push(resetTaskForRetry(task, member.name));
                    memberNames.add(member.name);
                }
                else
                    skipped.push(skippedFromTask(task, reasons));
            }
            if (eligible.length === 0) {
                throw new RuntimeControlError(409, `member "${member.name}" has no eligible failed or cancelled task`, control.revision, 'no_retryable_tasks', {
                    teamId, memberName: member.name, skipped,
                });
            }
        }
        const initial = eligible.map(item => pendingSnapshot(fresh, item));
        let response;
        if (action === 'retry_task') {
            const first = initial[0];
            response = { ok: true, teamId: fresh.id, ...requestId === undefined ? {} : { requestId }, replayed: false, task: first };
        }
        else {
            response = {
                ok: true,
                teamId: fresh.id,
                memberName: input.memberName,
                ...requestId === undefined ? {} : { requestId },
                replayed: false,
                retried: initial,
                skipped,
                startedCount: 0,
            };
        }
        recordControlReceipt(fresh, action, requestId, fingerprint, response);
        await writeTeam(stateRoot, fresh);
        return {
            replay: false,
            team: structuredClone(fresh),
            results: eligible,
            skipped,
            initial,
            memberNames: [...memberNames],
            captainSessionId: fresh.captainSessionId,
        };
    });
}
async function finishRetry(input) {
    const { ctx, stateRoot, teamId, scheduler } = input;
    let anchor = input.captain ?? ctx.agents.get(input.captainSessionId);
    if (anchor === undefined && input.attachCaptain !== undefined)
        anchor = await input.attachCaptain(input.team);
    const kickedMembers = [];
    if (scheduler !== undefined && anchor !== undefined) {
        for (const memberName of input.memberNames) {
            input.signal?.throwIfAborted();
            await scheduler.kickMember(input.workspace, teamId, memberName, anchor);
            kickedMembers.push(memberName);
        }
    }
    const fresh = await readTeam(stateRoot, teamId);
    const snapshots = input.results.map(item => {
        const task = fresh?.tasks.find(candidate => candidate.id === item.taskId);
        const started = task !== undefined && (task.status === 'claimed' || task.status === 'in_progress')
            && task.attemptId !== undefined && task.attemptId !== item.previousAttemptId;
        return {
            taskId: item.taskId,
            subject: task?.subject ?? '',
            previousStatus: item.previousStatus,
            previousAttempt: item.previousAttempt,
            ...item.previousAttemptId === undefined ? {} : { previousAttemptId: item.previousAttemptId },
            status: task?.status ?? 'pending',
            assignee: item.memberName,
            attempt: task?.attempt ?? item.previousAttempt,
            ...task?.attemptId === undefined ? {} : { attemptId: task.attemptId },
            started,
        };
    });
    const startedCount = snapshots.filter(item => item.started).length;
    let response;
    if (input.action === 'retry_task') {
        response = { ok: true, teamId, ...input.requestId === undefined ? {} : { requestId: input.requestId }, replayed: false, task: snapshots[0] };
    }
    else {
        response = {
            ok: true, teamId, memberName: input.memberNames[0], ...input.requestId === undefined ? {} : { requestId: input.requestId }, replayed: false,
            retried: snapshots, skipped: input.skipped, startedCount,
        };
    }
    await withTeamLock(lockKey(stateRoot, teamId), async () => {
        const latest = await readTeam(stateRoot, teamId);
        if (latest === undefined)
            return;
        if (updateControlReceiptResponse(latest, input.requestId, response))
            await writeTeam(stateRoot, latest);
    });
    return { snapshots, startedCount, kickedMembers };
}
/** Reset one eligible failed/cancelled task and kick its member for a fresh attempt. */
export async function retryTeamTask(input) {
    const taskId = input.taskId.trim();
    if (taskId === '')
        throw new RuntimeControlError(400, 'taskId is required', undefined, 'invalid_task');
    const requestId = normalizeControlRequestId(input.requestId);
    const reasonText = input.reason?.trim() || undefined;
    const action = 'retry_task';
    const fingerprint = controlRequestFingerprint(action, { taskId, reason: reasonText ?? '' });
    const prepared = await prepareRetry({
        stateRoot: input.stateRoot, teamId: input.teamId, action, requestId, fingerprint, taskId,
    });
    if (prepared.replay)
        return { ...prepared.response, replayed: true };
    const memberName = prepared.results[0]?.memberName;
    const finished = await finishRetry({
        ctx: input.ctx, stateRoot: input.stateRoot, workspace: input.workspace, teamId: input.teamId, action, requestId,
        team: prepared.team, captainSessionId: prepared.captainSessionId, memberNames: [memberName], results: prepared.results,
        skipped: prepared.skipped, captain: input.captain, attachCaptain: input.attachCaptain, signal: input.signal, scheduler: input.scheduler,
    });
    return { ok: true, teamId: input.teamId, ...requestId === undefined ? {} : { requestId }, replayed: false, task: finished.snapshots[0] };
}
/** Reset every currently eligible failed/cancelled task of one member, then kick once. */
export async function retryTeamMember(input) {
    const memberName = input.memberName.trim();
    if (memberName === '' || memberName === CAPTAIN_KEY) {
        throw new RuntimeControlError(400, 'memberName must name a team member (not the captain)', undefined, 'invalid_member');
    }
    const requestId = normalizeControlRequestId(input.requestId);
    const reasonText = input.reason?.trim() || undefined;
    const action = 'retry_member';
    const fingerprint = controlRequestFingerprint(action, { memberName, reason: reasonText ?? '' });
    const prepared = await prepareRetry({
        stateRoot: input.stateRoot, teamId: input.teamId, action, requestId, fingerprint, memberName,
    });
    if (prepared.replay)
        return { ...prepared.response, replayed: true };
    const finished = await finishRetry({
        ctx: input.ctx, stateRoot: input.stateRoot, workspace: input.workspace, teamId: input.teamId, action, requestId,
        team: prepared.team, captainSessionId: prepared.captainSessionId, memberNames: prepared.memberNames.length === 0 ? [memberName] : prepared.memberNames,
        results: prepared.results, skipped: prepared.skipped, captain: input.captain, attachCaptain: input.attachCaptain, signal: input.signal, scheduler: input.scheduler,
    });
    return {
        ok: true, teamId: input.teamId, memberName, ...requestId === undefined ? {} : { requestId }, replayed: false,
        retried: finished.snapshots, skipped: prepared.skipped, startedCount: finished.startedCount,
    };
}
