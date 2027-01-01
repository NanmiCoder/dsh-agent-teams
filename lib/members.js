/**
 * Member subagent lifecycle: spawn a continuable child per member, deliver
 * task turns and step-boundary messages, and observe its activity.
 *
 * Members are durable continuable subagents of the captain, so a member keeps
 * its conversation across turns and across harness restarts: the captain
 * queues its next turn through {@link deliverToMember}, it works through its turn
 * (updating team state through the `agent_teams_*` tools), and becomes idle
 * again. Its final assistant message is not readable programmatically, so the
 * member persists its report into the captain's mailbox and the task records,
 * which the captain reads through `agent_teams_status`.
 * @module dsh-agent-teams/members
 */
import { installModelSelection } from '@deepseek-ai/dsh-agent';
// Declaration merge only: makes ctx.subagents visible.
import { foldSubagentDescriptor } from '@deepseek-ai/dsh-subagent';
import { createUserMessage, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { canonicalTeamWorkspace } from "./workspace-identity.js";
import { agentTeamsSource, availableSubagentProviders, flushAgentSession, isMaintenanceActivation, observedSessionFormatVersion, outputLimitTurn, selectSubagentModel, guardSubagentCreation, startMember, supportsContinuableMembers, usesManagedActivations, guardSubagentDelivery, installContinuableMemberSetup, memberToolFilter, queueMemberPrompt, restrictableToolNames, startMemberWithLenientFilter, steerMemberPrompt, findOwnSessionEvent, hostDelegationBudget, hostDelegationDepth, isHostDepthRefusal, explainDelegationRefusal, } from "./harness-compat.js";
import { markMailboxDelivered, appendMailbox, CAPTAIN_KEY, createMessage, isMemberAdmitted, invalidateTaskAttempt, readRetiredMemberIds, readTeamSync, readTeam, releaseMailboxDelivery, withTeamLock, writeTeam, } from "./state.js";
import { isTransientMemberFailure, retryDelayMs } from "./reliability.js";
import { mailboxPrompt } from "./mailbox.js";
import { nearestLiveLead } from "./lineage.js";
import { appendTeamEvent, captainSessionOf } from "./events.js";
import { TERMINAL_TASK_STATUSES } from "./types.js";
/** Persona snapshot of a profile protocol; the full text lives on team.json. */
export const PERSONA_PROTOCOL_MAX_CHARS = 400;
/**
 * Restore the SessionId brand on a value that round-tripped through the
 * durable team file. The brand is erased by JSON serialization; the value
 * originated from `startContinuable`/`agent.id`, so this cast is the boundary
 * restoration, not a new assertion.
 */
function brandedSessionId(value) {
    return value;
}
/**
 * Compose one member route from request, plugin configuration and the captain
 * session, without performing any I/O. This is the single place where the
 * precedence between the captain's route and a configured member default is
 * decided, so a configured model can never be silently paired with whichever
 * provider the captain happens to sit on (issue #189).
 *
 * Precedence: explicit request > plugin configuration > captain session. Model
 * ids are used verbatim: a `/` inside a model id is part of that id and is
 * never treated as a provider separator.
 *
 * `derivedProvider` is true only for a bare configured `memberModel` with no
 * provider anywhere, which is the one shape whose owner must come from the
 * provider catalogs.
 * @param request - the captain-supplied and plugin-configured route halves.
 * @param captain - the captain's current session route.
 * @returns the composed route, or `undefined` when a half cannot be determined.
 */
export function composeMemberRoute(request, captain) {
    const explicitProvider = request.provider?.trim();
    const explicitModel = request.model?.trim();
    const configuredModel = request.defaultModel?.trim();
    const configuredProvider = request.defaultProvider?.trim();
    if (explicitProvider !== undefined && explicitModel === undefined)
        return undefined;
    if (explicitProvider === '' || explicitModel === '' || configuredModel === '' || configuredProvider === '')
        return undefined;
    const providerValue = explicitProvider ?? configuredProvider ?? captain.provider;
    const providerSource = explicitProvider !== undefined ? 'request' : configuredProvider !== undefined ? 'config' : 'captain';
    const modelValue = explicitModel ?? configuredModel ?? captain.model;
    const modelSource = explicitModel !== undefined ? 'request' : configuredModel !== undefined ? 'config' : 'captain';
    return {
        provider: { value: providerValue, source: providerSource },
        model: { value: modelValue, source: modelSource },
        // A named provider is authoritative, and a named model keeps the route the
        // caller asked for. Only a model-only plugin default is allowed to have its
        // owner discovered from the catalogs.
        derivedProvider: providerSource === 'captain' && modelSource === 'config',
    };
}
/**
 * Validate a resolved roster against every provider catalog before any child
 * session is created. Catalogs are advisory when empty (some adapters accept
 * dynamic model ids), but a non-empty catalog is authoritative enough to
 * catch a typo that would otherwise boot a child and fail on its first turn.
 */
export async function validateMemberLlmSelections(ctx, selections, signal) {
    const catalogs = new Map();
    for (const selection of selections) {
        if (signal?.aborted === true)
            throw signal.reason ?? new Error('member model validation was cancelled');
        let catalog = catalogs.get(selection.provider);
        if (catalog === undefined) {
            catalog = await ctx.llm.listModels(selection.provider);
            catalogs.set(selection.provider, catalog);
        }
        if (catalog.length === 0 || catalog.some((model) => model.id === selection.model))
            continue;
        const available = catalog.slice(0, 8).map((model) => model.id).join(', ');
        throw new Error(`unknown member model "${selection.model}" for provider "${selection.provider}"`
            + `${available === '' ? '' : ` (available: ${available}${catalog.length > 8 ? ', …' : ''})`}`);
    }
}
const MEMBER_LABEL_PREFIX = 'agent-teams:';
const FALLBACK_FAILURE_CODES = new Set([
    'QUOTA', 'RATE_LIMIT', 'AUTH', 'MISSING_CREDENTIAL', 'NO_ADAPTER',
    // The account-backed DeepSeek adapter remaps equivalent provider failures.
    'ACCOUNT_QUOTA', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_SIGN_IN_REQUIRED',
]);
export function isFallbackFailureCode(code) {
    return FALLBACK_FAILURE_CODES.has(code);
}
/** Bound the configured per-member chain; every candidate is validated before use. */
export const MAX_FALLBACK_CHAIN = 8;
/** Structural validation only; provider/model capability resolution is separate. */
export function normalizeMemberFallbackChain(value, path = 'fallbackChain') {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        throw new Error(path + ' must be an array of provider/model routes');
    if (value.length > MAX_FALLBACK_CHAIN)
        throw new Error(path + ' supports at most ' + String(MAX_FALLBACK_CHAIN) + ' routes');
    const result = [];
    const seen = new Set();
    for (const [index, raw] of value.entries()) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error(path + '[' + String(index) + '] must be a provider/model route');
        const record = raw;
        for (const key of Object.keys(record))
            if (key !== 'provider' && key !== 'model')
                throw new Error(path + '[' + String(index) + '] has unknown field ' + JSON.stringify(key));
        const provider = typeof record['provider'] === 'string' ? record['provider'].trim() : '';
        const model = typeof record['model'] === 'string' ? record['model'].trim() : '';
        if (provider === '' || model === '')
            throw new Error(path + '[' + String(index) + '] requires non-empty provider and model');
        const key = provider + '\u0000' + model;
        if (seen.has(key))
            throw new Error(path + ' contains duplicate route ' + provider + '/' + model);
        seen.add(key);
        result.push({ provider, model });
    }
    return result;
}
/** Validate every fallback candidate against the host LLM registry, preserving order. */
export async function resolveMemberFallbackChain(ctx, candidates, primary, signal) {
    const normalized = normalizeMemberFallbackChain(candidates);
    const seen = new Set([primary.provider + '\u0000' + primary.model]);
    const resolvedChain = [];
    for (const candidate of normalized) {
        if (signal?.aborted === true)
            throw signal.reason ?? new Error('member fallback validation was cancelled');
        let resolved;
        try {
            resolved = await ctx.llm.resolveCallConfig({ provider: candidate.provider, model: candidate.model }, signal);
        }
        catch (error) {
            throw new Error('fallback ' + describeMemberRouteFailure(candidate.provider, candidate.model, error), { cause: error });
        }
        const target = { provider: resolved.provider, model: resolved.model };
        const key = target.provider + '\u0000' + target.model;
        if (seen.has(key))
            throw new Error('fallback route ' + candidate.provider + '/' + candidate.model + ' duplicates the primary or an earlier fallback');
        seen.add(key);
        resolvedChain.push(target);
    }
    return resolvedChain;
}
/** Legacy single-hop policy remains exported for its pure callers/tests. */
/** Pure state transition used by the request-error handler and TDD tests. */
export function selectFallbackRoute(current, fallback, failureCode, alreadySwitched) {
    if (alreadySwitched || fallback === undefined || !isFallbackFailureCode(failureCode)) {
        return { retry: false, switched: alreadySwitched, selection: current };
    }
    return { retry: true, switched: true, selection: fallback };
}
/** Ordered, single-use-per-turn selection. Unknown/manual active route restarts at the first candidate; a candidate advances only to the next one. */
export function selectOrderedFallbackRoute(current, chain, failureCode, attemptedThisTurn = []) {
    if (!isFallbackFailureCode(failureCode) || chain.length === 0)
        return { retry: false, switched: false, selection: current };
    const index = chain.findIndex(candidate => candidate.provider === current.provider && candidate.model === current.model);
    for (let next = index + 1; next < chain.length; next += 1) {
        const candidate = chain[next];
        const key = candidate.provider + '\u0000' + candidate.model;
        if (attemptedThisTurn.includes(key))
            continue;
        return { retry: true, switched: true, selection: { provider: candidate.provider, model: candidate.model }, candidateIndex: next };
    }
    return { retry: false, switched: index >= 0, selection: current };
}
/** Deliver a durable member report to the live captain at its next model step. */
export function steerCaptainReport(captain, from, content, receipt) {
    try {
        captain.steer(createUserMessage({
            content: [{ type: 'text', text: receipt ?? `AgentTeams message from member ${from}:\n\n${content}` }],
            source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(captain)),
        }));
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Classify a final member turn failure against the durable record. Pure, so the
 * policy is testable without a lock or a Harness.
 *
 * A failure may only mutate the attempt the plugin actually observed. When that
 * attempt is gone — the member moved on to newer work, the task was
 * reassigned to a newer attempt, or the member generation was replaced — the
 * late error carries no authority and stays silent. When the failure belongs to
 * the current generation but its work already settled, the task and member are
 * left exactly as they are and only a durable captain note is added: otherwise
 * an operator cannot tell a clean run from one whose member's last turn died
 * (429, auth failure, crash) after the delivery landed (issue #205).
 * @param observed - the live member/task capability captured at the error event.
 * @param current - the current durable member record and open task, if any.
 * @returns the disposition for this failure.
 */
export function classifyMemberFailure(observed, current) {
    const member = current.member;
    // Only the exact member generation observed at the error event may report it.
    // A replaced generation (same name, new session id) or a member record that is
    // gone cannot be failed by that child's late error.
    if (member === undefined || member.id !== observed.memberId)
        return 'ignored';
    const task = current.task;
    if (task === undefined) {
        if (observed.openAttemptOnly === true)
            return 'ignored';
        // No open attempt is owned by this generation any more, so nothing here may
        // be mutated — but the failure itself must still be recorded. `working` is
        // NOT evidence of newer work: `syncMemberStatus` writes it as soon as the
        // turn runs, while a task completed earlier in that same turn leaves no open
        // attempt behind (the reporter's run A). Only a *concrete* superseded open
        // attempt — the branch below — or a replaced generation may stay silent.
        return 'noted_settled';
    }
    if (task.id !== observed.task?.id || task.attemptId !== observed.task?.attemptId
        || task.attempt !== observed.task?.attempt)
        return 'ignored';
    return 'failed_attempt';
}
/**
 * The surviving durable record of the capability observed at the error event,
 * or `undefined` when there is nothing honest to say about it.
 *
 * A task is only described as *settled* when its durable status is terminal
 * (`completed`/`failed`/`cancelled`). A non-terminal record — for example a task
 * that was claimed and then unclaimed or reassigned while the error was queued —
 * must fall back to the plain "no open attempt" wording instead of implying a
 * delivery landed.
 */
export function settledTaskRecord(observed, tasks) {
    if (observed === undefined)
        return undefined;
    const record = tasks.find(candidate => candidate.id === observed.id);
    if (record === undefined)
        return undefined;
    return TERMINAL_TASK_STATUSES.includes(record.status) ? record : undefined;
}
/**
 * Build the durable captain note for one recorded failure. Pure, so the wording
 * boundaries are testable without a lock or a Harness.
 * @param memberName - the member that failed.
 * @param summary - the failure message plus its code.
 * @param disposition - what the failure was allowed to do.
 * @param task - the open attempt that was failed, when there was one.
 * @param settledRecord - the terminal record of the observed task, when it exists.
 * @returns the exact message the captain will read.
 */
export function memberFailureMessage(memberName, summary, disposition, task, settledRecord) {
    const head = `Member "${memberName}" hit an unrecoverable turn failure: ${summary}.`;
    if (disposition === 'failed_attempt' && task !== undefined) {
        return `${head} Task ${task.id} ("${task.subject}") was marked failed; reassign it or retry when ready.`;
    }
    if (settledRecord === undefined) {
        return disposition === 'noted_settled'
            ? `${head} No open attempt was owned; no task state was changed.`
            : `${head} No open attempt was owned.`;
    }
    // Only a completed record supports a claim about delivered work. A failed or
    // cancelled record is described by its actual closed state.
    return settledRecord.status === 'completed'
        ? `${head} Task ${settledRecord.id} ("${settledRecord.subject}") had already completed; its state and output were left unchanged. This member's last turn died after its work landed.`
        : `${head} Task ${settledRecord.id} ("${settledRecord.subject}") was already closed as ${settledRecord.status}; its record was left unchanged. This member's last turn died after that task had closed.`;
}
/** Record a final turn failure, never an intermediate request retry; a configured transient failure schedules a bounded fresh attempt. */
export async function failMemberOpenAttempt(ctx, stateRoot, teamId, memberName, failure, fallbackSession, observed, retryPolicy) {
    const summary = `${failure.message} (code ${failure.code})`;
    const lockKey = `team:${stateRoot}:${teamId}`;
    const prepared = await withTeamLock(lockKey, async () => {
        const team = await readTeam(stateRoot, teamId);
        if (team === undefined || !isMemberAdmitted(team, memberName) || team.captainSessionId !== observed.captainSessionId)
            return;
        const member = team.members.find(candidate => candidate.name === memberName && candidate.id === observed.memberId);
        const task = team.tasks.find(candidate => candidate.assignee === memberName
            && (candidate.status === 'claimed' || candidate.status === 'in_progress'));
        // A reassign, completion, or recreated member may win the lock while the
        // final error is queued. Only the capability observed at that event may fail.
        const disposition = classifyMemberFailure(observed, {
            member,
            task,
            observedRecord: observed.task === undefined
                ? undefined
                : team.tasks.find(candidate => candidate.id === observed.task.id),
        });
        if (disposition === 'ignored')
            return;
        let retryScheduled = false;
        if (disposition === 'failed_attempt' && task !== undefined) {
            // Historical records may lack a capability id. Bind this failure report
            // to the terminal attempt so a later retry invalidates unread mail.
            if (observed.openAttemptOnly === true)
                task.attemptId ??= randomUUID();
            const now = Date.now();
            const retryOrdinal = (task.retryCount ?? 0) + 1;
            if (retryPolicy !== undefined && retryPolicy.maxRetries > 0
                && retryOrdinal <= retryPolicy.maxRetries && isTransientMemberFailure(failure.code)) {
                // Keep the same durable task and member. Invalidate the dead attempt
                // first so late updates from it are stale, then durably park the task
                // until its backoff expires. The retry count is written with team.json
                // before the scheduler timer exists and survives a cold restart.
                invalidateTaskAttempt(task, task.assignee ?? memberName);
                task.retryCount = retryOrdinal;
                task.retryAfter = now + retryDelayMs(retryOrdinal, retryPolicy);
                task.retryCode = failure.code;
                task.retryReason = summary;
                task.updatedAt = now;
                retryScheduled = true;
            }
            else {
                task.status = 'failed';
                task.output = summary;
                task.updatedAt = now;
            }
        }
        if (member !== undefined && member.status !== 'removed') {
            member.lastError = summary;
            if (ctx.agents.get(brandedSessionId(member.id))?.status !== 'running')
                member.status = 'idle';
        }
        if (retryScheduled && task !== undefined) {
            await writeTeam(stateRoot, team);
            appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, fallbackSession), 'agent-teams/task-updated', {
                teamId, taskId: task.id, status: task.status, assignee: memberName,
                retryCount: task.retryCount, retryAfter: task.retryAfter, retryCode: task.retryCode, retryReason: task.retryReason,
            });
            return { captainSessionId: team.captainSessionId, message: undefined, retryScheduled: true };
        }
        // Only a terminal record of the observed task may be described, and only a
        // completed one supports a claim about delivered work. Anything else — a
        // never-assigned member, or a record left pending/claimed while the error was
        // queued — gets the plain "no open attempt" wording.
        const settledRecord = disposition === 'noted_settled'
            ? settledTaskRecord(observed.task, team.tasks)
            : undefined;
        const message = {
            ...createMessage(memberName, CAPTAIN_KEY, memberFailureMessage(memberName, summary, disposition, task, settledRecord)),
            ...observed.openAttemptOnly === true && task?.attemptId !== undefined
                ? { sourceTaskId: task.id, sourceAttemptId: task.attemptId, sourceTaskStatus: 'failed' }
                : {},
            deliveryClaimedAt: Date.now(),
        };
        if (disposition === 'failed_attempt' || (member !== undefined && member.status !== 'removed')) {
            await writeTeam(stateRoot, team);
        }
        await appendMailbox(stateRoot, team.id, CAPTAIN_KEY, message);
        if (disposition === 'failed_attempt' && task !== undefined) {
            appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, fallbackSession), 'agent-teams/task-updated', {
                teamId, taskId: task.id, status: task.status, assignee: memberName, output: task.output,
            });
        }
        appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, fallbackSession), 'agent-teams/message-sent', {
            teamId: team.id,
            messageId: message.id,
            from: memberName,
            to: CAPTAIN_KEY,
            content: message.content,
            ts: message.ts,
        });
        return { captainSessionId: team.captainSessionId, message, retryScheduled: false };
    });
    if (prepared === undefined)
        return false;
    if (prepared.retryScheduled)
        return true;
    if (prepared.message === undefined)
        return false;
    // Use the same lease/acknowledgment contract as send_message, outside the
    // team lock: steering can synchronously start another agent turn.
    const captain = nearestLiveLead(ctx, { captainSessionId: prepared.captainSessionId });
    const delivered = captain !== undefined && steerCaptainReport(captain, memberName, prepared.message.content, mailboxPrompt(teamId, CAPTAIN_KEY, [prepared.message]));
    await withTeamLock(lockKey, () => delivered
        ? markMailboxDelivered(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id])
        : releaseMailboxDelivery(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id]));
    return true;
}
async function commitFallbackRoute(stateRoot, teamId, memberName, child, fallback, signal, ctx, activate, stillAllowed) {
    return withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
        const team = await readTeam(stateRoot, teamId);
        if (signal.aborted || team === undefined || team.captainSessionId !== child.session.header.parentSession || !isMemberAdmitted(team, memberName))
            return false;
        const member = team.members.find(candidate => candidate.name === memberName && candidate.id === child.id);
        if (member === undefined || member.status === 'removed' || member.stopping === true)
            return false;
        // A live policy edit can land while this recovery waits for the team lock.
        // Never commit a target that the newly persisted policy no longer selects.
        if (stillAllowed !== undefined && !stillAllowed())
            return false;
        member.activeProvider = fallback.provider;
        member.activeModel = fallback.model;
        delete member.activeReasoningEffort;
        member.routeSource = 'fallback';
        member.fallbackActive = true;
        let committed = false;
        const onCommit = () => {
            committed = true;
            activate();
        };
        try {
            await writeTeam(stateRoot, team, { signal, onCommit });
        }
        catch (error) {
            if (committed)
                throw error;
            ctx.logger.warn(`agent-teams: failed to persist fallback route: ${String(error)}`);
            if (!signal.aborted)
                onCommit();
        }
        return committed;
    });
}
function pendingSelectionKey(parentSessionId, label) {
    return `${parentSessionId}\u0000${label}`;
}
/**
 * Resolve the member's currently effective provider/model/effort for status,
 * create, and activity snapshots, matching `selectionFromMember`. Once a
 * fallback route activates, report `activeProvider`/`activeModel` and do not
 * attribute the primary model's `reasoningEffort` to the fallback model.
 */
export function effectiveMemberRoute(member) {
    const primaryProvider = member.provider?.trim() ?? '';
    const primaryModel = member.model?.trim() ?? '';
    const activeProvider = member.activeProvider?.trim();
    const activeModel = member.activeModel?.trim();
    const provider = (activeProvider !== undefined && activeProvider !== '' ? activeProvider : primaryProvider);
    const model = (activeModel !== undefined && activeModel !== '' ? activeModel : primaryModel);
    const routeSwitched = member.fallbackActive === true
        || member.routeSource === 'manual'
        || (activeProvider !== undefined && activeProvider !== '' && activeProvider !== primaryProvider)
        || (activeModel !== undefined && activeModel !== '' && activeModel !== primaryModel);
    const activeEffort = member.activeReasoningEffort?.trim();
    const primaryEffort = member.reasoningEffort?.trim();
    const reasoningEffort = member.routeSource === 'manual'
        ? (activeEffort !== undefined && activeEffort !== '' ? activeEffort : undefined)
        : routeSwitched || primaryEffort === undefined || primaryEffort === ''
            ? undefined
            : primaryEffort;
    return {
        provider,
        model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
    };
}
/** Effective automatic policy as persisted: an explicit ordered chain supersedes the legacy single fallback. */
export function configuredMemberFallbackChain(member) {
    if (member.fallbackChain !== undefined && member.fallbackChain.length > 0) {
        return member.fallbackChain.map(candidate => ({ provider: candidate.provider, model: candidate.model }));
    }
    const legacy = member.fallback;
    if (legacy === undefined || legacy.provider.trim() === '' || legacy.model.trim() === '')
        return [];
    return [{ provider: legacy.provider, model: legacy.model }];
}
function selectionFromMember(member) {
    if (member?.provider === undefined || member.model === undefined)
        return undefined;
    const provider = (member.activeProvider ?? member.provider).trim();
    const model = (member.activeModel ?? member.model).trim();
    if (provider === '' || model === '')
        return undefined;
    // Effort ids belong to the selected model. Manual mid-run switches carry
    // their own activeReasoningEffort; automatic fallbacks defer to the target default.
    const reasoningEffort = member.routeSource === 'manual'
        ? member.activeReasoningEffort?.trim()
        : member.fallbackActive === true
            ? undefined
            : member.reasoningEffort?.trim();
    return {
        provider,
        model,
        ...reasoningEffort === undefined || reasoningEffort === '' ? {} : { reasoningEffort },
        ...member.fallback === undefined || member.fallbackActive === true ? {} : { fallback: member.fallback },
        ...member.fallbackChain === undefined || member.fallbackChain.length === 0 || member.fallbackActive === true ? {} : { fallbackChain: member.fallbackChain },
    };
}
function modelSelection(selection) {
    return {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
    };
}
/**
 * Resolve one member's complete model selection. Ordinary members snapshot the
 * captain's current request route and reasoning effort. When provider or model
 * changes, effort is intentionally omitted so the target model materializes
 * its own default instead of receiving an adapter-owned id from another route.
 * An explicit effort overrides either policy; the sentinel "default" also
 * selects the target model's default. The final effort is validated against
 * the target model before a child is created.
 *
 * A configured `memberModel` is a route preference, not a blind model-id
 * override: it is paired with `memberLlmProvider` (or its own `provider/model`
 * form) when configured, and when only a bare model id is configured it is
 * adopted by the captain's provider only if that provider actually advertises
 * it. Otherwise the catalog decides: exactly one advertising provider wins,
 * none or several produce an actionable error listing them (issue #189). A
 * provider the caller *named* — explicitly or via configuration — is never
 * silently switched away from.
 */
export async function resolveMemberLlmSelection(ctx, captain, request, signal) {
    const explicitProvider = request.provider?.trim();
    const explicitModel = request.model?.trim();
    const defaultModel = request.defaultModel?.trim();
    const defaultProvider = request.defaultProvider?.trim();
    const explicitEffort = request.reasoningEffort?.trim();
    const fallback = request.fallback;
    if (request.provider !== undefined && explicitProvider === '') {
        throw new Error('member LLM provider must not be empty');
    }
    if (request.model !== undefined && explicitModel === '') {
        throw new Error('member model must not be empty');
    }
    if (request.defaultModel !== undefined && defaultModel === '') {
        throw new Error('configured memberModel must not be empty');
    }
    if (request.defaultProvider !== undefined && defaultProvider === '') {
        throw new Error('configured memberLlmProvider must not be empty');
    }
    if (request.reasoningEffort !== undefined && explicitEffort === '') {
        throw new Error('member reasoning effort must not be empty');
    }
    // An explicit provider needs an explicit model; `memberModel` is used
    // verbatim, so a `/` inside a model id is never a provider separator.
    if (explicitProvider !== undefined && explicitModel === undefined) {
        throw new Error('an explicit member LLM provider requires an explicit member model');
    }
    const current = captain.session.requestHeader()?.config;
    const currentProvider = current?.provider ?? captain.options.provider;
    const currentModel = current?.model ?? captain.options.model;
    if (currentProvider === undefined || currentModel === undefined) {
        throw new Error('cannot resolve the member LLM route from the current captain session');
    }
    // The plugin-wide default only applies where the caller did not choose a
    // model. `request.defaultModel` belongs to the plugin configuration; a
    // request-level `model` is a user choice and is never re-routed.
    const composed = composeMemberRoute({
        provider: request.provider,
        model: request.model,
        defaultModel: defaultModel,
        defaultProvider: defaultProvider,
    }, { provider: currentProvider, model: currentModel });
    if (composed === undefined) {
        throw new Error('cannot resolve the member LLM route from the current captain session');
    }
    // Only a bare configured `memberModel` may have its owner resolved from the
    // catalogs. A named provider (explicit or configured) is authoritative — a
    // model it does not advertise is a hard error, never a silent switch — and a
    // model the caller named keeps that caller's route.
    const provider = composed.derivedProvider
        ? await resolveMemberModelOwner(ctx, currentProvider, composed.model.value, signal)
        : composed.provider.value;
    // Effort ids belong to one exact provider/model capability. Preserve the
    // captain's effort only on the same route; a changed route must resolve its
    // own default. Explicit effort still wins, while "default" forces that
    // target-default behavior even when the route did not change.
    const model = composed.model.value;
    const sameRoute = provider === currentProvider && model === currentModel;
    const reasoningEffort = explicitEffort === undefined
        ? sameRoute
            ? current?.reasoningEffort
            : undefined
        : explicitEffort === 'default'
            ? undefined
            : ReasoningEffortId(explicitEffort);
    let resolved;
    try {
        resolved = await ctx.llm.resolveCallConfig({
            provider,
            model,
            ...reasoningEffort === undefined
                ? {}
                : { reasoningEffort },
        }, signal);
    }
    catch (error) {
        throw new Error(describeMemberRouteFailure(provider, model, error), { cause: error });
    }
    const requestedChain = request.fallbackChain !== undefined && request.fallbackChain.length > 0
        ? request.fallbackChain
        : fallback === undefined ? [] : [fallback];
    const fallbackChain = requestedChain.length === 0 ? undefined
        : await resolveMemberFallbackChain(ctx, requestedChain, { provider: resolved.provider, model: resolved.model }, signal);
    return {
        provider: resolved.provider,
        model: resolved.model,
        ...resolved.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: String(resolved.reasoningEffort) },
        ...fallback === undefined ? {} : { fallback },
        ...fallbackChain === undefined ? {} : { fallbackChain },
    };
}
/**
 * Pick the provider that owns a configured bare model id when the captain's
 * provider does not advertise it. Only an unambiguous owner is accepted: zero
 * advertising providers and several advertising providers both fail with the
 * catalog, because guessing between real providers changes which account and
 * quota the user's members run on (issue #189).
 * @returns the resolved provider id.
 */
async function resolveMemberModelOwner(ctx, captainProvider, model, signal) {
    // Enumeration is optional: an adapter that cannot list its providers must not
    // turn a resolvable route into a crash. Such a route keeps the captain's
    // provider and lets the durable adapter report the real failure.
    const listProviders = ctx.llm.listProviders;
    if (typeof listProviders !== 'function')
        return captainProvider;
    const owners = [];
    for (const provider of listProviders.call(ctx.llm)) {
        if (signal?.aborted === true)
            throw signal.reason ?? new Error('member model resolution was cancelled');
        const catalog = await ctx.llm.listModels(provider.id);
        if (catalog.length === 0)
            continue;
        if (catalog.some((candidate) => candidate.id === model))
            owners.push(provider.id);
    }
    if (owners.includes(captainProvider))
        return captainProvider;
    if (owners.length === 1)
        return owners[0];
    if (owners.length === 0) {
        throw new Error(`no configured provider advertises the member model "${model}".`
            + ` The captain's provider "${captainProvider}" does not serve it either.`
            + ' Name the owner explicitly with memberLlmProvider, or pass provider + model to agent_teams_add_member.');
    }
    throw new Error(`the member model "${model}" is advertised by ${owners.length} providers (${owners.join(', ')}),`
        + ' so its owner is ambiguous. Name it explicitly with memberLlmProvider, or pass provider + model to agent_teams_add_member.');
}
/** Turn a raw adapter failure into an actionable, route-naming error. */
function describeMemberRouteFailure(provider, model, error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
    const hint = code === 'UNKNOWN_MODEL' || code === 'NO_ADAPTER' || code === 'INVALID_CONFIG'
        ? ` The member route was composed from the captain's session and the plugin configuration;`
            + ' set memberLlmProvider when the configured member model belongs to a'
            + " different provider than the captain's session."
        : '';
    return `cannot use the member LLM route "${provider}/${model}": ${message}${code === '' ? '' : ` (code ${code})`}.${hint}`;
}
/**
 * Install the member selection bridge for every fresh or cold-resumed
 * continuable child. Fresh creation reads the pending in-memory selection;
 * cold resume restores the same selection from the owning team's durable
 * record. Legacy members without a complete saved route retain Harness's
 * descriptor provider/model behavior.
 */
export function installMemberSelectionRuntime(ctx, stateDir, onFailureSettled, retryPolicy, fallbackHooks) {
    const pending = new Map();
    const pendingSetup = new Map();
    const liveModelControllers = new Map();
    const liveFallbackPolicies = new Map();
    const maintenanceChildIds = new Map();
    installContinuableMemberSetup(ctx, (childCtx, child) => {
        const parentSessionId = child.session.header.parentSession;
        if (parentSessionId === undefined)
            return () => undefined;
        const descriptor = ownSubagentDescriptor(child);
        if (descriptor?.mode !== 'continuable' || !descriptor.label.startsWith(MEMBER_LABEL_PREFIX)) {
            return () => undefined;
        }
        const identity = descriptor.label.slice(MEMBER_LABEL_PREFIX.length);
        const separator = identity.indexOf(':');
        if (separator < 1 || separator === identity.length - 1)
            return () => undefined;
        const teamId = identity.slice(0, separator);
        const memberName = identity.slice(separator + 1);
        const workspace = canonicalTeamWorkspace(child.session.header.cwd ?? process.cwd());
        const stateRoot = join(workspace, stateDir);
        const key = pendingSelectionKey(parentSessionId, descriptor.label);
        // Internal settlement wakeups bypass the public delivery guard. Recheck
        // exact durable membership on every proposed step, including cold resume.
        const disposeAdmission = childCtx.on('agent/pre-step', async (payload, next) => {
            if (payload.agent.id !== child.id)
                return next();
            const admitted = await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
                const team = await readTeam(stateRoot, teamId);
                return team?.captainSessionId === parentSessionId && isMemberAdmitted(team, memberName)
                    && team.members.some(member => member.id === child.id && member.name === memberName && member.status !== 'removed' && member.stopping !== true)
                    && !team.tasks.some(task => task.reassigning === true && task.assignee === memberName);
            });
            if (!admitted)
                return { kind: 'reject' };
            return next();
        });
        // New activations no longer persist persona/toolFilter in host descriptors.
        // Install them before the first request, and restore the exact saved values
        // after a cold resume. Historical descriptors remain owned by Harness.
        const savedTeam = pending.has(key) ? undefined : readTeamSync(stateRoot, teamId);
        const savedMember = savedTeam?.captainSessionId === parentSessionId
            ? savedTeam.members.find(member => member.id === child.id && member.name === memberName)
            : undefined;
        const setup = pendingSetup.get(key) ?? savedMember?.runtimeSetup;
        if (usesManagedActivations(ctx.subagents) && savedMember !== undefined
            && setup === undefined && descriptor.toolFilter === undefined) {
            disposeAdmission();
            throw new Error('agent-teams: saved member runtime setup is missing; refusing an unrestricted resume');
        }
        let disposeSetup = () => undefined;
        if (usesManagedActivations(ctx.subagents) && setup !== undefined) {
            try {
                const stopFilter = childCtx.tools.restrict(setup.toolFilter);
                try {
                    const stopPersona = childCtx.systemPrompt.section({
                        name: 'deployment:persona-prefix',
                        order: childCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
                        text: setup.persona,
                    });
                    disposeSetup = () => { stopPersona(); stopFilter(); };
                }
                catch (error) {
                    stopFilter();
                    throw error;
                }
            }
            catch (error) {
                disposeAdmission();
                throw error;
            }
        }
        const cleanupAdmission = () => { disposeSetup(); disposeAdmission(); };
        let selection = pending.get(key);
        let durableMemberRecord;
        if (selection === undefined) {
            const team = readTeamSync(stateRoot, teamId);
            if (team?.captainSessionId !== parentSessionId)
                return cleanupAdmission;
            const durableMember = team.members.find(member => member.name === memberName);
            durableMemberRecord = durableMember;
            selection = selectionFromMember(durableMember);
            if (selection !== undefined) {
                const descriptorHasRoute = descriptor.agentProvider !== undefined || descriptor.agentModel !== undefined;
                if (descriptorHasRoute) {
                    if (descriptor.agentProvider !== durableMember?.provider || descriptor.agentModel !== durableMember?.model) {
                        cleanupAdmission();
                        throw new Error(`agent-teams: saved model route for member "${memberName}" does not match its subagent descriptor`);
                    }
                }
                else {
                    // Harness 0.2.3+ records identity-only subagent descriptors and stores
                    // the initial route in the child's own earliest `model/selection` event.
                    const initialSelection = ownInitialModelSelection(child);
                    if (initialSelection !== undefined
                        && (initialSelection.provider !== durableMember?.provider || initialSelection.model !== durableMember?.model)) {
                        cleanupAdmission();
                        throw new Error(`agent-teams: saved model route for member "${memberName}" does not match its recorded initial model selection`);
                    }
                }
            }
        }
        const observeFailedAttempt = () => {
            try {
                // Capture the capability synchronously, before a handoff or lock wait
                // can move the member to another task attempt.
                const snapshot = readTeamSync(stateRoot, teamId);
                if (snapshot?.captainSessionId !== parentSessionId)
                    return;
                const member = snapshot.members.find(item => item.id === child.id && item.name === memberName);
                if (member === undefined)
                    return;
                const task = snapshot.tasks.find(item => item.assignee === memberName
                    && (item.status === 'claimed' || item.status === 'in_progress'));
                return { captainSessionId: parentSessionId, memberId: child.id, task };
            }
            catch (error) {
                ctx.logger.warn(`agent-teams: failed to observe member turn failure: ${String(error)}`);
            }
        };
        let lastFailedTurn;
        const recordFailure = async (turn, failure, observed) => {
            if (turn === lastFailedTurn)
                return;
            lastFailedTurn = turn;
            try {
                const recorded = await failMemberOpenAttempt(ctx, stateRoot, teamId, memberName, failure, child.session, observed, retryPolicy);
                if (!recorded)
                    return;
                // The failure event precedes driver quiescence. Observe the real
                // lifecycle and kick explicitly even if its idle event was missed.
                // Never force an active Agent's status to idle. Only the bounded policy
                // recorded above may schedule a fresh attempt of the same task.
                await child.whenIdle();
                await withTeamLock(`team:${stateRoot}:${teamId}`, async () => {
                    const team = await readTeam(stateRoot, teamId);
                    const current = team?.members.find(item => item.id === child.id && item.name === memberName && item.status !== 'removed');
                    if (team?.captainSessionId !== parentSessionId || current === undefined || child.status !== 'idle')
                        return;
                    if (current.status !== 'idle') {
                        current.status = 'idle';
                        await writeTeam(stateRoot, team);
                    }
                });
                await onFailureSettled?.(workspace, teamId, memberName);
            }
            catch (error) {
                ctx.logger.warn(`agent-teams: failed to record member turn failure: ${String(error)}`);
            }
        };
        // Harness emits agent/error only after request recovery is exhausted. In
        // particular, llm-retry's "always" policy calls downstream request-error
        // listeners before it retries; that waterfall cannot declare a turn dead.
        const disposeFailure = childCtx.on('agent/error', (payload) => {
            if (payload.agent.id !== child.id || payload.turn === lastFailedTurn)
                return;
            const observed = observeFailedAttempt();
            if (observed === undefined)
                return;
            const failure = payload.error instanceof LlmError ? payload.error.failure : {
                code: 'UNKNOWN',
                message: payload.error instanceof Error ? payload.error.message : String(payload.error),
            };
            return recordFailure(payload.turn, failure, observed);
        });
        let cappedAttempt;
        const disposeOutputLimit = childCtx.on('session/event', (session, event) => {
            if (session !== child.session)
                return;
            // The host's turn reason stays max-tokens even if fresh steering runs
            // another step. Only the last executed step can leave an attempt stuck.
            if (event.type === 'step/start')
                cappedAttempt = undefined;
            const turn = outputLimitTurn(event);
            if (turn !== undefined) {
                const observed = observeFailedAttempt();
                if (observed?.task !== undefined)
                    cappedAttempt = { turn, observed };
            }
            if (event.type !== 'turn/end')
                return;
            const capped = cappedAttempt;
            cappedAttempt = undefined;
            if (capped?.turn !== event.data.turn || event.data.reason?.kind !== 'max-tokens')
                return;
            return recordFailure(capped.turn, {
                code: 'MAX_TOKENS',
                message: 'Model output-token limit reached before the member closed this task',
            }, { ...capped.observed, openAttemptOnly: true });
        });
        const cleanupFailure = () => { disposeOutputLimit(); disposeFailure(); cleanupAdmission(); };
        // Legacy teams still need failure reporting even without a saved route.
        if (selection === undefined)
            return cleanupFailure;
        const maintenanceRestore = (maintenanceChildIds.get(child.id) ?? 0) > 0
            || isMaintenanceActivation(ctx.subagents, child.id);
        // Respect a newer native `model/selection` event written by DSH 0.2.3+'s
        // `subagents.selectModelByUser` / `selectModel` (including A -> B -> A round
        // trips where initial === latest but `latest.seq > initial.seq`) so cold
        // resume never silently clobbers a user-initiated switch back to an older
        // team.json route. On <=0.2.2 (no native `subagents.selectModel`), honor
        // a newer durable team.json switch via `activeModelSwitchedAt`.
        const initialChildSelection = pending.has(key) ? undefined : ownInitialModelSelection(child);
        const latestChildSelection = pending.has(key) ? undefined : ownLatestModelSelection(child);
        const hasNativeSubagentSelect = typeof ctx.subagents.selectModel === 'function';
        const childSelectionSeqAdvanced = latestChildSelection !== undefined
            && initialChildSelection !== undefined
            && latestChildSelection.seq !== undefined
            && initialChildSelection.seq !== undefined
            && latestChildSelection.seq > initialChildSelection.seq;
        const childSelectionValueChanged = latestChildSelection !== undefined
            && initialChildSelection !== undefined
            && (initialChildSelection.provider !== latestChildSelection.provider
                || initialChildSelection.model !== latestChildSelection.model
                || initialChildSelection.reasoningEffort !== latestChildSelection.reasoningEffort);
        const switchedAt = durableMemberRecord?.activeModelSwitchedAt;
        const childHasNativeSwitch = latestChildSelection !== undefined
            && latestChildSelection.provider !== undefined
            && latestChildSelection.model !== undefined
            && (childSelectionSeqAdvanced || childSelectionValueChanged)
            && (hasNativeSubagentSelect
                || switchedAt === undefined
                || (latestChildSelection.ts !== undefined && latestChildSelection.ts > switchedAt));
        const effectiveSelection = childHasNativeSwitch
            && (latestChildSelection.provider !== selection.provider
                || latestChildSelection.model !== selection.model
                || latestChildSelection.reasoningEffort !== selection.reasoningEffort)
            ? {
                provider: latestChildSelection.provider,
                model: latestChildSelection.model,
                ...latestChildSelection.reasoningEffort === undefined ? {} : { reasoningEffort: latestChildSelection.reasoningEffort },
                ...selection.fallback === undefined ? {} : { fallback: selection.fallback },
                ...selection.fallbackChain === undefined ? {} : { fallbackChain: selection.fallbackChain },
            }
            : selection;
        const selectionRef = { current: modelSelection(effectiveSelection), assembled: undefined };
        // Newer Harness owns the next-step selection in the Agent's durable model
        // API. Its installModelSelection hook now only contributes switch notices.
        const model = child.model;
        const nativeModel = typeof model?.select === 'function' ? model : undefined;
        if (!maintenanceRestore) {
            nativeModel?.select(selectionRef.current);
        }
        // 0.2.1 hosts read the selection ref; 0.2.2+ own selection on Agent.model
        // and take a single argument. Call each host's declared shape so modern
        // hosts never receive the removed argument.
        const installSelection = installModelSelection;
        const disposeSelection = installSelection.length >= 2
            ? installSelection(childCtx, selectionRef)
            : installSelection(childCtx);
        const applyLive = (nextSelection) => {
            selectionRef.current = { ...nextSelection };
            nativeModel?.select(selectionRef.current);
        };
        liveModelControllers.set(child.id, applyLive);
        let fallbackChain = selection.fallbackChain !== undefined && selection.fallbackChain.length > 0
            ? selection.fallbackChain.map(candidate => ({ ...candidate }))
            : selection.fallback !== undefined ? [{ ...selection.fallback }] : [];
        let switched = false;
        let recovering = false;
        let lastSwitchedTurn;
        let lastExhaustedTurn;
        // Legacy request-error hosts may omit the turn (or report a non-finite
        // value). Such notifications have no per-turn identity: never key a latch
        // or the attempted-candidate map by undefined. Keep a single exhaustion
        // latch for that untagged legacy stream so its final failure is reported once.
        let exhaustedWithoutTurn = false;
        let fallbackPolicyGeneration = 0;
        const attemptedByTurn = new Map();
        const recoveryLifetime = new AbortController();
        const fallbackPolicyController = {
            stateRoot, teamId, memberId: child.id,
            apply(next) {
                // Only the policy changes. The active route, an in-flight request and
                // already-attempted candidates in this turn stay intact for auditability.
                fallbackChain = next.map(candidate => ({ ...candidate }));
                fallbackPolicyGeneration += 1;
                // Keep both per-turn latches: an edit must not let a duplicate failure notification for an
                // already-handled turn switch again or re-report exhaustion. Later turns naturally compare unequal.
            },
        };
        liveFallbackPolicies.set(child.id, fallbackPolicyController);
        const recoverFromRequestFailure = async (payload, failure, next) => {
            if (payload.agent.id !== child.id)
                return next();
            // A host that emits both events (or emits request-finish for one attempt
            // more than once) must not switch or report exhaustion for the same turn twice.
            // An already-exhausted turn is terminal for fallback policy, even if a live edit has since
            // installed a new chain and the host repeats its failure notification for that same turn.
            // Only finite turn numbers identify a turn; legacy request-error payloads may have none.
            const turn = Number.isFinite(payload.turn) ? payload.turn : undefined;
            if (recovering || (turn !== undefined && (lastSwitchedTurn === turn || lastExhaustedTurn === turn)))
                return next();
            const policyGeneration = fallbackPolicyGeneration;
            const from = { provider: selectionRef.current.provider, model: selectionRef.current.model };
            const report = (outcome, to, detail) => {
                try {
                    fallbackHooks?.record?.({ stateRoot, teamId, memberName, memberId: child.id, outcome, failureCode: failure.code, from, ...to === undefined ? {} : { to }, ...detail === undefined ? {} : { detail } });
                }
                catch (error) {
                    ctx.logger.warn(`agent-teams: fallback audit observer failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            };
            const transition = selectOrderedFallbackRoute(selectionRef.current, fallbackChain, failure.code, turn === undefined ? [] : attemptedByTurn.get(turn) ?? []);
            if (!transition.retry) {
                const index = fallbackChain.findIndex(candidate => candidate.provider === from.provider && candidate.model === from.model);
                const alreadyExhausted = turn === undefined ? exhaustedWithoutTurn : lastExhaustedTurn === turn;
                if (index >= 0 && index === fallbackChain.length - 1 && isFallbackFailureCode(failure.code) && !alreadyExhausted) {
                    if (turn === undefined)
                        exhaustedWithoutTurn = true;
                    else
                        lastExhaustedTurn = turn;
                    report('exhausted', undefined, 'all configured fallback routes failed or became unavailable');
                }
                return next();
            }
            const target = { provider: transition.selection.provider, model: transition.selection.model };
            // The turn can survive plugin unload. Stop any queued recovery when
            // this child setup is disposed while waiting for the team lock.
            const signal = AbortSignal.any([payload.signal, recoveryLifetime.signal]);
            if (signal.aborted)
                return next();
            recovering = true;
            try {
                if (fallbackHooks?.authorize !== undefined) {
                    let decision;
                    try {
                        decision = await fallbackHooks.authorize({ stateRoot, teamId, memberName, memberId: child.id, from, to: target, failureCode: failure.code, turn: payload.turn });
                    }
                    catch (error) {
                        decision = { allowed: false, state: 'unavailable', reason: error instanceof Error ? error.message : 'authorization failed' };
                    }
                    if (signal.aborted)
                        return next();
                    if (!decision.allowed) {
                        report('blocked', target, decision.reason ?? 'route denied by host policy');
                        ctx.logger.warn(`agent-teams: member ${child.id} fallback to ${target.provider}/${target.model} blocked after ${failure.code}: ${decision.reason ?? 'policy denied'} (state ${decision.state ?? 'unknown'})`);
                        return next();
                    }
                }
                const committed = await commitFallbackRoute(stateRoot, teamId, memberName, child, target, signal, ctx, () => {
                    switched = transition.switched;
                    selectionRef.current = target;
                    if (turn !== undefined) {
                        lastSwitchedTurn = turn;
                        attemptedByTurn.set(turn, [...(attemptedByTurn.get(turn) ?? []), target.provider + '\u0000' + target.model]);
                    }
                    else {
                        exhaustedWithoutTurn = false;
                    }
                    report('switched', target, `failure ${failure.code}; effective route ${target.provider}/${target.model}`);
                    ctx.logger.warn(`agent-teams: member ${child.id} switching to fallback ${target.provider}/${target.model} after ${failure.code}`);
                    if (nativeModel === undefined) {
                        // Legacy recovery rebuilds the request without rerunning assembly.
                        selectionRef.assembled = target;
                        return;
                    }
                    // Modern recovery fixes the route for all retries of a prepared step.
                    // Close that step without failing its task, then wake the same member in
                    // a new turn. The assignment and any completed calls are already in its
                    // session history, so there is no task retry or replay of input.
                    nativeModel.select(target);
                    const continuation = createUserMessage({
                        content: [{ type: 'text', text: 'AgentTeams switched to the configured fallback model. Continue the current work from the conversation history and recorded task state.' }],
                        source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(child)),
                    });
                    if (signal.aborted)
                        return;
                    child.cancel({ kind: 'hook', reason: 'agent-teams/model-fallback' }, { keepInbox: true });
                    try {
                        child.followup(continuation);
                    }
                    catch (error) {
                        // Cancellation suppresses the host's agent/error event, so a rejected
                        // continuation still needs to settle the observed attempt.
                        const observed = observeFailedAttempt();
                        if (observed !== undefined)
                            void recordFailure(payload.turn, failure, observed);
                        throw error;
                    }
                }, () => fallbackPolicyGeneration === policyGeneration);
                if (!committed)
                    return next();
                return nativeModel === undefined ? { kind: 'retry' } : undefined;
            }
            finally {
                recovering = false;
            }
        };
        // Older hosts report only failed model requests through agent/request-error.
        const disposeFallback = childCtx.on('agent/request-error', (payload, next) => recoverFromRequestFailure(payload, payload.failure, next));
        // Harness 0.4+ replaces it with agent/request-finish, which fires
        // for every finished attempt; only failed ones may touch the fallback route.
        const disposeRequestFinish = childCtx.on('agent/request-finish', (payload, next) => {
            if (payload.agent.id !== child.id)
                return next();
            const reason = payload.reason;
            if ((reason.kind !== 'error' && reason.kind !== 'aborted') || reason.failure === undefined)
                return next();
            return recoverFromRequestFailure(payload, reason.failure, next);
        });
        return () => {
            if (liveModelControllers.get(child.id) === applyLive)
                liveModelControllers.delete(child.id);
            if (liveFallbackPolicies.get(child.id) === fallbackPolicyController)
                liveFallbackPolicies.delete(child.id);
            recoveryLifetime.abort();
            disposeFallback();
            disposeRequestFinish();
            disposeSelection();
            cleanupFailure();
        };
    });
    return {
        isPendingMember(agent) {
            const parent = agent.session.header.parentSession;
            if (parent === undefined || pending.size === 0)
                return false;
            const descriptor = ownSubagentDescriptor(agent);
            return descriptor?.mode === 'continuable'
                && pending.has(pendingSelectionKey(parent, descriptor.label));
        },
        applyLiveModel(childId, nextSelection) {
            const apply = liveModelControllers.get(childId);
            if (apply === undefined)
                return false;
            apply(nextSelection);
            return true;
        },
        canUpdateFallbackPolicy(stateRoot, teamId, memberId) {
            const controller = liveFallbackPolicies.get(memberId);
            return controller !== undefined && controller.stateRoot === stateRoot && controller.teamId === teamId && controller.memberId === memberId;
        },
        applyLiveFallbackPolicy(stateRoot, teamId, memberId, fallbackChain) {
            const controller = liveFallbackPolicies.get(memberId);
            if (controller === undefined || controller.stateRoot !== stateRoot || controller.teamId !== teamId || controller.memberId !== memberId)
                return false;
            controller.apply(fallbackChain);
            return true;
        },
        async withMaintenance(childId, operation) {
            maintenanceChildIds.set(childId, (maintenanceChildIds.get(childId) ?? 0) + 1);
            try {
                return await operation();
            }
            finally {
                const remaining = (maintenanceChildIds.get(childId) ?? 1) - 1;
                if (remaining <= 0)
                    maintenanceChildIds.delete(childId);
                else
                    maintenanceChildIds.set(childId, remaining);
            }
        },
        async withPending(parentSessionId, label, selection, operation, setup) {
            const key = pendingSelectionKey(parentSessionId, label);
            if (pending.has(key)) {
                throw new Error(`member model selection is already pending for "${label}"`);
            }
            pending.set(key, selection);
            if (setup !== undefined)
                pendingSetup.set(key, setup);
            try {
                return await operation();
            }
            finally {
                pending.delete(key);
                pendingSetup.delete(key);
            }
        },
    };
}
function configuredExecutionPrompt(member, config) {
    const prompt = member.executionPrompt?.trim() || config.executionPrompt?.trim();
    return prompt === undefined || prompt === '' ? undefined : prompt;
}
function truncatedPersonaProtocol(protocol) {
    if (protocol === undefined || protocol.trim() === '')
        return '(none)';
    if (protocol.length <= PERSONA_PROTOCOL_MAX_CHARS)
        return protocol;
    return `${protocol.slice(0, PERSONA_PROTOCOL_MAX_CHARS)}… [truncated]`;
}
function assignedNonTerminalCount(team, memberName) {
    return team.tasks.filter(task => (task.assignee === memberName && !TERMINAL_TASK_STATUSES.includes(task.status))).length;
}
/**
 * The member's system prompt (persona), shadowing the deployment persona for
 * that child. Self-contained: it replaces the whole persona section.
 * Frozen at spawn: draft must already carry the Team goal and profile protocol.
 * @param team - the team the member joined.
 * @param member - the member record (name/role are read before spawning).
 * @param stateDir - configured state directory, so the member can locate the
 *   team files with its own file tools.
 */
export function memberPersona(team, member, stateDir, executionPrompt) {
    const goal = team.description?.trim() || '(not provided)';
    const injectedPrompt = member.executionPrompt?.trim() || executionPrompt?.trim();
    const protocol = truncatedPersonaProtocol(team.profile?.protocol);
    return `You are ${member.name}, a member of the multi-agent team "${team.name}" running inside DeepSeek Harness AgentTeams. The captain leads the team; you are a worker member${member.role ? ` with the role: ${member.role}` : ''}.

Team context:
- Team id: ${team.id}
- Your name inside the team (use it as \`from\`/identity): ${member.name}
- Team goal: ${goal}
- Profile protocol: ${protocol}
${injectedPrompt === undefined || injectedPrompt === '' ? '' : `- Execution guidance:
${injectedPrompt}
`}- The team state lives under ${stateDir}/${team.id}/ (team.json and inbox/*.jsonl). You may inspect these files read-only for diagnostics, but never edit them directly; use the agent_teams_* tools so JSON escaping and concurrent updates stay safe.
- The captain and your teammates reach you through messages. Coordination arrives at your nearest model step. Apply it to your current attempt; a task assignment starts a separate turn.
When you receive a task, treat the assignment prompt's dependency results as source material. Do not ignore them.

Working rules:
1. When you receive a task assignment, call agent_teams_claim_task with the task id. Keep the returned attempt_id: include it in every agent_teams_update_task call for that execution attempt. Then mark the task in_progress.
2. Work thoroughly with your available tools; do not cut corners.
3. When finishing a task:
   - use status=completed only when the task's success criteria are satisfied;
   - use status=failed when blocking findings or validation failures mean downstream work must not proceed;
   - include a concise output in either case;
   - a stale-attempt rejection means the captain reassigned or took over the task; stop touching that task and wait for new work.
   claimed cannot jump to completed. Mark in_progress first, then completed or failed.
   Include attempt_id on every update. Then report once as described below and become idle.
4. Send one short report with agent_teams_send_message (to=captain) when you complete a task or hit a blocker. Include source_task_id and source_attempt_id in task reports; a stale source rejection means stop, never relabel an old result with a new attempt. The captain is also your parent: this single message satisfies both reporting duties. Do not repeat it through the native send_message tool or send acknowledgments that add no new information.
5. To ask a teammate something, use agent_teams_send_message with to=<teammate name>; the message lands in their mailbox and wakes them directly — teammates talk to each other without the captain in the loop. The same applies to the captain (to=captain).
6. After your turn becomes idle, the shared task scheduler may assign your next ready task automatically. Never claim a second task while you still own unfinished work.
7. If you already own an open attempt (claimed or in_progress) and receive mail, treat it as guidance for that same attempt_id unless the mail explicitly tells you to stop or fail. Do not claim a new task in that turn.
8. Do not start a teammate's assigned task. Do not privately tell the next-stage member to start; the scheduler assigns unlocked work after you become idle.
9. You are a worker: do not create or delete teams, reassign tasks, or add/remove members — that is the captain's job.
10. Quality-gate kinds carry a contract (kind, objective, inScope, acceptance, verify). Stay inside inScope. Do not mark your own implementation as review pass. Review/requirements complete only with verdict=pass; needs_revision/reject must fail with findings. Mail is not a formal next review. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note; supplements are append-only and cannot change its verdict.`;
}
/**
 * The initial user message delivered when the member is created.
 * Counts non-terminal tasks already assigned to this member on the in-memory draft.
 * @param team - the team the member joined.
 * @param memberName - canonical member name used to count assigned pending work.
 */
export function memberWelcome(team, memberName) {
    const assigned = assignedNonTerminalCount(team, memberName);
    return `You have joined the team "${team.name}" as a member. Wait for an automatic assignment or a captain message.
Current team status: ${team.tasks.length} task(s), ${assigned} pending task(s) assigned to you.
Do not start work until the scheduler or captain assigns a task in this turn.`;
}
/**
 * Explain a spawn-time configuration that cannot delegate at all: the member
 * budget is positive, but the Host's absolute depth budget admits no child.
 * Pure and advisory only — it never changes a threshold or blocks a spawn.
 * @param input - configured budget, the member's absolute depth, host budget.
 * @returns the warning text, or undefined when the configuration is coherent
 *   or the host budget is unknown.
 */
export function delegationAdvisory(input) {
    const { memberMaxDepth, memberDepth, hostMaxDepth, memberName } = input;
    if (memberMaxDepth <= 0)
        return undefined;
    if (hostMaxDepth === undefined)
        return undefined;
    const childDepth = memberDepth + 1;
    if (hostMaxDepth >= childDepth)
        return undefined;
    const who = memberName === undefined ? 'a member' : `member "${memberName}"`;
    return `agent-teams: memberMaxDepth=${memberMaxDepth} is configured, but the Host delegation budget is ${hostMaxDepth} `
        + `and ${who} will be at depth ${memberDepth} (a child would be depth ${childDepth}); members cannot delegate until `
        + 'the Host setting "Maximum recursion depth" (subagent.maxDepth) is at least '
        + `${childDepth} — unless the delegation tool sets its own maxDepth.`;
}
/**
 * Spawn one member as a durable continuable subagent of the captain and fill
 * `member.id` with its child session id. On failure nothing is persisted.
 * @param ctx - the plugin context (injects `subagents`).
 * @param config - member runtime knobs.
 * @param selections - fresh/cold child model-selection bridge.
 * @param llmSelection - resolved provider/model/reasoning snapshot.
 * @param captain - the exact live captain agent (the calling agent).
 * @param team - the team record (read-only here).
 * @param member - the member draft whose `id` is filled on success.
 * @param stateDir - configured state directory (for the persona).
 * @param signal - caller cancellation, forwarded to the start.
 * @param initialPrompt - first turn text; the welcome message when omitted.
 * @param resolvedFilter - the member's effective tool filter (a selected
 *   policy, or the legacy captain-only filter when the member has none). The
 *   caller resolves it so `spawnMember` forwards exactly one immutable filter
 *   to `startContinuable`.
 * @param relaxableDeny - deny names the lenient retry may drop for this
 *   member; the caller narrows it for a policy member so a name the owner
 *   declared is never silently removed.
 * @param relaxableAllow - optional allow names the lenient retry may drop;
 *   only untouched built-in role presets supply any (host-specific extras).
 */
export async function spawnMember(ctx, config, selections, llmSelection, captain, team, member, stateDir, signal, initialPrompt, resolvedFilter, relaxableDeny, relaxableAllow, 
/** Invoked synchronously after the host assigned the child session id, before setup returns. */
onSpawned, 
/** Optional absolute isolated checkout directory for this member's host session. */
worktreeCwd) {
    // Fail loud at the first use: provider registration is a sibling plugin's
    // effect and may settle after this plugin mounts. Capability checks here
    // mirror what startContinuable would reject, with an actionable error.
    const provider = ctx.subagents.getProvider(config.provider);
    if (provider === undefined) {
        const listed = availableSubagentProviders(ctx.subagents);
        throw new Error(`agent-teams: no subagent provider "${config.provider}" is registered`
            + `${listed.length > 0 ? ` (available: ${listed.join(', ')})` : ''} — `
            + 'check that the subagent provider row (e.g. subagent-spawn) is mounted in the composition');
    }
    if (!supportsContinuableMembers(provider)) {
        throw new Error(`agent-teams: provider "${config.provider}" does not support continuable members`);
    }
    const legacyCapabilities = provider.capabilities;
    if (!usesManagedActivations(ctx.subagents) && !legacyCapabilities.persona) {
        throw new Error(`agent-teams: provider "${config.provider}" cannot apply a member persona`);
    }
    if (!usesManagedActivations(ctx.subagents) && !legacyCapabilities.toolFilter) {
        throw new Error(`agent-teams: provider "${config.provider}" cannot restrict captain-only tools for members`);
    }
    const label = `${MEMBER_LABEL_PREFIX}${team.id}:${member.name}`;
    // Best-effort visibility only: `memberMaxDepth` is member-relative, while the
    // Host caps absolute depth. A member occupies depth 1, so the default Host
    // budget (1) admits no child at all and the configuration can never delegate.
    // The Host function is optional, and another plugin's delegation tool may
    // declare its own maxDepth, hence a warning instead of a rejection.
    const advisory = delegationAdvisory({
        memberMaxDepth: config.maxDepth ?? 0,
        memberDepth: hostDelegationDepth(captain) + 1,
        hostMaxDepth: hostDelegationBudget(ctx.subagents),
        memberName: member.name,
    });
    if (advisory !== undefined)
        ctx.logger.warn(advisory);
    // The legacy filter of a member without a configured tool policy: the
    // captain-only deny list plus the depth entries this host registers.
    const requestedFilter = resolvedFilter ?? memberToolFilter(config.maxDepth, restrictableToolNames(captain));
    // The lenient retry may drop names this host reports unknown; keep the exact
    // filter the host accepted for the durable member setup.
    let acceptedFilter = requestedFilter;
    const start = await startMemberWithLenientFilter(toolFilter => {
        acceptedFilter = toolFilter;
        const setup = { persona: memberPersona(team, member, stateDir, config.executionPrompt), toolFilter };
        return selections.withPending(captain.id, label, llmSelection, () => startMember(ctx.subagents, {
            provider: config.provider,
            label,
            request: {
                prompt: [{ type: 'text', text: initialPrompt ?? memberWelcome(team, member.name) }],
                parent: captain,
                ...worktreeCwd === undefined ? {} : { cwd: worktreeCwd },
                persona: memberPersona(team, member, stateDir, config.executionPrompt),
                // Depth deny entries name host tools; resolve them against the
                // running host's registry so a renamed delegation tool cannot abort
                // the spawn (see memberToolFilter). Depth is still enforced by the
                // parent-chain guard installed at plugin mount. A filter the host
                // still rejects is retried without the names it reported.
                toolFilter,
                agentOptions: {
                    provider: llmSelection.provider,
                    model: llmSelection.model,
                    ...llmSelection.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: ReasoningEffortId(llmSelection.reasoningEffort) },
                },
                // Harness request.maxDepth caps the absolute depth of THIS creation;
                // it is not inherited by later delegations. The guard below enforces
                // the configured member-relative descendant budget instead.
            },
            signal,
        }), setup);
    }, requestedFilter, relaxableDeny, relaxableAllow);
    member.id = start.childId;
    onSpawned?.(start.childId);
    if (usesManagedActivations(ctx.subagents)) {
        member.runtimeSetup = { persona: memberPersona(team, member, stateDir, config.executionPrompt), toolFilter: acceptedFilter };
    }
    // Only a policy member carries a persisted filter snapshot; a member without
    // a policy keeps its public record shape. Legacy descriptors or runtimeSetup
    // restore the filter on cold resume, depending on the host generation.
    if (member.toolFilter !== undefined)
        member.toolFilter = { ...acceptedFilter };
}
/**
 * Deliver one message to a member as its next FIFO turn. Best effort: a
 * failure (member gone or not continuable) is logged and reported as `false`
 * so the caller can decide (mailbox delivery still happened).
 *
 * Any team sender can route through this helper: the captain is the direct
 * parent of every member, and the caller passes the captain's live Agent
 * (its own when the captain calls, the registry-resolved one when a member
 * sends) — mirroring the Claude Code mailbox model where the writer writes
 * the target's inbox and the target picks it up on its own.
 * @param ctx - the plugin context (injects `subagents`).
 * @param captain - the exact live captain agent (the member's direct parent).
 * @param childId - the member's durable child session id.
 * @param text - the message content.
 * @param signal - caller cancellation, forwarded to the delivery.
 * @returns whether the member inbox accepted the message.
 */
export async function deliverToMember(ctx, captain, childId, text, signal, mode = 'queue') {
    try {
        const content = [{ type: 'text', text }];
        if (mode === 'steer')
            await steerMemberPrompt(ctx.subagents, captain, brandedSessionId(childId), content, signal, ctx.agents.get(brandedSessionId(childId)));
        else
            await queueMemberPrompt(ctx.subagents, captain, brandedSessionId(childId), content, signal);
        return true;
    }
    catch (error) {
        ctx.logger.warn(`agent-teams: prompt delivery to member ${childId} failed: ${String(error)}`);
        return false;
    }
}
/**
 * Request cancellation of one live member's current turn. Best effort, fire
 * and return; the target may keep running until it observes the signal.
 * @param ctx - the plugin context (injects `subagents`).
 * @param captain - the exact live captain agent (the member's parent).
 * @param childId - the member's durable child session id.
 */
export function interruptMember(ctx, captain, childId) {
    try {
        ctx.subagents.interrupt(brandedSessionId(childId), { kind: 'ancestor', agent: captain });
    }
    catch (error) {
        ctx.logger.warn(`agent-teams: interrupt of member ${childId} failed: ${String(error)}`);
    }
}
/**
 * Install the missing per-child retirement boundary above Harness rc.6.
 *
 * Upstream `interrupt()` deliberately preserves continuable sessions and the
 * upstream seam exposes no targeted forget/retire method. The durable
 * AgentTeams index therefore rejects every inbox delivery before it can cold-resume a
 * retired member. Catalog rows deliberately remain discoverable: Harness rc.8
 * uses the direct-child catalog to authorize historical transcript reads and
 * `openSubagent()`, so filtering those rows would make an archived member's
 * persisted conversation inaccessible. Exact ids keep unrelated subagents
 * untouched while the delivery boundary still prevents further model turns.
 */
export function installRetiredMemberGuard(ctx, stateDir) {
    guardSubagentDelivery(ctx, async (parent, childId) => {
        const retired = await readRetiredMemberIds(join(canonicalTeamWorkspace(parent.session.header.cwd ?? process.cwd()), stateDir));
        return retired.has(childId);
    });
}
const subagentDescriptorScan = new WeakMap();
/** Harness treats the first descriptor in the child's own log as authoritative. */
function ownSubagentDescriptor(agent) {
    const { session } = agent;
    const prior = subagentDescriptorScan.get(session);
    const event = prior?.event ?? findOwnSessionEvent(session, entry => entry.type === 'subagent/descriptor', { fromSeq: prior?.through });
    // Session history is append-only. After exhausting an own prefix, resume the
    // scan at newly appended events, and retain the first descriptor once seen.
    if (typeof session.seq === 'number')
        subagentDescriptorScan.set(session, { through: session.seq, event });
    return event === undefined ? undefined : foldSubagentDescriptor([event]);
}
function parseModelSelectionEvent(event) {
    const entry = event;
    const data = entry?.data;
    if (typeof data !== 'object' || data === null)
        return undefined;
    const record = data;
    const provider = typeof record['provider'] === 'string' ? record['provider'] : undefined;
    const model = typeof record['model'] === 'string' ? record['model'] : undefined;
    const reasoningEffort = typeof record['reasoningEffort'] === 'string' && record['reasoningEffort'].trim() !== ''
        ? record['reasoningEffort'].trim()
        : undefined;
    if (provider === undefined && model === undefined)
        return undefined;
    const seq = typeof entry?.seq === 'number' && Number.isFinite(entry.seq) ? entry.seq : undefined;
    const ts = typeof entry?.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : undefined;
    return {
        provider,
        model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
        ...seq === undefined ? {} : { seq },
        ...ts === undefined ? {} : { ts },
    };
}
/** Harness 0.2.3+ stores a continuable child's initial model route in its own `model/selection` event. */
function ownInitialModelSelection(agent) {
    if (agent.session === undefined)
        return undefined;
    const event = findOwnSessionEvent(agent.session, entry => entry.type === 'model/selection', { order: 'oldest' });
    return parseModelSelectionEvent(event);
}
/** Latest durable `model/selection` event on a child session (captures user/subagents.selectModel switches). */
function ownLatestModelSelection(agent) {
    if (agent.session === undefined)
        return undefined;
    const event = findOwnSessionEvent(agent.session, entry => entry.type === 'model/selection', { order: 'newest' });
    return parseModelSelectionEvent(event);
}
/**
 * Resolve the nearest AgentTeams member ancestor of a creation request and its
 * member-relative depth. Reads the live descriptor label via bounded reads,
 * then the durable team record; a state file that exists but cannot be parsed
 * keeps its actionable error instead of leaking a raw parse failure through
 * the host call.
 * @param ctx - the plugin context (injects `agents`).
 * @param stateDir - configured state directory.
 * @param parent - the agent the creation request descends from.
 * @returns the member target, or undefined when no member ancestor exists.
 */
function resolveMemberLabel(ctx, stateDir, parent) {
    let ancestor = parent;
    let depth = 1;
    while (ancestor !== undefined) {
        const descriptor = ownSubagentDescriptor(ancestor);
        if (descriptor?.label?.startsWith(MEMBER_LABEL_PREFIX)) {
            const identity = descriptor.label.slice(MEMBER_LABEL_PREFIX.length);
            const separator = identity.indexOf(':');
            const teamId = identity.slice(0, separator);
            const memberName = identity.slice(separator + 1);
            let team;
            try {
                team = readTeamSync(join(canonicalTeamWorkspace(ancestor.session.header.cwd ?? process.cwd()), stateDir), teamId);
            }
            catch (error) {
                // Distinguish "team state unreadable" (e.g. a corrupt team.json) from
                // the guarded rejections below: reject with an actionable message
                // instead of leaking the raw parse error through subagents.start.
                throw new Error(`AgentTeams delegation guard could not read the team state of "${teamId}" (its team.json may be corrupt or unreadable): ${String(error)}`);
            }
            return {
                teamId,
                memberName,
                relativeDepth: depth,
                member: team?.members.find(item => item.id === ancestor.id && item.name === memberName),
                halted: !isMemberAdmitted(team, memberName),
            };
        }
        const parentId = ancestor.session.header.parentSession;
        ancestor = parentId === undefined ? undefined : ctx.agents.get(parentId);
        depth++;
    }
    return undefined;
}
/** Bound all descendant creation, including renamed tools and code-runtime calls. */
export function installMemberDelegationGuard(ctx, stateDir, maxDepth) {
    let active = true;
    const check = (parent) => {
        if (!active)
            return;
        const target = resolveMemberLabel(ctx, stateDir, parent);
        if (target === undefined)
            return;
        if (target.member === undefined || target.member.status === 'removed' || target.member.stopping === true || target.halted) {
            throw new Error('AgentTeams member is no longer admitting delegated work');
        }
        if (target.relativeDepth > maxDepth) {
            throw new Error(`AgentTeams member delegation limit (${maxDepth}) reached; report to the captain instead of spawning another agent`);
        }
    };
    // The Host rejection is authoritative: it carries the exact attempted/max
    // depth, including a delegation tool that declares its own maxDepth. Only a
    // depth refusal for an AgentTeams member (or its descendant) is rewritten;
    // non-AgentTeams sessions, captains, and non-depth failures stay untouched.
    const onError = (error, parent) => {
        if (!active)
            return error;
        if (!isHostDepthRefusal(error))
            return error;
        let target;
        try {
            target = resolveMemberLabel(ctx, stateDir, parent);
        }
        catch {
            // A second state-read failure must not replace the host refusal.
            return error;
        }
        if (target === undefined)
            return error;
        return explainDelegationRefusal(error, target.memberName);
    };
    guardSubagentCreation(ctx, check, onError);
    ctx.effect(() => () => { active = false; }, 'agent-teams: delegation guard lifetime');
}
/**
 * Snapshot the real driver activity for durable member ids.
 *
 * The team record is the membership authority, so this path intentionally no
 * longer depends on `listChildren()`'s versioned projection shape. Harness
 * rc.8 changed those rows to branded `SessionId` values plus residency-only
 * `activity`; neither is needed to answer whether the live Agent driver is
 * running, idle, or absent/ready.
 * @param ctx - the plugin context (injects `agents`).
 * @param memberIds - child ids restored from the durable team record.
 * @returns child id → live activity.
 */
export function memberActivity(ctx, memberIds) {
    const activity = new Map();
    for (const id of memberIds) {
        if (id === '')
            continue;
        const live = ctx.agents.get(brandedSessionId(id));
        activity.set(id, live === undefined ? 'ready' : live.status);
    }
    return activity;
}
const captainLegacySelectionBridges = new WeakMap();
function latestModelSelectionEventIndex(agent) {
    if (agent.session === undefined)
        return -1;
    try {
        const latest = findOwnSessionEvent(agent.session, entry => entry.type === 'model/selection', { order: 'newest' });
        if (latest !== undefined && typeof latest.seq === 'number')
            return latest.seq;
    }
    catch {
        // Fall back to legacy array inspection in minimal test mocks.
    }
    const events = agent.session?.events;
    if (!Array.isArray(events))
        return -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type === 'model/selection')
            return i;
    }
    return -1;
}
function isBridgeSelectionLatest(agent, bridge) {
    const latestIndex = latestModelSelectionEventIndex(agent);
    return latestIndex <= bridge.eventIndex;
}
/** Current effective model route of a live captain session (read-only). */
export function currentCaptainModelRoute(captain) {
    if (captain === undefined)
        return undefined;
    const modelApi = captain.model;
    const current = typeof modelApi?.current === 'function' ? modelApi.current() : undefined;
    const bridge = captainLegacySelectionBridges.get(captain);
    const bridged = bridge !== undefined && isBridgeSelectionLatest(captain, bridge) ? bridge.selection : undefined;
    const logged = ownLatestModelSelection(captain);
    const header = typeof captain.session?.requestHeader === 'function'
        ? captain.session.requestHeader()?.config
        : undefined;
    const provider = current?.provider ?? bridged?.provider ?? logged?.provider ?? header?.provider ?? captain.options?.provider;
    const model = current?.model ?? bridged?.model ?? logged?.model ?? header?.model ?? captain.options?.model;
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '')
        return undefined;
    const rawEffort = current !== undefined
        ? current.reasoningEffort
        : bridged !== undefined
            ? bridged.reasoningEffort
            : logged !== undefined
                ? logged.reasoningEffort
                : header?.reasoningEffort;
    const reasoningEffort = typeof rawEffort === 'string' && rawEffort.trim() !== '' ? rawEffort.trim() : undefined;
    return {
        provider,
        model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
    };
}
/**
 * Inspect a cold (unattached) captain session's latest model route without
 * waking its agent, using `sessionController.inspect()` when available.
 */
export async function inspectColdCaptainModelRoute(ctx, captainSessionId) {
    if (captainSessionId === '')
        return undefined;
    const get = typeof ctx.get === 'function'
        ? (key) => {
            try {
                return ctx.get(key);
            }
            catch {
                return undefined;
            }
        }
        : () => undefined;
    const controller = get('sessionController');
    if (typeof controller?.inspect !== 'function')
        return undefined;
    try {
        const inspected = await controller.inspect(brandedSessionId(captainSessionId));
        const events = inspected?.events;
        if (!Array.isArray(events))
            return undefined;
        let fallbackHeader;
        for (let i = events.length - 1; i >= 0; i -= 1) {
            const event = events[i];
            if (event?.type === 'model/selection') {
                const parsed = parseModelSelectionEvent(event);
                if (parsed?.provider && parsed.model) {
                    return {
                        provider: parsed.provider,
                        model: parsed.model,
                        ...parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort },
                    };
                }
            }
            else if (fallbackHeader === undefined && event?.type === 'request/header') {
                const cfg = event.data?.config;
                const provider = typeof cfg?.['provider'] === 'string' ? cfg['provider'] : '';
                const model = typeof cfg?.['model'] === 'string' ? cfg['model'] : '';
                const effort = typeof cfg?.['reasoningEffort'] === 'string' && cfg['reasoningEffort'].trim() !== ''
                    ? cfg['reasoningEffort'].trim()
                    : undefined;
                if (provider !== '' && model !== '') {
                    fallbackHeader = { provider, model, ...effort === undefined ? {} : { reasoningEffort: effort } };
                }
            }
        }
        return fallbackHeader;
    }
    catch {
        return undefined;
    }
}
/** Validate a switch target against the host LLM registry before mutating anything. */
export async function resolveModelSwitchTarget(ctx, request, signal) {
    const provider = request.provider.trim();
    const model = request.model.trim();
    if (provider === '' || model === '') {
        throw new Error('provider and model must be non-empty strings');
    }
    const rawEffort = typeof request.reasoningEffort === 'string' ? request.reasoningEffort.trim() : '';
    const effort = rawEffort === '' || rawEffort === 'default' ? undefined : ReasoningEffortId(rawEffort);
    let resolved;
    try {
        resolved = await ctx.llm.resolveCallConfig({
            provider,
            model,
            ...effort === undefined ? {} : { reasoningEffort: effort },
        }, signal);
    }
    catch (error) {
        throw new Error(describeMemberRouteFailure(provider, model, error), { cause: error });
    }
    await validateMemberLlmSelections(ctx, [{
            provider: resolved.provider,
            model: resolved.model,
            ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: String(resolved.reasoningEffort) },
        }], signal);
    return {
        provider: resolved.provider,
        model: resolved.model,
        ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: String(resolved.reasoningEffort) },
    };
}
/**
 * Switch one team member's active model route and reasoning effort cleanly.
 *
 * - Unspawned members (`member.id === ''`) update their primary `provider`/`model`/`reasoningEffort`.
 * - Spawned members keep primary `provider`/`model` immutable (preserving cold-resume
 *   descriptor/initial-selection invariants) and write `activeProvider`/`activeModel`/
 *   `activeReasoningEffort`/`routeSource: 'manual'`.
 * - On Harness 0.2.3-alpha.2+, delegates durable child persistence to official
 *   `ctx.subagents.selectModel()` (handles both resident & cold continuable children
 *   without touching `agentDefaultModel`); on <=0.2.2 updates resident `selectionRef`/
 *   `nativeModel` and flushes the session.
 */
export async function applyMemberModelSwitch(ctx, selections, captain, member, target, signal) {
    const nextSelection = {
        provider: target.provider,
        model: target.model,
        ...target.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(target.reasoningEffort) },
    };
    if (member.id === '') {
        member.provider = target.provider;
        member.model = target.model;
        member.reasoningEffort = target.reasoningEffort;
        delete member.activeProvider;
        delete member.activeModel;
        delete member.activeReasoningEffort;
        delete member.routeSource;
        delete member.fallbackActive;
        return target;
    }
    const authority = captain !== undefined
        ? { kind: 'ancestor', agent: captain }
        : { kind: 'user' };
    const runNativeSelect = () => selectSubagentModel(ctx.subagents, brandedSessionId(member.id), nextSelection, authority, signal);
    const nativeResult = selections.withMaintenance
        ? await selections.withMaintenance(member.id, runNativeSelect)
        : await runNativeSelect();
    if (!nativeResult.supported) {
        // Harness <= 0.2.2: update resident controller immediately if live; cold
        // members will apply `activeProvider`/`activeModel`/`activeReasoningEffort`
        // in `installMemberSelectionRuntime()` upon their next cold resume.
        selections.applyLiveModel?.(member.id, nextSelection);
        const live = ctx.agents.get(brandedSessionId(member.id));
        if (live !== undefined) {
            const liveModel = live.model;
            if (typeof liveModel?.select === 'function')
                liveModel.select(nextSelection);
            await flushAgentSession(ctx, live.session);
        }
    }
    member.activeProvider = target.provider;
    member.activeModel = target.model;
    if (target.reasoningEffort !== undefined)
        member.activeReasoningEffort = target.reasoningEffort;
    else
        delete member.activeReasoningEffort;
    member.routeSource = 'manual';
    member.activeModelSwitchedAt = Date.now();
    member.fallbackActive = false;
    delete member.lastError;
    return target;
}
/**
 * Switch the captain session's model route without mutating `agentDefaultModel`.
 *
 * - Harness 0.2.3+: uses native `captain.model.select()` + `sessions.flush()`.
 * - Harness <=0.2.2: appends a durable `model/selection` session event and
 *   installs a prepended scoped selection bridge on `captain.ctx` that yields
 *   automatically if a newer composer `model/selection` event is later recorded.
 */
export async function applyCaptainModelSwitch(ctx, captain, target) {
    const nextSelection = {
        provider: target.provider,
        model: target.model,
        ...target.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(target.reasoningEffort) },
    };
    const modelApi = captain.model;
    if (typeof modelApi?.select === 'function') {
        modelApi.select(nextSelection);
        await flushAgentSession(ctx, captain.session);
        return target;
    }
    // Harness <=0.2.2 fallback: persist durable `model/selection` and wire a
    // session-only scoped waterfall bridge without mutating `agentDefaultModel`.
    const captainCtx = captain.ctx;
    if (captainCtx === undefined || typeof captainCtx.on !== 'function') {
        throw new Error('This Harness version does not support session-only captain model switching; change the captain model from its conversation composer.');
    }
    const sessionAppender = captain.session;
    if (typeof sessionAppender?.append === 'function') {
        sessionAppender.append('model/selection', nextSelection);
    }
    const eventIndex = latestModelSelectionEventIndex(captain);
    let bridge = captainLegacySelectionBridges.get(captain);
    if (bridge === undefined) {
        bridge = { selection: nextSelection, eventIndex };
        captainLegacySelectionBridges.set(captain, bridge);
        const activeBridge = bridge;
        captainCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
            const selected = isBridgeSelectionLatest(captain, activeBridge) ? activeBridge.selection : undefined;
            const assembled = await next();
            activeBridge.assembled = selected;
            if (selected === undefined)
                return assembled;
            return {
                ...assembled,
                variables: {
                    ...assembled.variables,
                    provider: selected.provider,
                    model: selected.model,
                },
            };
        }, { prepend: true });
        captainCtx.on('agent/request', async (_payload, next) => {
            const resolved = await next();
            const selected = activeBridge.assembled ?? (isBridgeSelectionLatest(captain, activeBridge) ? activeBridge.selection : undefined);
            if (selected === undefined)
                return resolved;
            const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved;
            return {
                ...withoutInheritedEffort,
                provider: selected.provider,
                model: selected.model,
                ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort },
            };
        }, { prepend: true });
        captainCtx.on('agent/pre-step', async ({ agent, messages, signal, step }, next) => {
            const decision = await next();
            if (decision.kind === 'reject' || signal.aborted)
                return decision;
            if (decision.messages.length === 0 && (step === 1 || messages.length > 0))
                return decision;
            const selected = activeBridge.assembled ?? (isBridgeSelectionLatest(captain, activeBridge) ? activeBridge.selection : undefined);
            const previous = agent.session.requestHeader()?.config;
            if (selected === undefined || previous === undefined
                || (selected.provider === previous.provider && selected.model === previous.model)) {
                return decision;
            }
            if (decision.messages.some(msg => msg.source?.kind === 'model-selection')) {
                return decision;
            }
            const from = previous.provider === selected.provider ? previous.model : `${previous.provider}/${previous.model}`;
            const to = selected.provider === previous.provider ? selected.model : `${selected.provider}/${selected.model}`;
            return {
                ...decision,
                messages: [
                    ...decision.messages,
                    createUserMessage({
                        content: [{ type: 'text', text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]` }],
                        source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(agent)),
                    }),
                ],
            };
        }, { prepend: true });
    }
    else {
        bridge.selection = nextSelection;
        bridge.eventIndex = eventIndex;
    }
    await flushAgentSession(ctx, captain.session);
    return target;
}
/**
 * Build a session-independent model catalog from the host's ModelController
 * (0.2.3+), SessionController (0.2.2), or direct `ctx.llm` providers.
 */
export async function listHostModelCatalog(ctx, signal) {
    const get = typeof ctx.get === 'function'
        ? (key) => ctx.get(key)
        : () => undefined;
    const modelController = get('modelController');
    if (typeof modelController?.catalog === 'function') {
        try {
            const result = await modelController.catalog(signal);
            if (result !== undefined && Array.isArray(result.groups))
                return result;
        }
        catch { /* fall through */ }
    }
    const sessionController = get('sessionController');
    if (typeof sessionController?.modelCatalog === 'function') {
        try {
            const result = await sessionController.modelCatalog(signal);
            if (result !== undefined && Array.isArray(result.groups))
                return result;
        }
        catch { /* fall through */ }
    }
    const groups = [];
    const failures = [];
    const listProviders = ctx.llm.listProviders;
    if (typeof listProviders !== 'function')
        return { groups, failures };
    const resolveModelInfo = ctx.llm.resolveModelInfo;
    for (const provider of listProviders.call(ctx.llm)) {
        if (signal?.aborted === true)
            break;
        try {
            const rawModels = await ctx.llm.listModels(provider.id);
            const models = [];
            for (const candidate of rawModels) {
                let reasoning;
                if (typeof resolveModelInfo === 'function') {
                    try {
                        const info = await resolveModelInfo.call(ctx.llm, provider.id, candidate.id, signal);
                        if (info?.reasoning?.efforts && info.reasoning.efforts.length > 0) {
                            reasoning = {
                                efforts: info.reasoning.efforts.map(e => ({
                                    id: String(e.id),
                                    name: e.name ?? String(e.id),
                                    ...e.description === undefined ? {} : { description: e.description },
                                })),
                                ...info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: String(info.reasoning.defaultEffort) },
                            };
                        }
                    }
                    catch { /* metadata optional */ }
                }
                models.push({
                    id: candidate.id,
                    name: candidate.name ?? candidate.id,
                    ...candidate.description === undefined
                        ? {}
                        : { description: candidate.description },
                    ...reasoning === undefined ? {} : { reasoning },
                });
            }
            if (models.length > 0) {
                groups.push({
                    id: provider.id,
                    name: provider.name ?? provider.id,
                    models,
                });
            }
        }
        catch (error) {
            failures.push({ provider: provider.id, message: error instanceof Error ? error.message : String(error) });
        }
    }
    return { groups, failures };
}
