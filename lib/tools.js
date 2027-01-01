import { drainMemberChildren } from "./harness-compat.js";
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { appendTeamEvent as appendHostTeamEvent, captainSessionOf } from "./events.js";
import { setTeamEventTap } from "./events.js";
import { RuntimeObservability } from "./runtime-observability.js";
import { ControlCenter } from "./control-center.js";
import { MemberFallbackPolicyService } from "./fallback-policy.js";
import { workspaceStateRoots } from "./workspace-roots.js";
import { amendTaskContract, acknowledgeMailbox, markMailboxDelivered, discardMailboxMessages, effectiveRuntimeControl, appendMailbox, archiveTeamDir, beginTaskAttempt, CAPTAIN_KEY, HANDOFF_PROGRESS_LIMIT, createMessage, createTeamDir, findTeamByCaptain, findTeamByParticipant, cancelUnfinishedTask, initialRunningRuntimeControl, invalidateTaskAttempt, isMemberAdmitted, isTeamPaused, PROCESS_RUNTIME_OWNER_ID, readUnreadMailbox, readMailbox, recordRetiredMemberIds, releaseMailboxDelivery, readTeam, sanitizeKey, transitionError, unsatisfiedDependencies, withTeamLock, writeTeam, validateCreateTask, evaluateQualityCompletion, planQualityFollowUp, resumeTeamState, reviewAssigneeError, buildCoverageMatrix, canDeclareDelivery, describeQualityLoop, sanitizeReviewAcceptance, sanitizeReviewObjective, isValidFindingLine, normalizeBlankOptionalTaskFields, taskKindOf, } from "./state.js";
import { appendTaskEvidence } from "./quality-gates.js";
import { artifactDrift, bindReviewToRevision, isQualityKind, verdictScopePatterns, } from "./quality-gates.js";
import { workspaceAuditor } from "./workspace-audit-service.js";
import { readArtifactScope, snapshotWorkspacePaths, workspacePathExists } from "./artifacts.js";
import { agentTeamsSource, isOfficialAgentTeamEnabled, observedSessionFormatVersion, restrictableToolNames } from "./harness-compat.js";
import { compactTeamSession, pauseTeamWork, resumeTeamWork, RuntimeControlError, sendDirectTeamMessage, switchTeamModels, } from "./runtime-control.js";
import { memberSpawnRelaxableAllow, memberSpawnRelaxableDeny, optionalToolPolicy, resolveMemberToolFilter, resolveRoleToolPolicy, withRoleToolPolicyPresets } from "./tool-policies.js";
import { deliverToMember, effectiveMemberRoute, installRetiredMemberGuard, installMemberSelectionRuntime, installMemberDelegationGuard, memberActivity, resolveMemberLlmSelection, spawnMember, steerCaptainReport, validateMemberLlmSelections, normalizeMemberFallbackChain, } from "./members.js";
import { TERMINAL_TASK_STATUSES } from "./types.js";
import { collectCompletedDependencyOutputs, formatDependencyOutputs, installTeamScheduler } from "./scheduler.js";
import { resolveMaxConcurrentTasks, resolveTaskRetryPolicy } from "./reliability.js";
import { installMailboxAdmission, isCurrentMail, mailboxContent, mailboxPrompt, readCurrentMailboxLocked } from "./mailbox.js";
import { resolveTeamProfile } from "./profiles.js";
import { createTemplate, deleteTemplate, getTemplate, listTemplates, snapshotTeamDefinition, templateToProfileConfig, updateTemplate, TeamTemplateError, } from "./team-templates.js";
import { buildAgentControlSnapshot, retryTeamMember, retryTeamTask, stopTeamMember, } from "./agent-controls.js";
import { forkLineageNote, leadIdentityOfAsync, nearestLiveLead, sessionLeadsTeamAsync } from "./lineage.js";
import { installTeamSecurity, parseTeamSecurityConfig } from "./team-security.js";
import { readSessionTelemetry } from "./telemetry.js";
import { installRecoveryRuntime } from "./recovery-hooks.js";
import { canonicalTeamWorkspace } from "./workspace-identity.js";
import { applySupervisionMutation, beginPauseMember, finalizePauseMember, finalizeReassignTask, getSupervisionSnapshot, isMemberSupervisionPaused, prepareReassignTask, recordSupervisionMessageAudit, } from "./human-supervision.js";
import { registerSurfaceTools } from "./surface-tools.js";
import { createRuntimeOperations, } from "./runtime-operations.js";
export { steerCaptainReport } from "./members.js";
/** The caller agent, or a loud failure for non-agent callers. */
function requireCaptain(exec) {
    if (!exec.agent) {
        throw new Error('agent_teams tools require a calling agent (exec.agent was undefined)');
    }
    return exec.agent;
}
/** The captain's workspace directory (team state root parent). */
function workspaceOf(agent) {
    // An isolated member executes with its worktree as cwd; team state and tools still belong to the primary workspace recorded in its durable binding.
    return canonicalTeamWorkspace(agent.session.header.cwd ?? process.cwd());
}
/** Resolved absolute state root. */
function stateRootOf(workspace, config) {
    return join(workspace, config.stateDir);
}
/** Process-local lock key scoped by workspace state root and team id. */
function teamLockKey(stateRoot, teamId) {
    return `team:${stateRoot}:${teamId}`;
}
/**
 * Bind a closing verdict to the revision it judged, using the snapshot taken
 * when its attempt started (if any) to notice that the workspace changed while
 * the gate was being formed. A verdict that ran over a moving workspace binds
 * the drift explicitly instead of claiming the current bytes.
 */
function bindClosingVerdict(workspace, team, task) {
    if (task.status !== 'completed')
        return;
    const kind = taskKindOf(task);
    if (kind !== 'review' && kind !== 'requirements' && kind !== 'verification')
        return;
    if ((kind === 'review' || kind === 'requirements') && task.verdict !== 'pass')
        return;
    const scope = verdictScopePatterns(team, task);
    if (scope.length === 0)
        return;
    const read = readArtifactScope(workspace, scope);
    const duringDrift = task.verdictStartSnapshot === undefined
        ? []
        : artifactDrift(task.verdictStartSnapshot.artifacts, read.artifacts);
    const bound = bindReviewToRevision(team, task, {
        artifacts: read.artifacts,
        gaps: read.gaps,
        scope,
        duringDrift,
    });
    task.reviewedTaskId = bound.reviewedTaskId;
    task.reviewedAttempt = bound.reviewedAttempt;
    task.reviewedArtifacts = bound.reviewedArtifacts;
    task.reviewedGaps = bound.reviewedGaps;
    task.reviewedScope = bound.reviewedScope;
    task.reviewedDuringDrift = bound.reviewedDuringDrift;
    task.verdictStartSnapshot = undefined;
}
/** Process-local lock key enforcing one active team per captain session. */
function captainLockKey(stateRoot, captainId) {
    return `captain:${stateRoot}:${captainId}`;
}
/** The team this captain currently leads, or a loud failure. */
async function requireCaptainTeam(ctx, workspace, config, captain) {
    const team = await findTeamByCaptain(stateRootOf(workspace, config), captain.id, await leadIdentityOfAsync(ctx, captain.session));
    if (team === undefined) {
        throw new Error(`you are not leading any team yet — call agent_teams_create first${forkLineageNote(captain.session)}`);
    }
    return team;
}
/** The team this captain or active member currently participates in. */
async function requireParticipantTeam(ctx, workspace, config, caller) {
    const team = await findTeamByParticipant(stateRootOf(workspace, config), caller.id, await leadIdentityOfAsync(ctx, caller.session));
    if (team === undefined) {
        throw new Error(`you do not lead or belong to any active team yet${forkLineageNote(caller.session)}`);
    }
    return team;
}
/** Re-derive a caller's role from fresh state while holding the team lock. */
async function participantIdentityOf(ctx, team, agentId) {
    if (await sessionLeadsTeamAsync(ctx, team, agentId))
        return { kind: 'captain', name: CAPTAIN_KEY };
    const member = team.members.find((candidate) => candidate.id === agentId && candidate.status !== 'removed');
    return member === undefined ? undefined : { kind: 'member', name: member.name };
}
/** Fresh state for a team that still exists; never falls back to stale lookup data. */
async function requireFreshTeam(stateRoot, teamId) {
    const fresh = await readTeam(stateRoot, teamId);
    if (fresh === undefined)
        throw new Error(`team "${teamId}" is no longer active`);
    return fresh;
}
/** Fresh state with captain authorization rechecked inside the lock. */
async function requireFreshCaptainTeam(ctx, stateRoot, teamId, captainId) {
    const fresh = await requireFreshTeam(stateRoot, teamId);
    if (!(await sessionLeadsTeamAsync(ctx, fresh, captainId))) {
        throw new Error(`only the captain of team "${fresh.name}" (session ${fresh.captainSessionId}) or one of its fork descendants may perform this operation`);
    }
    return fresh;
}
/** Fresh state and caller identity rechecked inside the lock. */
async function requireFreshParticipant(ctx, stateRoot, teamId, callerId) {
    const fresh = await requireFreshTeam(stateRoot, teamId);
    const identity = await participantIdentityOf(ctx, fresh, callerId);
    if (identity === undefined)
        throw new Error(`you are no longer an active participant in team "${fresh.name}"`);
    return { team: fresh, identity };
}
/** Look up one live (non-removed) member by display name. */
function requireMember(team, name) {
    const member = team.members.find((candidate) => candidate.name === name && candidate.status !== 'removed');
    if (member === undefined) {
        throw new Error(`no active member named "${name}" in team "${team.name}"`);
    }
    return member;
}
/** Look up one task by id. */
function requireTask(team, taskId) {
    const task = team.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined) {
        throw new Error(`no task "${taskId}" in team "${team.name}" — use agent_teams_status to list tasks`);
    }
    return task;
}
function requireStagedTeam(team) {
    if (team.phase !== 'staged') {
        throw new Error(`team "${team.name}" is already running; its plan can no longer be edited`);
    }
    if (team.halted === true)
        throw new Error(`team "${team.name}" is halted, not awaiting plan approval`);
}
function trimmedOptional(value) {
    const trimmed = value?.trim();
    return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}
/**
 * Read the legacy `assignee` argument a gateway or an older caller may still
 * send after the parameter was removed from the published schema. Blank values
 * count as omitted, exactly as before, so a materialized empty string stays a
 * no-op instead of an error.
 * @param args - raw tool arguments, whose declared type no longer names it.
 * @returns the trimmed legacy value, or undefined when absent/blank.
 */
function legacyClaimAssignee(args) {
    const raw = args?.assignee;
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}
/** Whether one materialized plan member carries no roster content at all. */
function isEmptyPlanMember(member) {
    if (member === undefined || member === null)
        return true;
    if (typeof member !== 'object')
        return typeof member === 'string' && member.trim() === '';
    return Object.values(member).every(value => value === undefined || value === null || (typeof value === 'string' && value.trim() === ''));
}
/**
 * Some model gateways materialize optional object parameters instead of
 * omitting them: a call that only passed `profile` arrives carrying
 * `plan: { members: [], tasks: [] }`, or one placeholder member whose every
 * field is blank (issue #234). Such a plan carries no roster, so it must count
 * as an omitted plan — the same invariant issue #99 established for a blank
 * `profile` string (a materialized blank equals "not provided").
 * @param plan - the materialized inline plan argument.
 * @returns whether the plan carries no member content and no task at all.
 */
function isEmptyInlinePlan(plan) {
    const members = plan.members;
    const tasks = plan.tasks;
    const emptyMembers = !Array.isArray(members) || members.length === 0 || members.every(member => isEmptyPlanMember(member));
    const emptyTasks = !Array.isArray(tasks) || tasks.length === 0;
    return emptyMembers && emptyTasks;
}
/**
 * Resolve one member's selected tool policy into the persisted policy id and
 * the immutable effective filter (#59).
 *
 * An unknown id fails here — before the member is written and before any child
 * is created — so a typo can never persist a half-configured member or leave a
 * resumable orphan behind. The same resolver serves add_member, inline plans,
 * profiles and staged updates. An explicit policy id (owner-declared or a
 * built-in preset id) always wins; otherwise an exact canonical role name
 * (reviewer/tester/coder, case-insensitive) selects its built-in preset. An
 * unrecognised role without an id keeps the legacy unfiltered shape `{}`.
 * @param config - resolved plugin config (effective policy catalog + depth cap).
 * @param captain - the live captain, whose registry view names the host tools.
 * @param policyId - the explicit policy id, or undefined to use the role default.
 * @param role - the member's role, used only when no explicit id is selected.
 * @returns the member fields to persist (`toolPolicy` + `toolFilter`), or `{}`.
 */
function memberToolSelection(config, captain, policyId, role) {
    const selected = resolveRoleToolPolicy(config.toolPolicies, policyId, role);
    if (selected === undefined)
        return {};
    return {
        toolPolicy: selected.id,
        toolFilter: resolveMemberToolFilter(selected.policy, {
            maxDepth: config.memberMaxDepth,
            knownTools: restrictableToolNames(captain),
        }),
    };
}
/**
 * Deny names the lenient spawn retry may drop for one member.
 *
 * A member without a policy keeps the built-in #163/#164 recovery path. A
 * policy member may only relax built-in entries the owner did not declare
 * itself (`memberSpawnRelaxableDeny`), and a selected policy id this
 * deployment no longer declares relaxes nothing: the member then fails loud
 * instead of spawning under a different filter.
 * @param config - resolved plugin config.
 * @param member - the member being spawned.
 * @returns the relaxable deny names, or undefined for the legacy default.
 */
function memberRelaxableDeny(config, member) {
    if (member.toolPolicy === undefined)
        return undefined;
    return memberSpawnRelaxableDeny(optionalToolPolicy(config.toolPolicies, member.toolPolicy), true);
}
/** Optional built-in preset allow names the lenient spawn retry may drop. */
function memberRelaxableAllow(config, member) {
    if (member.toolPolicy === undefined)
        return undefined;
    return memberSpawnRelaxableAllow(config.toolPolicies, member.toolPolicy);
}
/** Validate references and cycles before a staged graph can be saved or run. */
function validateStagedGraph(team, requireRunnable) {
    const members = team.members.filter((member) => member.status !== 'removed');
    if (requireRunnable && members.length === 0)
        throw new Error('add at least one member before approving the plan');
    if (requireRunnable && team.tasks.length === 0)
        throw new Error('add at least one task before approving the plan');
    const memberNames = new Set(members.map((member) => member.name));
    const taskIds = new Set(team.tasks.map((task) => task.id));
    for (const task of team.tasks) {
        if (task.subject.trim() === '')
            throw new Error(`task "${task.id}" must have a subject`);
        if (task.assignee !== undefined && task.assignee !== CAPTAIN_KEY && !memberNames.has(task.assignee)) {
            throw new Error(`task "${task.id}" assignee "${task.assignee}" is not an active member`);
        }
        if (task.kind === 'review' && !TERMINAL_TASK_STATUSES.includes(task.status)) {
            const reviewError = reviewAssigneeError(team.tasks, task.reviewedTaskId, task.assignee);
            if (reviewError !== undefined)
                throw new Error(reviewError);
        }
        for (const dependency of task.dependencies) {
            if (dependency === task.id)
                throw new Error(`task "${task.id}" cannot depend on itself`);
            if (!taskIds.has(dependency))
                throw new Error(`task "${task.id}" depends on unknown task "${dependency}"`);
        }
    }
    const visiting = new Set();
    const visited = new Set();
    const byId = new Map(team.tasks.map((task) => [task.id, task]));
    const visit = (taskId) => {
        if (visiting.has(taskId))
            throw new Error(`task dependency graph contains a cycle at "${taskId}"`);
        if (visited.has(taskId))
            return;
        visiting.add(taskId);
        for (const dependency of byId.get(taskId)?.dependencies ?? [])
            visit(dependency);
        visiting.delete(taskId);
        visited.add(taskId);
    };
    for (const task of team.tasks)
        visit(task.id);
}
function memberOpenTask(team, memberName, exceptTaskId) {
    return team.tasks.find(task => task.id !== exceptTaskId
        && task.assignee === memberName
        && (task.status === 'claimed' || task.status === 'in_progress'));
}
function taskDetails(team, task) {
    return [task.subject, task.description ?? '',
        `Kind: ${task.kind ?? 'work'}`,
        `Objective: ${task.objective ?? ''}`,
        `In scope: ${(task.inScope ?? []).join(', ')}; Out of scope: ${(task.outOfScope ?? []).join(', ')}`,
        `Acceptance: ${(task.acceptance ?? []).join('; ')}`,
        `Verify: ${(task.verify ?? []).join('; ')}`,
        `Dependency results:\n${formatDependencyOutputs(collectCompletedDependencyOutputs(team.tasks, task.id))}`,
    ].join('\n');
}
/** Captain work is immediate, not a durable scheduler lane: allow one unfinished takeover at a time. */
function captainOpenTask(team, exceptTaskId) {
    return team.tasks.find(task => task.id !== exceptTaskId
        && task.assignee === CAPTAIN_KEY
        && !TERMINAL_TASK_STATUSES.includes(task.status));
}
/** Stop every currently-resident member activation for one halted team.
 *
 * Interrupt requests only cancel the member's current model turn and retain its
 * activation. Draining the selected direct children is the stronger lifecycle
 * boundary: it waits for the activation handles to release, so a child cannot
 * keep executing after the captain-chat Stop control has reported success.
 */
/**
 * The live Agent the host admits member operations from.
 *
 * Harness continuable delivery is authorized against the member's durable
 * direct parent (`subagents.authorizeLineage`), which is the session that
 * spawned it — the team's recorded captain. A captain acting from its own fork
 * therefore commands members *through* that session:
 *
 * - while the recorded captain is resident, its Agent is used directly;
 * - while it is cold, this resolves it through the public session controller
 *   (`workspaceRegistry.create` + `sessionController.create` with the existing
 *   session id — attach/resume only: no prompt, no model request, and the
 *   durable `captainSessionId` is never rewritten);
 * - when the composition exposes neither service, or the resume fails, the
 *   operation fails with an explicit bounded error instead of migrating team
 *   ownership to a session the host would reject at delivery time.
 *
 * @param ctx - the plugin context (injects `agents`).
 * @param team - current team state.
 * @param caller - the captain-side session performing the operation.
 * @returns the caller itself, or the live recorded captain session.
 */
async function memberOperationParent(ctx, team, caller) {
    if (caller.id === team.captainSessionId)
        return caller;
    const resident = ctx.agents.get(team.captainSessionId);
    if (resident !== undefined)
        return resident;
    const resumed = await resumeLeadAnchor(ctx, team, caller);
    if (resumed !== undefined)
        return resumed;
    throw new Error(`member operations require the live captain session ${team.captainSessionId} that owns team "${team.name}"; this session is its fork and ${resumeUnavailableReason(ctx, team)}`);
}
/**
 * Best-effort live anchor for scheduler calls: the recorded captain when
 * resident, the resumed one when this composition can attach it, and
 * `undefined` otherwise (the scheduler then keeps its existing
 * registry-only behavior). Never throws, so mutating tools stay usable on
 * compositions without a session controller.
 * @param ctx - the plugin context (injects `agents`).
 * @param team - the team whose recorded captain is the delivery parent.
 * @param caller - the captain-side session performing the operation.
 * @returns the anchor agent when one is live, else undefined.
 */
async function liveLeadAnchorAgent(ctx, team, caller) {
    if (caller.id === team.captainSessionId)
        return caller;
    const resident = ctx.agents.get(team.captainSessionId);
    if (resident !== undefined)
        return resident;
    return resumeLeadAnchor(ctx, team, caller);
}
/** Why the recorded captain could not be resumed, for one bounded error message. */
function resumeUnavailableReason(ctx, team) {
    const services = optionalTeamServices(ctx);
    const hasResolver = typeof services.controller?.resolveAgent === 'function'
        || typeof services.controller?.agents?.resolveAgent === 'function'
        || typeof services.controller?.commands?.resolveAgent === 'function';
    if (!hasResolver) {
        return 'this composition exposes no session controller to resume it, so add_member, member delivery and member drain are unavailable from the fork';
    }
    return `resuming it through the session controller failed (its workspace is "${team.name}"'s workspace)`;
}
/** Public optional services used only to attach the recorded captain session. */
function optionalTeamServices(ctx) {
    const get = ctx.get;
    if (typeof get !== 'function')
        return {};
    const read = (name) => {
        try {
            return get.call(ctx, name);
        }
        catch {
            return undefined;
        }
    };
    return {
        controller: read('sessionController'),
    };
}
/**
 * Attach an already-existing captain session through SessionController's
 * `resolveAgent` API (supported across DSH 0.2.1-rc.2, 0.2.2, and 0.2.3-alpha.4).
 * Never calls `controller.create()`, which only reuses blank sessions with zero
 * `turn/start` events and otherwise spawns an orphan empty session.
 */
async function resolveExistingCaptainAgent(ctx, captainSessionId, contextLabel) {
    const existing = ctx.agents.get(captainSessionId);
    if (existing !== undefined)
        return existing;
    const { controller } = optionalTeamServices(ctx);
    if (controller === undefined)
        return undefined;
    const sid = captainSessionId;
    try {
        let raw;
        if (typeof controller.resolveAgent === 'function') {
            raw = await controller.resolveAgent(sid);
        }
        else if (typeof controller.agents?.resolveAgent === 'function') {
            raw = await controller.agents.resolveAgent(sid);
        }
        else if (typeof controller.commands?.resolveAgent === 'function') {
            raw = await controller.commands.resolveAgent(sid);
        }
        else {
            return undefined;
        }
        const resident = ctx.agents.get(sid);
        if (resident !== undefined)
            return resident;
        if (typeof raw === 'object' && raw !== null) {
            if ('agent' in raw && typeof raw.agent === 'object' && raw.agent !== null) {
                return raw.agent;
            }
            if ('error' in raw && raw.error !== undefined) {
                const err = raw.error;
                ctx.logger.warn(`agent-teams: could not attach captain session ${captainSessionId}${contextLabel}: ${err instanceof Error ? err.message : String(err)}`);
                return undefined;
            }
            if ('id' in raw && raw.id === captainSessionId) {
                return raw;
            }
        }
        return ctx.agents.get(sid);
    }
    catch (error) {
        ctx.logger.warn(`agent-teams: could not attach captain session ${captainSessionId}${contextLabel}: ${String(error)}`);
        return undefined;
    }
}
/**
 * Attach the team's recorded captain session in this process without sending a
 * prompt or creating a new session, leaving every durable field untouched.
 * @returns the resumed Agent, or undefined when this composition cannot resume it.
 */
async function resumeLeadAnchor(ctx, team, _caller) {
    return resolveExistingCaptainAgent(ctx, team.captainSessionId, '');
}
async function stopTeamMemberActivations(ctx, captain, members, signal) {
    const memberIds = members.filter(member => member.id !== '').map(member => member.id);
    if (memberIds.length === 0)
        return;
    // Every supported exact host has targeted recursive drain. Unlike interrupt,
    // it closes admission and clears queued work before awaiting descendants.
    signal?.throwIfAborted();
    await drainMemberChildren(ctx.subagents, captain, memberIds);
}
/**
 * Subscribe the runtime observability surface to the plugin's root context.
 * Every listener is defensive: observability must never disturb the host's
 * model, tool or approval pipelines, and waterfalls always delegate to next().
 */
function installObservabilityHooks(ctx, observability) {
    const on = ctx.on;
    if (typeof on !== 'function')
        return;
    const listen = (name, listener) => {
        try {
            on.call(ctx, name, listener);
        }
        catch (error) {
            ctx.logger.warn(`agent-teams: could not subscribe to ${name} for observability: ${String(error)}`);
        }
    };
    listen('session/event', (session, event) => {
        try {
            const id = session?.id;
            if (typeof id === 'string' && id.length > 0 && event !== null && typeof event === 'object') {
                observability.handleSessionEvent(id, event);
            }
        }
        catch (error) {
            ctx.logger.debug('agent-teams observability: session event hook failed: ' + String(error));
        }
    });
    listen('agent/status', (payload) => {
        try {
            const record = payload;
            if (typeof record?.agent?.id === 'string' && typeof record.status === 'string') {
                observability.noteAgentStatus(record.agent.id, record.status);
            }
        }
        catch (error) {
            ctx.logger.debug('agent-teams observability: agent status hook failed: ' + String(error));
        }
    });
    const requestListener = (phase, payload, next) => {
        try {
            if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
                const record = payload;
                const agent = record['agent'];
                const id = typeof agent?.id === 'string' ? agent.id : typeof record['sessionId'] === 'string' ? record['sessionId'] : undefined;
                if (id !== undefined && id !== '')
                    observability.noteRequestError(id, record, phase);
            }
        }
        catch (error) {
            ctx.logger.debug('agent-teams observability: request hook failed: ' + String(error));
        }
        return typeof next === 'function' ? next() : undefined;
    };
    // Request hooks are waterfalls on supported hosts: observe, then delegate.
    listen('agent/request-error', (...args) => requestListener('request-error', args[0], args[1]));
    listen('agent/request-finish', (...args) => requestListener('request-finish', args[0], args[1]));
}
/**
 * Durable budget stop when no live captain agent is attached to the workspace:
 * persist the stop boundary first (same shape as haltTeamWork), then cancel any
 * still-live member activation. Never throws for a missing team.
 */
async function haltOfflineTeam(ctx, stateRoot, teamId) {
    const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
        const fresh = await readTeam(stateRoot, teamId);
        if (fresh === undefined)
            return { applied: false, detail: 'team_missing', memberIds: [] };
        if (fresh.halted === true)
            return { applied: true, detail: 'already_halted', memberIds: [] };
        for (const task of fresh.tasks) {
            if (TERMINAL_TASK_STATUSES.includes(task.status))
                continue;
            cancelUnfinishedTask(task, 'Stopped by an exhausted usage budget.');
        }
        for (const member of fresh.members) {
            if (member.status !== 'removed')
                member.status = 'idle';
        }
        fresh.halted = true;
        fresh.haltedAt = Date.now();
        await writeTeam(stateRoot, fresh);
        return {
            applied: true,
            detail: 'halted_offline',
            memberIds: fresh.members.filter(member => member.id !== '' && member.status !== 'removed').map(member => member.id),
        };
    });
    for (const sessionId of prepared.memberIds) {
        try {
            ctx.agents.get(sessionId)?.cancel({ kind: 'user' }, { keepInbox: true });
        }
        catch (error) {
            ctx.logger.warn('agent-teams: could not interrupt member ' + sessionId + ' during a budget stop: ' + String(error));
        }
    }
    return prepared;
}
export async function haltTeamWork(input) {
    const halted = await withTeamLock(teamLockKey(input.stateRoot, input.teamId), async () => {
        const fresh = await requireFreshCaptainTeam(input.ctx, input.stateRoot, input.teamId, input.captain.id);
        if (fresh.halted === true) {
            return {
                teamName: fresh.name,
                captainSessionId: fresh.captainSessionId,
                cancelledTasks: fresh.tasks.filter((task) => task.status === 'cancelled').length,
                alreadyHalted: true,
                members: fresh.members.filter((member) => member.id !== '' && member.status !== 'removed').map((member) => ({ ...member })),
            };
        }
        const now = Date.now();
        let cancelledTasks = 0;
        for (const task of fresh.tasks) {
            if (TERMINAL_TASK_STATUSES.includes(task.status))
                continue;
            cancelUnfinishedTask(task, 'Stopped from the captain chat.');
            cancelledTasks += 1;
        }
        for (const member of fresh.members) {
            if (member.status === 'removed')
                continue;
            member.status = 'idle';
        }
        fresh.halted = true;
        fresh.haltedAt = now;
        await writeTeam(input.stateRoot, fresh);
        appendHostTeamEvent(input.ctx, captainSessionOf(input.ctx, fresh.captainSessionId, input.captain.session), 'agent-teams/team-halted', {
            teamId: fresh.id,
            cancelledTasks,
        });
        return {
            teamName: fresh.name,
            captainSessionId: fresh.captainSessionId,
            cancelledTasks,
            alreadyHalted: false,
            members: fresh.members.filter((member) => member.id !== '' && member.status !== 'removed').map((member) => ({ ...member })),
        };
    });
    // Persist the stop boundary first, then abort the Captain before draining
    // children. Otherwise its current model turn can observe `halted`, call
    // resume, and race the still-running HTTP stop request.
    input.captain.cancel({ kind: 'user' }, { keepInbox: true });
    // Members are children of the recorded captain session, so the parent-bound
    // drain must run as that session when a fork requested the stop.
    const haltAnchor = input.captain.id === halted.captainSessionId
        ? input.captain
        : input.ctx.agents.get(halted.captainSessionId);
    if (haltAnchor === undefined) {
        input.ctx.logger.warn(`agent-teams: captain session ${halted.captainSessionId} is not live; member activations of "${halted.teamName}" were not drained from this session`);
    }
    else {
        await stopTeamMemberActivations(input.ctx, haltAnchor, halted.members, input.signal);
    }
    // Interrupting a child emits a trailing subagent-settled notification. That
    // notification can start a fresh Captain turn after the first cancellation,
    // so close the stop boundary again once every child activation has drained.
    // Queued user input is preserved both times; only runtime-generated work is
    // prevented from silently resuming the halted team.
    input.captain.cancel({ kind: 'user' }, { keepInbox: true });
    return {
        teamName: halted.teamName,
        captainSessionId: halted.captainSessionId,
        cancelledTasks: halted.cancelledTasks,
        alreadyHalted: halted.alreadyHalted,
    };
}
/** Web approval has no tool result in the captain's conversation. */
export function stagedPlanApprovedContext(teamName) {
    return [
        `The user approved the staged AgentTeams plan "${teamName}" from the pre-run review UI.`,
        'Approval has committed; the scheduler owns dispatch of the approved team. Do not approve again, recreate the roster, or send messages merely to start assigned tasks.',
        'Acknowledge the approval and handle any reports or user work already pending. Yield only when waiting for members is the remaining action. Their reports will wake you automatically; do not busy-poll status or keep a turn running just to wait.',
        'On a report, inspect the result and coordinate the next necessary action. If work has since been halted, respect that state and resume only on an explicit user request.',
    ].join('\n');
}
/** Context queued after the human rejects a staged plan. */
export function stagedPlanDiscardContext(teamName) {
    return [
        `The user discarded the staged AgentTeams plan "${teamName}" from the pre-run review UI.`,
        'That decision is final for this draft: it has been archived, no members were created, and no tasks may run.',
        'Do not call agent_teams_create, agent_teams_approve, or recreate a replacement team merely because the old team is no longer active.',
        'Wait for a later explicit user request. If the next user message is unrelated to AgentTeams, answer it normally and do not start a team.',
    ].join('\n');
}
/** Model-facing continuation that turns the review UI back into a conversation. */
export function stagedPlanFeedbackContext(teamName) {
    return [
        `The user selected "Return to chat and revise" for the staged AgentTeams plan "${teamName}".`,
        'The existing staged plan is still the only draft. Do not create a replacement team, approve it, spawn members, edit the plan, or start work in this turn.',
        'Ask the user one concise, concrete question about what they want changed, then stop and wait for their answer.',
        'After the user answers, revise this same staged roster and DAG with one atomic agent_teams_edit_plan call, summarize the changes, and ask the user to review the updated plan again.',
    ].join('\n');
}
/**
 * Register every `agent_teams_*` tool into the shared tools registry.
 * @param ctx - the plugin context (injects `tools`).
 * @param config - resolved tool config.
 */
export function registerAgentTeamsTools(ctx, config) {
    const retryPolicy = resolveTaskRetryPolicy({
        maxTaskRetries: config.maxTaskRetries,
        retryBaseDelayMs: config.retryBaseDelayMs,
        retryMaxDelayMs: config.retryMaxDelayMs,
    });
    const maxConcurrentTasks = resolveMaxConcurrentTasks(config.maxConcurrentTasks);
    // Normalize direct programmatic callers as well as the plugin mount: the
    // built-in role presets are always available, while an owner entry with the
    // same id keeps its original object identity (custom policies are never
    // eligible for lenient allow relaxation). Re-merging is idempotent.
    config = {
        ...config,
        profiles: config.profiles ?? {},
        toolPolicies: withRoleToolPolicyPresets(config.toolPolicies),
        maxTaskRetries: retryPolicy.maxRetries,
        retryBaseDelayMs: retryPolicy.baseDelayMs,
        retryMaxDelayMs: retryPolicy.maxDelayMs,
        maxConcurrentTasks,
    };
    // Own the lazy worker before any asynchronous tool/route callback can race
    // with unload. Late callbacks retain a closed service and fail safely.
    const auditor = workspaceAuditor(ctx);
    installRetiredMemberGuard(ctx, config.stateDir);
    installMemberDelegationGuard(ctx, config.stateDir, config.memberMaxDepth ?? 0);
    installMailboxAdmission(ctx, config.stateDir);
    const security = installTeamSecurity(ctx, parseTeamSecurityConfig(config.security), config.stateDir);
    // v0.4 runtime observability: correlated trace stream + durable team/project/day usage budgets.
    // Both surfaces stay inert unless config.observability enables them. The stop handler is attached through the runtime below.
    const observability = new RuntimeObservability(config.observability, {
        now: () => Date.now(),
        warn: message => ctx.logger.warn(message),
        listRoots: async () => {
            const roots = [];
            const seen = new Set();
            const add = (workspacePath) => {
                if (workspacePath === '')
                    return;
                const workspace = canonicalTeamWorkspace(workspacePath);
                const stateRoot = stateRootOf(workspace, config);
                if (seen.has(stateRoot) || !rootHasTeams(stateRoot))
                    return;
                seen.add(stateRoot);
                roots.push({ workspacePath: workspace, stateRoot });
            };
            try {
                const maybeGet = ctx.get;
                if (typeof maybeGet === 'function') {
                    const registry = (maybeGet.call(ctx, 'workspaceRegistry') ?? maybeGet.call(ctx, 'workspace'));
                    if (registry !== undefined && registry !== null) {
                        for (const root of workspaceStateRoots(registry, config.stateDir))
                            add(root.workspacePath);
                    }
                }
            }
            catch (error) {
                ctx.logger.warn('agent-teams observability: workspace discovery failed: ' + String(error));
            }
            try {
                for (const agent of ctx.agents.list()) {
                    const cwd = agent.session?.header?.cwd;
                    if (typeof cwd === 'string')
                        add(cwd);
                }
            }
            catch { /* live agent enumeration is best effort */ }
            return roots;
        },
        pauseTeam: async (context) => {
            if (budgetRuntime === undefined)
                return { applied: false, detail: 'runtime_not_ready' };
            const result = await budgetRuntime.pauseTeam({ workspace: context.workspacePath, teamId: context.teamId });
            return {
                applied: result.status === 'paused' || result.status === 'partial',
                detail: 'control_status=' + String(result.status),
            };
        },
        stopTeam: async (context) => {
            const team = await readTeam(context.stateRoot, context.teamId);
            if (team === undefined)
                return { applied: false, detail: 'team_missing' };
            if (team.halted === true)
                return { applied: true, detail: 'already_halted' };
            const captain = ctx.agents.get(team.captainSessionId);
            if (captain !== undefined) {
                const stopped = await haltTeamWork({ ctx, stateRoot: context.stateRoot, teamId: context.teamId, captain });
                return { applied: true, detail: stopped.alreadyHalted ? 'already_halted' : 'halted' };
            }
            const stopped = await haltOfflineTeam(ctx, context.stateRoot, context.teamId);
            return { applied: stopped.applied, ...stopped.detail === undefined ? {} : { detail: stopped.detail } };
        },
        downgradeModel: async (context) => {
            if (budgetRuntime === undefined)
                return { applied: false, detail: 'runtime_not_ready' };
            const team = await readTeam(context.stateRoot, context.teamId);
            if (team === undefined)
                return { applied: false, detail: 'team_missing' };
            if (team.halted === true)
                return { applied: false, detail: 'team_halted' };
            const control = effectiveRuntimeControl(team).status;
            // Model switching is a pause/resume control: only a durably paused team can be retargeted.
            if (control !== 'paused' && control !== 'partial')
                return { applied: false, detail: 'team_not_paused:' + control };
            const active = team.members.filter(member => member.status !== 'removed');
            if (active.length === 0)
                return { applied: false, detail: 'no_members' };
            // The ledger suggests a model id only. Resolve it against the host registry, preferring
            // each member's current provider and then the other providers this team already uses.
            const targets = [];
            const probed = new Map();
            for (const member of active) {
                const candidates = [];
                for (const candidate of [member.activeProvider, member.provider, ...active.flatMap(other => [other.activeProvider, other.provider])]) {
                    const provider = typeof candidate === 'string' ? candidate.trim() : '';
                    if (provider !== '' && !candidates.includes(provider))
                        candidates.push(provider);
                }
                let provider;
                for (const candidate of candidates) {
                    const key = candidate + '\u0000' + context.model;
                    if (!probed.has(key)) {
                        try {
                            const resolved = await ctx.llm.resolveCallConfig({ provider: candidate, model: context.model });
                            probed.set(key, typeof resolved.provider === 'string' && resolved.provider.trim() !== '' ? resolved.provider.trim() : candidate);
                        }
                        catch {
                            probed.set(key, null);
                        }
                    }
                    const resolvedProvider = probed.get(key);
                    if (typeof resolvedProvider === 'string') {
                        provider = resolvedProvider;
                        break;
                    }
                }
                if (provider === undefined)
                    return { applied: false, detail: 'downgrade_model_unavailable:' + context.model };
                targets.push({ memberName: member.name, provider, model: context.model });
            }
            try {
                const switched = await budgetRuntime.switchModels({ workspace: context.workspacePath, teamId: context.teamId, members: targets });
                return { applied: switched.ok === true, detail: 'downgraded_members=' + String(switched.members.length) };
            }
            catch (error) {
                return { applied: false, detail: error instanceof Error ? error.message.slice(0, 180) : 'switch_failed' };
            }
        },
        notify: (notice) => {
            ctx.logger.warn('agent-teams usage budget ' + notice.budgetState + ' [' + notice.scope + ':' + notice.scopeId + '] for team "' + notice.teamId + '": ' + notice.summary);
        },
    });
    /** True when a state root holds at least one team directory; avoids opening budget state in unrelated roots. */
    function rootHasTeams(stateRoot) {
        try {
            for (const entry of readdirSync(stateRoot, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                const name = entry.name;
                if (name.startsWith('.') || name === 'archive' || name === 'traces' || name === 'worktrees')
                    continue;
                if (existsSync(join(stateRoot, name, 'team.json')))
                    return true;
            }
        }
        catch { /* missing or unreadable state root */ }
        return false;
    }
    /**
     * Durable AgentTeams session event emitter (host append) mirrored into the
     * correlated trace stream. Only the compact transition payload is traced:
     * message bodies are never copied, and the trace store redacts metadata.
     */
    function appendTeamEvent(eventCtx, session, type, data) {
        appendHostTeamEvent(eventCtx, session, type, data);
    }
    installObservabilityHooks(ctx, observability);
    // v0.4 side-effect checkpointing: only managed write/edit/apply_patch calls of
    // team participants are journaled. Shell, network and MCP effects stay untracked.
    const recovery = installRecoveryRuntime(ctx, { stateDir: config.stateDir, ...(config.worktrees?.stateDir === undefined ? {} : { worktreeStateDir: config.worktrees.stateDir }) });
    // Every appendTeamEvent caller (tools, scheduler, runtime control, members) is mirrored here; message bodies are ignored by the mapper.
    ctx.effect(() => setTeamEventTap((type, data, cwd) => {
        try {
            observability.recordTeamEvent(type, data, { stateRoot: stateRootOf(canonicalTeamWorkspace(cwd ?? process.cwd()), config) });
        }
        catch (error) {
            ctx.logger.debug(`agent-teams: trace mirror failed for ${type}: ${String(error)}`);
        }
    }), 'agent-teams: observability team-event tap');
    // Operations own durable budget sidecars and selected-member worktrees. The stop handler is attached to the runtime below; only the governor's member-scoped actions reach it.
    let budgetRuntime;
    const operations = createRuntimeOperations(config, {
        readTokenTotals: async (memberId) => {
            const telemetry = await readSessionTelemetry(ctx, memberId, { allowCold: false });
            return telemetry?.tokenUsage;
        },
        stopMember: async (action, teamId, memberName, workspace) => {
            if (budgetRuntime === undefined)
                throw new Error('agent-teams runtime is not ready to enforce budgets');
            await budgetRuntime.stopMember({
                workspace, teamId, memberName, requestId: 'budget-stop:' + action.id,
                reason: 'Resource budget exhausted (' + action.reasons.join(', ') + '): ' + action.summary,
            });
        },
        warn: message => ctx.logger.warn(message),
        now: config.worktrees?.now ?? (() => Date.now()),
        onWorktreeCheckpoint: async (event) => {
            try {
                await recovery.recordGitCheckpointBoundary(event);
            }
            catch (error) {
                try {
                    ctx.logger.warn(`agent-teams: git checkpoint boundary was not recorded: ${String(error)}`);
                }
                catch { /* logging is best effort */ }
            }
        },
    });
    const inFlightResumes = new Map();
    const registerTeamTool = (definition) => {
        // Team calls resolve their own workspace. Harness 0.3 renamed environment to host.
        ctx.tools.register(Object.assign(definition, { environment: 'independent', host: 'independent' }));
    };
    const templateStoreOptions = () => ({
        ...config.templateStorePath === undefined ? {} : { path: config.templateStorePath },
        maxMembers: config.maxMembers,
    });
    /** Resolve the team this captain currently leads, optionally requiring it to be the named one. */
    const findCaptainTeamForTemplate = async (captain, teamId) => {
        const stateRoot = stateRootOf(workspaceOf(captain), config);
        const team = await findTeamByCaptain(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session));
        if (team === undefined)
            throw new Error('you are not leading a team in this workspace yet; stage or create a team before saving it as a template');
        if (team.id !== teamId && team.id !== sanitizeKey(teamId)) {
            throw new Error('team "' + teamId + '" is not the team you lead (current team: "' + team.id + '")');
        }
        return team;
    };
    const attachCaptainInWorkspace = async (workspace, team) => (resolveExistingCaptainAgent(ctx, team.captainSessionId, ` in "${workspace}"`));
    const scheduler = installTeamScheduler(ctx, {
        stateDir: config.stateDir, executionPrompt: config.executionPrompt, dispatch: dispatchMember, maxConcurrentTasks,
        onMemberStatus: ({ workspace, teamId, memberId, status }) => operations.onMemberStatus(workspace, teamId, memberId, status),
    });
    async function dispatchMember(captain, teamId, memberName, text, signal, mode, attemptId) {
        const createWorkspace = workspaceOf(captain);
        const root = stateRootOf(createWorkspace, config);
        // Record why a member never started. The scheduler treats a failed dispatch as
        // "not now" and retries, so without this the captain only ever sees an
        // unexplained `unspawned` member and no diagnostic reaches any surface.
        const recordSpawnError = async (reason) => {
            try {
                await withTeamLock(teamLockKey(root, teamId), async () => {
                    const fresh = await requireFreshCaptainTeam(ctx, root, teamId, captain.id);
                    const failed = fresh.members.find(item => item.name === memberName && item.status !== 'removed');
                    if (failed === undefined || failed.id !== '')
                        return;
                    failed.spawnError = reason;
                    await writeTeam(root, fresh);
                });
            }
            catch (error) {
                ctx.logger.warn(`agent-teams: could not record the member start failure for ${memberName}: ${String(error)}`);
            }
        };
        let orphan;
        try {
            return await withTeamLock(teamLockKey(root, teamId), async () => {
                const team = await readTeam(root, teamId);
                if (team === undefined || !(await sessionLeadsTeamAsync(ctx, team, captain.id)) || !isMemberAdmitted(team, memberName))
                    return false;
                const member = team.members.find(item => item.name === memberName && item.status !== 'removed');
                if (member === undefined || member.stopping === true || team.tasks.some(task => task.reassigning === true && task.assignee === memberName))
                    return false;
                if (attemptId !== undefined && !team.tasks.some(task => task.attemptId === attemptId && task.assignee === memberName && (task.status === 'claimed' || task.status === 'in_progress')))
                    return false;
                if (member.id !== '') {
                    // A repeated dispatch resumes the warm/cold child in its original cwd. Selected members must still have their durable ready worktree; never silently fall back to the primary checkout or provision a different directory for a running child.
                    const reused = await operations.ensureMemberWorktree(createWorkspace, team, member);
                    if (reused !== undefined) {
                        const live = ctx.agents.get(member.id);
                        const liveCwd = live?.session.header.cwd;
                        if (live !== undefined && liveCwd !== undefined) {
                            const { realpathSync } = await import('node:fs');
                            const normalize = (value) => { try {
                                return realpathSync.native(value);
                            }
                            catch {
                                return value;
                            } };
                            if (normalize(liveCwd) !== normalize(reused.record.path))
                                throw new Error('member ' + member.name + ' is live outside its provisioned worktree; retire it and dispatch a fresh member');
                        }
                    }
                    await operations.onMemberDispatch(createWorkspace, team.id, member, attemptId);
                    observability.recordRuntimeStatus({ stateRoot: root, teamId: team.id, action: 'member-dispatched', memberId: member.id, memberName: member.name, ...attemptId === undefined ? {} : { attemptId }, metadata: { mode } });
                    return deliverToMember(ctx, captain, member.id, text, signal, mode);
                }
                // Only selected members receive a plugin-owned worktree. The primary captain cwd is never changed.
                let isolation = await operations.ensureMemberWorktree(createWorkspace, team, member);
                const memberCwd = isolation?.record.path;
                const activeRoute = effectiveMemberRoute(member);
                const selection = await resolveMemberLlmSelection(ctx, captain, {
                    provider: activeRoute.provider || member.provider,
                    model: activeRoute.model || member.model,
                    reasoningEffort: activeRoute.reasoningEffort ?? member.reasoningEffort,
                    fallback: member.fallback,
                    ...member.fallbackChain === undefined || member.fallbackChain.length === 0 ? {} : { fallbackChain: member.fallbackChain },
                }, signal);
                await spawnMember(ctx, memberRuntime(config), memberSelections, selection, captain, team, member, config.stateDir, signal, text, member.toolFilter, memberRelaxableDeny(config, member), memberRelaxableAllow(config, member), (childId) => {
                    // Bind the durable member id to this root before the child's first
                    // model/tool step, then apply the configured host sandbox mode when
                    // the host exposes its sandbox-policy service. Audit hooks and the
                    // lazy pre-execute check cover a child that is not yet live here.
                    if (isolation !== undefined)
                        isolation = { record: isolation.record, binding: operations.bindChildMember(createWorkspace, isolation.binding, childId) };
                    security.bindTeam(root, team);
                    security.applyMemberSandbox(ctx.agents.get(childId));
                }, memberCwd);
                orphan = { ...member };
                delete member.spawnError;
                delete member.lastError;
                await writeTeam(root, team);
                await operations.onMemberSpawned(createWorkspace, team.id, member, attemptId);
                observability.recordRuntimeStatus({ stateRoot: root, teamId: team.id, action: 'member-spawned', memberId: member.id, memberName: member.name, ...attemptId === undefined ? {} : { attemptId }, metadata: { mode } });
                orphan = undefined;
                return true;
            });
        }
        catch (error) {
            if (orphan !== undefined) {
                await recordRetiredMemberIds(root, [orphan.id]);
                await stopTeamMemberActivations(ctx, captain, [orphan]);
            }
            // The stack carries the failing frame; the message alone rarely does.
            let reason = String(error);
            if (error instanceof Error && typeof error.stack === 'string' && error.stack !== '')
                reason = error.stack;
            ctx.logger.warn(`agent-teams: member dispatch failed for ${memberName}: ${String(error)}`);
            await recordSpawnError(reason);
            observability.recordRuntimeStatus({ stateRoot: root, teamId, action: 'member-dispatch', status: 'error', memberName, metadata: { outcome: 'failed' } });
            return false;
        }
    }
    const updatePlanBatch = async (captain, teamId, mutations, signal, allowPendingEdits = false) => {
        if (mutations.length === 0)
            throw new Error('at least one staged plan operation is required');
        const workspace = workspaceOf(captain);
        const stateRoot = stateRootOf(workspace, config);
        return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
            const staged = fresh.phase === 'staged';
            if (!staged && !allowPendingEdits)
                requireStagedTeam(fresh);
            if (fresh.halted === true)
                throw new Error('team is halted; resume before editing tasks');
            if (!staged && mutations.some(mutation => mutation.action !== 'update_task')) {
                throw new Error('agent_teams_edit_plan only updates pending, never-started tasks while the team is running. '
                    + 'Use agent_teams_create_task, agent_teams_add_member, agent_teams_remove_member, agent_teams_reassign_task, '
                    + 'or agent_teams_update_task for other changes on a running team.');
            }
            for (const mutation of mutations) {
                if (mutation.action === 'update_member') {
                    const member = requireMember(fresh, mutation.memberName);
                    if (member.id !== '')
                        throw new Error(`staged member "${member.name}" was already spawned`);
                    const selection = await resolveMemberLlmSelection(ctx, captain, {
                        provider: mutation.provider,
                        model: mutation.model,
                        reasoningEffort: trimmedOptional(mutation.reasoningEffort),
                        fallback: member.fallback,
                    }, signal);
                    const previousRole = member.role;
                    member.role = trimmedOptional(mutation.role);
                    member.provider = selection.provider;
                    member.model = selection.model;
                    member.reasoningEffort = selection.reasoningEffort;
                    member.executionPrompt = trimmedOptional(mutation.executionPrompt);
                    // The roster editor replaces route/prompt fields; an existing tool
                    // policy is only touched when the mutation names one, so a revision
                    // cannot silently widen it. Explicit empty clears to the role preset
                    // (or legacy unfiltered behavior for a non-preset role). A legacy
                    // member with no policy adopted a preset only when its role changed.
                    if (mutation.toolPolicy !== undefined) {
                        const selected = memberToolSelection(config, captain, trimmedOptional(mutation.toolPolicy), member.role);
                        member.toolPolicy = selected.toolPolicy;
                        member.toolFilter = selected.toolFilter;
                    }
                    else if (member.toolPolicy === undefined && member.role !== previousRole) {
                        const selected = memberToolSelection(config, captain, undefined, member.role);
                        if (selected.toolPolicy !== undefined) {
                            member.toolPolicy = selected.toolPolicy;
                            member.toolFilter = selected.toolFilter;
                        }
                    }
                }
                else if (mutation.action === 'update_task') {
                    const task = requireTask(fresh, mutation.taskId);
                    if (task.status !== 'pending' || (task.attempt ?? 0) !== 0 || task.reassigning === true) {
                        throw new Error(`task "${task.id}" has already started and cannot be edited`);
                    }
                    if (!staged && mutation.assignee === CAPTAIN_KEY)
                        throw new Error('use reassign_task for captain takeover');
                    const subject = mutation.subject.trim();
                    if (subject === '')
                        throw new Error('task subject must not be empty');
                    task.subject = subject;
                    task.description = trimmedOptional(mutation.description);
                    task.assignee = trimmedOptional(mutation.assignee);
                    task.dependencies = [...new Set(mutation.dependencies.map((item) => item.trim()).filter(Boolean))];
                    task.updatedAt = Date.now();
                }
                else if (mutation.action === 'add_task') {
                    const subject = mutation.subject.trim();
                    if (subject === '')
                        throw new Error('task subject must not be empty');
                    fresh.taskSeq += 1;
                    const now = Date.now();
                    fresh.tasks.push({
                        id: `t${fresh.taskSeq}`,
                        subject,
                        description: trimmedOptional(mutation.description),
                        status: 'pending',
                        assignee: trimmedOptional(mutation.assignee),
                        dependencies: [...new Set(mutation.dependencies.map((item) => item.trim()).filter(Boolean))],
                        attempt: 0,
                        kind: 'work',
                        createdAt: now,
                        updatedAt: now,
                    });
                }
                else if (mutation.action === 'remove_task') {
                    const task = requireTask(fresh, mutation.taskId);
                    const dependent = fresh.tasks.find((candidate) => candidate.dependencies.includes(task.id));
                    if (dependent !== undefined) {
                        throw new Error(`task "${task.id}" is still required by "${dependent.id}"; update that dependency before removing the task`);
                    }
                    fresh.tasks = fresh.tasks.filter((candidate) => candidate.id !== task.id);
                }
                else {
                    const member = requireMember(fresh, mutation.memberName);
                    if (member.id !== '')
                        throw new Error(`staged member "${member.name}" was already spawned`);
                    const owned = fresh.tasks.filter((task) => task.assignee === member.name);
                    if (owned.length > 0) {
                        throw new Error(`member "${member.name}" still owns planned tasks: ${owned.map((task) => task.id).join(', ')}; update or remove those tasks first`);
                    }
                    fresh.members = fresh.members.filter((candidate) => candidate !== member);
                }
            }
            validateStagedGraph(fresh, false);
            if (!staged) {
                for (const mutation of mutations) {
                    if (mutation.action !== 'update_task')
                        continue;
                    const task = requireTask(fresh, mutation.taskId);
                    const validation = validateCreateTask({ ...fresh, tasks: fresh.tasks.filter(item => item.id !== task.id) }, task);
                    if (!validation.ok)
                        throw new Error(validation.error ?? 'edited task violates the quality contract');
                }
            }
            else
                fresh.planReviewState = 'awaiting_review';
            signal?.throwIfAborted();
            await writeTeam(stateRoot, fresh);
            return fresh;
        });
    };
    // Browser review controls retain their staged-only contract.
    const updateStagedPlanBatch = (captain, teamId, mutations, signal) => (updatePlanBatch(captain, teamId, mutations, signal));
    const updateStagedPlan = async (captain, teamId, mutation, signal) => (updateStagedPlanBatch(captain, teamId, [mutation], signal));
    const approveStagedTeam = async (captain, teamId, signal) => {
        const workspace = workspaceOf(captain);
        const stateRoot = stateRootOf(workspace, config);
        const runSignal = signal ?? new AbortController().signal;
        const approved = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
            requireStagedTeam(fresh);
            // A staged removal has no child session to retain in history. Drop those
            // placeholders before transitioning to the stricter running shape.
            fresh.members = fresh.members.filter((member) => member.status !== 'removed');
            validateStagedGraph(fresh, true);
            const selections = [];
            for (const member of fresh.members) {
                const selection = await resolveMemberLlmSelection(ctx, captain, {
                    provider: member.provider, model: member.model, reasoningEffort: member.reasoningEffort, fallback: member.fallback,
                    ...member.fallbackChain === undefined || member.fallbackChain.length === 0 ? {} : { fallbackChain: member.fallbackChain },
                }, runSignal);
                selections.push(selection);
                member.provider = selection.provider;
                member.model = selection.model;
                member.reasoningEffort = selection.reasoningEffort;
                if (selection.fallbackChain !== undefined)
                    member.fallbackChain = [...selection.fallbackChain];
            }
            await validateMemberLlmSelections(ctx, selections, runSignal);
            const approvedAt = Date.now();
            fresh.phase = 'running';
            delete fresh.planReviewState;
            fresh.approvedAt = approvedAt;
            fresh.runtimeControl = initialRunningRuntimeControl(approvedAt);
            await writeTeam(stateRoot, fresh);
            return { teamId: fresh.id, members: fresh.members.length, tasks: fresh.tasks.length };
        });
        try {
            await scheduler.kickTeam(workspace, teamId, await liveLeadAnchorAgent(ctx, { captainSessionId: captain.id, name: teamId }, captain));
        }
        catch (error) {
            // Approval is already durably committed. A transient wake-up failure is
            // recoverable by the next status/member lifecycle kick and must not make
            // the UI report that an already-running team failed to approve.
            ctx.logger.warn(`agent-teams: post-approval kick failed for "${teamId}": ${String(error)}`);
        }
        return approved;
    };
    const continueStagedPlanning = async (captain, teamId) => {
        const workspace = workspaceOf(captain);
        const stateRoot = stateRootOf(workspace, config);
        const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
            requireStagedTeam(fresh);
            if (fresh.planReviewState === 'awaiting_feedback') {
                return { teamName: fresh.name, alreadyWaiting: true };
            }
            fresh.planReviewState = 'awaiting_feedback';
            await writeTeam(stateRoot, fresh);
            return { teamName: fresh.name, alreadyWaiting: false };
        });
        if (prepared.alreadyWaiting)
            return { teamId, alreadyWaiting: true };
        // End any planning turn that is still producing tool calls. A plugin
        // follow-up submitted after cancellation is queued as the next turn by the
        // Harness Agent contract, so it cannot race ahead and recreate the team.
        captain.cancel({ kind: 'user' }, { keepInbox: true });
        try {
            captain.followup(createUserMessage({
                content: [{ type: 'text', text: stagedPlanFeedbackContext(prepared.teamName) }],
                source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(captain)),
            }));
        }
        catch (error) {
            // Do not leave the durable UI in a false waiting state when the live
            // Captain disappeared between lookup and delivery.
            await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
                requireStagedTeam(fresh);
                if (fresh.planReviewState === 'awaiting_feedback') {
                    fresh.planReviewState = 'awaiting_review';
                    await writeTeam(stateRoot, fresh);
                }
            });
            throw error;
        }
        return { teamId, alreadyWaiting: false };
    };
    const discardStagedTeam = async (captain, teamId) => {
        const workspace = workspaceOf(captain);
        const stateRoot = stateRootOf(workspace, config);
        const discarded = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await requireFreshCaptainTeam(ctx, stateRoot, teamId, captain.id);
            requireStagedTeam(fresh);
            appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/plan-discarded', {
                teamId: fresh.id,
            });
            // A staged plan owns no child sessions. Archiving releases the captain
            // immediately while retaining the rejected graph for later inspection.
            await archiveTeamDir(stateRoot, fresh.id);
            return { teamId: fresh.id, teamName: fresh.name };
        });
        // Preserve this control fact for the next genuine user turn, then abort the
        // still-running Captain turn. Without both operations a late model step can
        // observe the missing active team and incorrectly create it again.
        try {
            captain.inject(createUserMessage({
                content: [{ type: 'text', text: stagedPlanDiscardContext(discarded.teamName) }],
                source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(captain)),
            }));
        }
        catch (error) {
            // The archive is already authoritative. Cancellation still prevents a
            // late step from recreating work; failure to park extra context is only a
            // live-delivery warning and must not turn a successful discard into 409.
            ctx.logger.warn(`agent-teams: failed to inject discard context for "${discarded.teamId}": ${String(error)}`);
        }
        captain.cancel({ kind: 'user' }, { keepInbox: true });
        return { teamId: discarded.teamId };
    };
    registerTeamTool(defineTool({
        name: 'agent_teams_create',
        description: 'Create a team. Use approval=required for a two-phase plan: members and tasks remain unspawned/unclaimed until the user reviews the Web plan and explicitly approves it. Optional profiles expand their configured roster; seed profiles also expand template tasks, while captain profiles leave the graph for the Captain to design. approval=automatic preserves the legacy immediate-execution path.',
        parameters: {
            name: { type: 'string', required: true, description: 'Name for the new team (used as its stable id).' },
            description: { type: 'string', description: 'Team purpose / the goal the team will work on.' },
            profile: { type: 'string', description: 'Optional configured profile name.' },
            plan: {
                type: 'object', additionalProperties: false,
                description: 'Optional complete ordinary-work roster and DAG in one atomic call, instead of separate add_member/create_task rounds. Mutually exclusive with profile. For quality gates use create_task with the explicit quality contract.',
                properties: {
                    members: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
                                name: { type: 'string', required: true }, role: { type: 'string', description: 'Optional role. Exact (case-insensitive) reviewer, tester, or coder selects its built-in tool preset unless tool_policy overrides it.' },
                                provider: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
                                executionPrompt: { type: 'string', description: 'Optional member-specific execution prompt.' },
                                tool_policy: { type: 'string', description: 'Optional policy id: built-in reviewer, tester, or coder preset, or owner-declared toolPolicies id; overrides the role preset.' },
                            } } },
                    tasks: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
                                id: { type: 'string', required: true, description: 'Local reference used by dependencies in this plan; the result maps it to a durable task id.' },
                                subject: { type: 'string', required: true }, description: { type: 'string' }, assignee: { type: 'string' },
                                dependencies: { type: 'array', items: { type: 'string' } },
                            } } },
                },
            },
            approval: {
                type: 'string',
                enum: ['required', 'automatic'],
                description: 'required stages the plan for explicit user review; automatic starts immediately. Defaults to automatic for API compatibility.',
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    team_id: { type: 'string', required: true },
                    team_name: { type: 'string', required: true },
                    captain_session_id: { type: 'string', required: true },
                    state_dir: { type: 'string', required: true },
                    phase: { type: 'string', required: true },
                    profile: { type: 'string' },
                    task_planning: { type: 'string' },
                    members: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { member_name: { type: 'string', required: true }, member_id: { type: 'string', required: true }, member_role: { type: 'string' }, provider: { type: 'string', required: true }, model: { type: 'string', required: true }, reasoning_effort: { type: 'string' }, tool_policy: { type: 'string' }, status: { type: 'string', required: true } } } },
                    tasks: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { task_id: { type: 'string', required: true }, seed_id: { type: 'string', required: true }, subject: { type: 'string', required: true }, status: { type: 'string', required: true }, kind: { type: 'string' }, assignee: { type: 'string' }, dependencies: { type: 'array', items: { type: 'string' }, required: true } } } },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: (value.phase === 'staged'
                        ? `Team "${value.team_name}" plan created under ${value.state_dir}. It is staged: finish the roster and DAG, then wait for the user to edit and approve it. Do not start or approve it yourself.`
                        : `Team "${value.team_name}" created (id ${value.team_id}) under ${value.state_dir}. You are the captain.`)
                        + (value.tasks === undefined ? '' : '\n' + value.tasks.map(task => `${task.task_id} [${task.seed_id}]: ${task.subject}; assignee=${task.assignee ?? 'unassigned'}; dependencies=${task.dependencies.join(',')}`).join('\n')),
                }],
            // The conversation card folds this durable result, and the card cannot
            // reproduce the host's key cleaning for every name (issue #203). Publish
            // the canonical identity instead of letting a client re-derive it.
            presentationMeta: (_args, value) => ({
                team_id: value.team_id,
                team_name: value.team_name,
                captain_session_id: value.captain_session_id,
                phase: value.phase,
                ...value.members === undefined ? {} : {
                    members: value.members.map(member => ({
                        id: member.member_id,
                        name: member.member_name,
                        role: member.member_role ?? '',
                        status: member.status,
                    })),
                },
            }),
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const teamName = args.name.trim();
            if (teamName === '')
                throw new Error('team name must not be empty');
            const teamId = sanitizeKey(teamName);
            const staged = args.approval === 'required';
            // Some models materialize optional parameters as "" instead of omitting
            // them (issue #99). The profile is optional, so treat a blank value
            // exactly like an omitted one instead of failing every create call.
            const profileName = args.profile !== undefined && args.profile.trim() !== ''
                ? args.profile.trim()
                : undefined;
            // Gateways materialize the optional `plan` object the same way (issue
            // #234): an empty shell carries no roster, so it is an omitted plan and
            // the profile / inline-plan exclusion below stays untouched.
            const inlinePlan = args.plan !== undefined && !isEmptyInlinePlan(args.plan) ? args.plan : undefined;
            if (profileName !== undefined && inlinePlan !== undefined)
                throw new Error('choose either a configured profile or an inline plan');
            const created = await withTeamLock(captainLockKey(stateRoot, captain.id), async () => {
                const current = await findTeamByParticipant(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session));
                if (current !== undefined) {
                    const leads = await sessionLeadsTeamAsync(ctx, current, captain.id);
                    const relationship = leads ? 'lead' : 'belong to';
                    const guidance = leads
                        ? 'Use agent_teams_status and continue the existing team. Do not delete and recreate it merely to continue work. End it only when the user explicitly wants a separate new team.'
                        : 'Continue your assigned member work and report to your captain; do not create a separate team.';
                    throw new Error(`you already ${relationship} team "${current.name}" (id ${current.id}). ${guidance}`);
                }
                return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
                    const existing = await readTeam(stateRoot, teamId);
                    if (existing !== undefined) {
                        throw new Error(`team id "${teamId}" is taken by another captain — pick a different team name`);
                    }
                    if (profileName === undefined && inlinePlan === undefined) {
                        const now = Date.now();
                        const state = {
                            name: teamName,
                            id: teamId,
                            description: args.description,
                            captainSessionId: captain.id,
                            createdAt: now,
                            members: [],
                            tasks: [],
                            taskSeq: 0,
                            ...staged
                                ? { phase: 'staged', planReviewState: 'awaiting_review' }
                                : { runtimeControl: initialRunningRuntimeControl(now) },
                        };
                        await createTeamDir(stateRoot, state);
                        return { committed: true, state };
                    }
                    return initializeProfileTeam({
                        ctx,
                        config,
                        memberSelections,
                        captain,
                        signal: exec.signal,
                        stateRoot,
                        teamName,
                        teamId,
                        profileName: profileName ?? 'inline-plan',
                        inlinePlan,
                        description: args.description,
                        staged,
                    });
                });
            });
            if (created.committed) {
                try {
                    await scheduler.kickTeam(workspace, created.state.id, await liveLeadAnchorAgent(ctx, created.state, captain));
                }
                catch (error) {
                    ctx.logger.warn(`agent-teams: post-create kick failed for "${created.state.id}": ${String(error)}`);
                }
                try {
                    appendTeamEvent(ctx, captain.session, 'agent-teams/team-created', {
                        teamId: created.state.id,
                        captainSessionId: captain.id,
                        name: created.state.name,
                        ...created.state.description !== undefined ? { description: created.state.description } : {},
                        ...created.state.profile?.name === undefined ? {} : { profile: created.state.profile.name },
                    });
                    for (const member of created.state.members) {
                        appendTeamEvent(ctx, captain.session, 'agent-teams/member-added', {
                            teamId: created.state.id,
                            memberId: member.id,
                            name: member.name,
                            ...member.role === undefined ? {} : { role: member.role },
                        });
                    }
                    for (const task of created.state.tasks) {
                        appendTeamEvent(ctx, captain.session, 'agent-teams/task-created', {
                            teamId: created.state.id,
                            taskId: task.id,
                            subject: task.subject,
                            dependencies: task.dependencies,
                            ...task.assignee === undefined ? {} : { assignee: task.assignee },
                        });
                    }
                }
                catch (error) {
                    ctx.logger.warn(`agent-teams: post-create events failed for "${created.state.id}": ${String(error)}`);
                }
            }
            const persisted = await readTeam(stateRoot, created.state.id).catch(() => undefined);
            const snapshot = persisted ?? created.state;
            if (snapshot.profile === undefined && inlinePlan === undefined) {
                return {
                    team_id: snapshot.id,
                    team_name: snapshot.name,
                    captain_session_id: snapshot.captainSessionId,
                    state_dir: join(stateRoot, snapshot.id),
                    phase: snapshot.phase ?? 'running',
                };
            }
            return {
                team_id: snapshot.id,
                team_name: snapshot.name,
                captain_session_id: snapshot.captainSessionId,
                state_dir: join(stateRoot, snapshot.id),
                phase: snapshot.phase ?? 'running',
                ...snapshot.profile === undefined ? {} : { profile: snapshot.profile.name },
                task_planning: snapshot.profile?.taskPlanning ?? 'seed',
                members: snapshot.members.map((member) => {
                    const route = effectiveMemberRoute(member);
                    return {
                        member_name: member.name,
                        member_id: member.id,
                        ...member.role === undefined ? {} : { member_role: member.role },
                        provider: route.provider,
                        model: route.model,
                        ...route.reasoningEffort === undefined ? {} : { reasoning_effort: route.reasoningEffort },
                        ...member.toolPolicy === undefined ? {} : { tool_policy: member.toolPolicy },
                        status: member.status,
                    };
                }),
                tasks: snapshot.tasks.map((task) => ({
                    task_id: task.id,
                    seed_id: task.profileSeedId ?? '',
                    subject: task.subject,
                    status: task.status,
                    ...task.kind === undefined ? {} : { kind: task.kind },
                    ...task.assignee === undefined ? {} : { assignee: task.assignee },
                    dependencies: task.dependencies,
                })),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_list_templates',
        description: 'List reusable AgentTeams templates: immutable built-ins first, then saved custom templates. Use a returned template id with agent_teams_get_template or agent_teams_create_from_template. Templates hold only the goal, roster and task graph; runtime state, messages and secrets are never stored.',
        parameters: {},
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    templates: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
                                template_id: { type: 'string', required: true },
                                name: { type: 'string', required: true },
                                builtin: { type: 'boolean', required: true },
                                read_only: { type: 'boolean', required: true },
                                version: { type: 'number', required: true },
                                goal: { type: 'string' },
                                description: { type: 'string' },
                                member_count: { type: 'number', required: true },
                                task_count: { type: 'number', required: true },
                                updated_at: { type: 'string' },
                            } } },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: value.templates.length === 0
                        ? 'No templates are available.'
                        : value.templates.map(item => (item.builtin ? '[built-in, read-only] ' : '[custom] ') + item.template_id + ' — ' + item.name + ' (v' + item.version + ', ' + item.member_count + ' members, ' + item.task_count + ' tasks)' + (item.description === undefined ? '' : ': ' + item.description)).join('\n'),
                }],
        },
        async execute() {
            const templates = await listTemplates(templateStoreOptions());
            return { templates: templates.map(templateSummary) };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_get_template',
        description: 'Read one reusable template (built-in or custom) with its full definition: goal, roster, model/fallback/tool settings and task graph with quality contracts. Built-ins are read-only; duplicate or save modified fields under a new name instead of editing them.',
        parameters: {
            template_id: { type: 'string', required: true, description: 'Template id from agent_teams_list_templates.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    template_id: { type: 'string', required: true },
                    name: { type: 'string', required: true },
                    builtin: { type: 'boolean', required: true },
                    read_only: { type: 'boolean', required: true },
                    version: { type: 'number', required: true },
                    definition_json: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: 'Template ' + value.template_id + ' "' + value.name + '" v' + value.version + (value.builtin ? ' (built-in, read-only)' : '') + '\n' + value.definition_json,
                }],
        },
        async execute(args) {
            const template = await getTemplate(args.template_id, templateStoreOptions());
            if (template === undefined)
                throw new TeamTemplateError('not_found', 'template "' + args.template_id + '" not found');
            return {
                template_id: template.id,
                name: template.name,
                builtin: template.builtin,
                read_only: template.readOnly,
                version: template.version,
                definition_json: JSON.stringify(template.definition),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_save_template',
        description: 'Save a reusable team template, persistently and across workspaces. Two ways: (1) snapshot an existing team you lead with team_id — the exact goal, roster and task graph are captured, while team/member ids, statuses, outputs, messages, artifacts and secrets are stripped; (2) provide goal + members + tasks directly (after staging a plan, or from scratch). Pass template_id to replace an existing custom template (version increments). Built-in templates are immutable. Saving a template never creates, approves or starts a team.',
        parameters: {
            name: { type: 'string', description: 'Template name. Required for a new template; optional with template_id (keeps the current name) or with team_id (defaults to the team name).' },
            template_id: { type: 'string', description: 'Existing custom template id to replace in place. Built-in ids are rejected as immutable.' },
            team_id: { type: 'string', description: 'Snapshot the team you currently lead into a template definition instead of passing goal/members/tasks. Allowed alongside name, goal and template_id only.' },
            goal: { type: 'string', description: 'Template goal. Required when team_id is omitted; optional goal override with team_id.' },
            description: { type: 'string', description: 'Short team purpose shown in listings.' },
            protocol: { type: 'string', description: 'Shared ways-of-working protocol for the whole team.' },
            executionPrompt: { type: 'string', description: 'Default execution prompt inherited by members that do not set their own.' },
            taskPlanning: { type: 'string', enum: ['seed', 'captain'], description: 'seed keeps the template task graph; captain leaves the graph for the captain to design.' },
            fallback: { type: 'object', additionalProperties: false, description: 'Optional profile-level fallback model route (provider and model must be paired).', properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } },
            reviewPolicy: { type: 'object', additionalProperties: false, description: 'Optional review-loop limits.', properties: { requirementsMinRounds: { type: 'number' }, requirementsMaxRounds: { type: 'number' }, codeMaxRounds: { type: 'number' }, maxRepairAttempts: { type: 'number' }, requiredReviewers: { type: 'array', items: { type: 'string' } } } },
            members: { type: 'array', description: 'Roster. Names are unique; never use "captain". Provider and model are either both set or both omitted.', items: { type: 'object', additionalProperties: false, properties: {
                        name: { type: 'string', required: true },
                        role: { type: 'string' },
                        provider: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
                        executionPrompt: { type: 'string', description: 'Persona / standing instructions for this member.' },
                        fallback: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } },
                        tool_policy: { type: 'string', description: 'Built-in reviewer/tester/coder preset or an owner-declared tool policy id.' },
                    } } },
            tasks: { type: 'array', description: 'Task graph with local ids (t1, t2, ...). Dependencies reference local ids and must be acyclic. Quality kinds need their contracts: requirements/verification/review/integration need objective+acceptance; implementation/repair need inScope+verify; review needs reviewedTaskId referencing an implementation/repair task plus an independent reviewer; repair needs sourceTaskId+sourceFindingIds.', items: { type: 'object', additionalProperties: false, properties: {
                        id: { type: 'string', required: true }, subject: { type: 'string', required: true }, description: { type: 'string' }, assignee: { type: 'string', description: 'Required; must match a member name in this template.' },
                        dependencies: { type: 'array', items: { type: 'string' } },
                        kind: { type: 'string', enum: ['requirements', 'implementation', 'verification', 'review', 'repair', 'integration', 'work'] },
                        round: { type: 'number' }, objective: { type: 'string' },
                        inScope: { type: 'array', items: { type: 'string' } }, outOfScope: { type: 'array', items: { type: 'string' } },
                        acceptance: { type: 'array', items: { type: 'string' } }, verify: { type: 'array', items: { type: 'string' } },
                        deliverables: { type: 'array', items: { type: 'string' } }, nonGoals: { type: 'array', items: { type: 'string' } },
                        reviewedTaskId: { type: 'string' }, sourceTaskId: { type: 'string' }, sourceFindingIds: { type: 'array', items: { type: 'string' } },
                        coverageOf: { type: 'array', items: { type: 'string' }, description: 'Goal items this task covers.' },
                    } } },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    template_id: { type: 'string', required: true },
                    name: { type: 'string', required: true },
                    builtin: { type: 'boolean', required: true },
                    read_only: { type: 'boolean', required: true },
                    version: { type: 'number', required: true },
                    source: { type: 'string', required: true },
                    action: { type: 'string', required: true },
                    member_count: { type: 'number', required: true },
                    task_count: { type: 'number', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: 'Template "' + value.name + '" (' + value.template_id + ') ' + (value.action === 'updated' ? 'updated to v' : 'saved as v') + value.version + ' with ' + value.member_count + ' members and ' + value.task_count + ' tasks. Stored persistently; use agent_teams_create_from_template to stage a new team from it. Saving a template does not approve or start any team.',
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const options = templateStoreOptions();
            const name = args.name !== undefined && args.name.trim() !== '' ? args.name : undefined;
            let definitionInput;
            let source = 'manual';
            if (args.team_id !== undefined) {
                if (args.description !== undefined || args.protocol !== undefined || args.executionPrompt !== undefined || args.fallback !== undefined || args.taskPlanning !== undefined || args.reviewPolicy !== undefined || args.members !== undefined || args.tasks !== undefined) {
                    throw new Error('agent_teams_save_template with team_id snapshots the team: pass only team_id, optional name, optional goal override and optional template_id');
                }
                const team = await findCaptainTeamForTemplate(captain, args.team_id);
                const snapshot = snapshotTeamDefinition(team, {
                    ...name === undefined ? {} : { name },
                    ...args.goal === undefined ? {} : { goal: args.goal },
                });
                definitionInput = { ...snapshot };
                source = 'snapshot';
            }
            else {
                if (args.goal === undefined)
                    throw new Error('agent_teams_save_template requires goal when team_id is omitted');
                definitionInput = {
                    goal: args.goal,
                    ...args.description === undefined ? {} : { description: args.description },
                    ...args.protocol === undefined ? {} : { protocol: args.protocol },
                    ...args.executionPrompt === undefined ? {} : { executionPrompt: args.executionPrompt },
                    ...args.fallback === undefined ? {} : { fallback: args.fallback },
                    ...args.taskPlanning === undefined ? {} : { taskPlanning: args.taskPlanning },
                    ...args.reviewPolicy === undefined ? {} : { reviewPolicy: args.reviewPolicy },
                    ...args.members === undefined ? {} : { members: args.members },
                    ...args.tasks === undefined ? {} : { tasks: args.tasks },
                };
            }
            let saved;
            let action;
            if (args.template_id !== undefined) {
                const existing = await getTemplate(args.template_id, options);
                if (existing === undefined)
                    throw new TeamTemplateError('not_found', 'template "' + args.template_id + '" not found');
                if (existing.readOnly)
                    throw new TeamTemplateError('immutable', 'built-in template "' + args.template_id + '" is read-only; save under a new name to customize it');
                saved = await updateTemplate(args.template_id, { name: name ?? existing.name, ...definitionInput }, options);
                action = 'updated';
            }
            else {
                const finalName = name ?? (typeof definitionInput['name'] === 'string' ? definitionInput['name'] : undefined);
                if (finalName === undefined)
                    throw new Error('template name is required when saving a definition directly');
                const { name: _snapshotName, ...definitionFields } = definitionInput;
                saved = await createTemplate({ name: finalName, ...definitionFields }, { ...options, source });
                action = 'created';
            }
            return {
                template_id: saved.id,
                name: saved.name,
                builtin: saved.builtin,
                read_only: saved.readOnly,
                version: saved.version,
                source: saved.source ?? source,
                action,
                member_count: saved.definition.members.length,
                task_count: saved.definition.tasks.length,
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_delete_template',
        description: 'Delete a saved custom template. Built-in templates are immutable and cannot be deleted. Deleting a template never affects teams already staged or running from it.',
        parameters: {
            template_id: { type: 'string', required: true, description: 'Custom template id to delete.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    template_id: { type: 'string', required: true },
                    deleted: { type: 'boolean', required: true },
                },
            },
            render: (_args, value) => [{ type: 'text', text: value.deleted ? 'Template ' + value.template_id + ' deleted.' : 'Template ' + value.template_id + ' was not deleted.' }],
        },
        async execute(args) {
            const result = await deleteTemplate(args.template_id, templateStoreOptions());
            return { template_id: result.id, deleted: result.deleted };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_create_from_template',
        description: 'Stage a new team draft from a saved template (built-in or custom). approval must be required: this only creates a staged plan for explicit user review in the Web plan view. It never approves the plan, spawns members or starts work. After staging, the plan can be inspected with agent_teams_status and saved back with agent_teams_save_template.',
        parameters: {
            template_id: { type: 'string', required: true, description: 'Template id from agent_teams_list_templates.' },
            name: { type: 'string', description: 'Optional new team name; defaults to the template name.' },
            description: { type: 'string', description: 'Optional goal override for this team; defaults to the template goal.' },
            approval: { type: 'string', enum: ['required'], description: 'Always required. Templates only produce staged drafts awaiting explicit user approval.' },
            variables: { type: 'object', additionalProperties: true, description: 'Optional declared template variable values by name. Validated and rendered by the template engine before staging; missing required or invalid values fail without creating a team.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    team_id: { type: 'string', required: true },
                    team_name: { type: 'string', required: true },
                    captain_session_id: { type: 'string', required: true },
                    state_dir: { type: 'string', required: true },
                    template_id: { type: 'string', required: true },
                    template_version: { type: 'number', required: true },
                    phase: { type: 'string', required: true },
                    task_planning: { type: 'string' },
                    members: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { member_name: { type: 'string', required: true }, member_id: { type: 'string', required: true }, member_role: { type: 'string' }, provider: { type: 'string', required: true }, model: { type: 'string', required: true }, reasoning_effort: { type: 'string' }, tool_policy: { type: 'string' }, status: { type: 'string', required: true } } } },
                    tasks: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { task_id: { type: 'string', required: true }, seed_id: { type: 'string', required: true }, subject: { type: 'string', required: true }, status: { type: 'string', required: true }, kind: { type: 'string' }, assignee: { type: 'string' }, dependencies: { type: 'array', items: { type: 'string' }, required: true } } } },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: 'Team "' + value.team_name + '" was staged from template ' + value.template_id + ' (v' + value.template_version + ') under ' + value.state_dir + '. It is a draft: phase=' + value.phase + '. No member has been spawned and no task has started. Summarize the plan for the user and wait for explicit approval in the plan view; do not approve it yourself.'
                        + (value.tasks === undefined ? '' : '\n' + value.tasks.map(task => task.task_id + ' [seed ' + task.seed_id + ']: ' + task.subject + '; assignee=' + (task.assignee ?? 'unassigned') + '; dependencies=' + task.dependencies.join(',')).join('\n')),
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            if (args.approval !== undefined && args.approval !== 'required') {
                throw new Error('agent_teams_create_from_template only supports approval=required (staged drafts awaiting user approval)');
            }
            const staged = await stageTeamFromTemplate({
                captain,
                templateId: args.template_id,
                ...args.name === undefined ? {} : { name: args.name },
                ...args.description === undefined ? {} : { description: args.description },
                ...args.variables === undefined ? {} : { variables: args.variables },
                ...exec.signal === undefined ? {} : { signal: exec.signal },
            });
            const stateRoot = stateRootOf(workspaceOf(captain), config);
            const snapshot = await readTeam(stateRoot, staged.teamId);
            if (snapshot === undefined)
                throw new Error('team "' + staged.teamId + '" was staged but could not be read back');
            return {
                team_id: snapshot.id,
                team_name: snapshot.name,
                captain_session_id: snapshot.captainSessionId,
                state_dir: join(stateRoot, snapshot.id),
                template_id: staged.templateId,
                template_version: staged.templateVersion,
                phase: snapshot.phase ?? 'staged',
                task_planning: snapshot.profile?.taskPlanning ?? 'seed',
                members: snapshot.members.map((member) => {
                    const route = effectiveMemberRoute(member);
                    return {
                        member_name: member.name,
                        member_id: member.id,
                        ...member.role === undefined ? {} : { member_role: member.role },
                        provider: route.provider,
                        model: route.model,
                        ...route.reasoningEffort === undefined ? {} : { reasoning_effort: route.reasoningEffort },
                        ...member.toolPolicy === undefined ? {} : { tool_policy: member.toolPolicy },
                        status: member.status,
                    };
                }),
                tasks: snapshot.tasks.map((task) => ({
                    task_id: task.id,
                    seed_id: task.profileSeedId ?? '',
                    subject: task.subject,
                    status: task.status,
                    ...task.kind === undefined ? {} : { kind: task.kind },
                    ...task.assignee === undefined ? {} : { assignee: task.assignee },
                    dependencies: task.dependencies,
                })),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_edit_plan',
        description: 'Atomically revise an AgentTeams plan. While staged, edit tasks and roster without starting work. While running, only update_task is allowed, and only for pending tasks with no prior attempt: correct dependencies, assignees or descriptions before they start; newly ready work is scheduled after commit. Never edit active/finished attempts. Submit dependent edits in order. Never modify .agent-teams files directly.',
        parameters: {
            operations: {
                type: 'array',
                required: true,
                description: 'One atomic, ordered batch. Running teams allow only update_task for never-started pending tasks. If any operation is invalid, none of the edits are saved.',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        action: {
                            type: 'string',
                            required: true,
                            enum: ['update_member', 'update_task', 'add_task', 'remove_task', 'remove_member'],
                        },
                        member_name: { type: 'string', description: 'Member name for update_member or remove_member.' },
                        task_id: { type: 'string', description: 'Task id for update_task or remove_task.' },
                        subject: { type: 'string', description: 'Required for add_task; optional replacement for update_task.' },
                        description: { type: 'string', description: 'Optional task description.' },
                        assignee: { type: 'string', description: 'Optional task assignee; an empty string moves it to the shared pool.' },
                        dependencies: { type: 'array', items: { type: 'string' }, description: 'Complete replacement dependency list for a task.' },
                        role: { type: 'string', description: 'Optional member role. Changing the role of a member without an existing tool policy to reviewer, tester, or coder applies that built-in preset.' },
                        provider: { type: 'string', description: 'Optional member provider; defaults to the current staged route.' },
                        model: { type: 'string', description: 'Optional member model; defaults to the current staged route.' },
                        reasoning_effort: { type: 'string', description: 'Optional member reasoning effort.' },
                        execution_prompt: { type: 'string', description: 'Optional member-specific execution prompt.' },
                        tool_policy: { type: 'string', description: 'Optional policy id: built-in reviewer, tester, or coder preset, or an owner-declared toolPolicies id. Omitting it keeps any existing policy; an empty string clears an explicit policy back to the role preset (or the unchanged default tool set for a non-preset role).' },
                    },
                },
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    status: { type: 'string', required: true },
                    team_id: { type: 'string', required: true },
                    members: { type: 'number', required: true },
                    tasks: { type: 'number', required: true },
                    dependencies: { type: 'number', required: true },
                    roster: { type: 'array', items: { type: 'string' }, required: true },
                    graph: { type: 'array', items: { type: 'string' }, required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `${value.status === 'staged' ? 'Staged plan' : 'Pending task graph'} updated atomically (${value.members} members, ${value.tasks} tasks, ${value.dependencies} dependencies). ${value.status === 'staged' ? 'No members were spawned and no tasks were scheduled.' : 'The scheduler will dispatch any newly ready work.'}\n${value.graph.join('\n')}`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            if (args.operations.length === 0)
                throw new Error('at least one staged plan operation is required');
            const mutations = args.operations.map((operation, index) => {
                const label = `operation ${index + 1} (${operation.action})`;
                if (operation.action === 'update_member') {
                    const memberName = operation.member_name?.trim() ?? '';
                    if (memberName === '')
                        throw new Error(`${label} requires member_name`);
                    const member = requireMember(team, memberName);
                    return {
                        action: 'update_member',
                        memberName,
                        role: operation.role ?? member.role,
                        provider: operation.provider?.trim() || member.provider || '',
                        model: operation.model?.trim() || member.model || '',
                        reasoningEffort: operation.reasoning_effort ?? member.reasoningEffort,
                        executionPrompt: operation.execution_prompt ?? member.executionPrompt,
                        // Omitted means "keep the current policy": a route/prompt revision
                        // must not silently change what the member may do.
                        ...operation.tool_policy === undefined ? {} : { toolPolicy: operation.tool_policy },
                    };
                }
                if (operation.action === 'update_task') {
                    const taskId = operation.task_id?.trim() ?? '';
                    if (taskId === '')
                        throw new Error(`${label} requires task_id`);
                    const task = requireTask(team, taskId);
                    return {
                        action: 'update_task',
                        taskId,
                        subject: operation.subject ?? task.subject,
                        description: operation.description ?? task.description,
                        assignee: operation.assignee ?? task.assignee,
                        dependencies: operation.dependencies ?? task.dependencies,
                    };
                }
                if (operation.action === 'add_task') {
                    const subject = operation.subject?.trim() ?? '';
                    if (subject === '')
                        throw new Error(`${label} requires a non-empty subject`);
                    return {
                        action: 'add_task',
                        subject,
                        description: operation.description,
                        assignee: operation.assignee,
                        dependencies: operation.dependencies ?? [],
                    };
                }
                if (operation.action === 'remove_task') {
                    const taskId = operation.task_id?.trim() ?? '';
                    if (taskId === '')
                        throw new Error(`${label} requires task_id`);
                    return { action: 'remove_task', taskId };
                }
                const memberName = operation.member_name?.trim() ?? '';
                if (memberName === '')
                    throw new Error(`${label} requires member_name`);
                return { action: 'remove_member', memberName };
            });
            const updated = await updatePlanBatch(captain, team.id, mutations, exec.signal, true);
            if (updated.phase !== 'staged')
                await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
            return {
                status: updated.phase ?? 'running',
                team_id: updated.id,
                members: updated.members.length,
                tasks: updated.tasks.length,
                dependencies: updated.tasks.reduce((sum, task) => sum + task.dependencies.length, 0),
                roster: updated.members.map((member) => {
                    const route = effectiveMemberRoute(member);
                    return `${member.name} (${member.role || 'member'}; ${route.provider ?? ''}/${route.model ?? ''})`;
                }),
                graph: updated.tasks.map((task) => `${task.id}: ${task.subject} -> ${task.assignee || 'shared'}${task.dependencies.length === 0 ? '' : `; depends on ${task.dependencies.join(', ')}`}`),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_approve',
        description: 'Approve and start a staged team plan. Call this only in response to an explicit user approval in a new user turn; never call it during the turn that created or edited the plan. The Web Approve & Run button uses the same runtime directly.',
        parameters: {
            confirmation: { type: 'string', required: true, description: 'The user\'s explicit approval statement.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    status: { type: 'string', required: true },
                    team_id: { type: 'string', required: true },
                    members: { type: 'number', required: true },
                    tasks: { type: 'number', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `Team ${value.team_id} approved and running (${value.members} members, ${value.tasks} tasks).`,
                }],
        },
        async execute(args, exec) {
            if (args.confirmation.trim() === '')
                throw new Error('explicit user approval text is required');
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const approved = await approveStagedTeam(captain, team.id, exec.signal);
            return { status: 'running', team_id: approved.teamId, members: approved.members, tasks: approved.tasks };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_add_member',
        description: 'Add a member to the team roster. Planning and idle roster rows do not call a model. After approval, the member session starts with its first ready task or explicit message and remains durable for later work.',
        parameters: {
            name: { type: 'string', required: true, description: 'Unique member name inside the team.' },
            role: { type: 'string', description: 'Role of the member (e.g. researcher, engineer, reviewer). Exact reviewer, tester, or coder (case-insensitive) applies the corresponding built-in tool preset unless tool_policy overrides it.' },
            provider: { type: 'string', description: 'Optional LLM provider route. Use only when the user explicitly requests a different provider; requires model. Omit to use the configured member route (memberLlmProvider/memberModel) or the captain\'s current route.' },
            model: { type: 'string', description: 'Optional model override (used verbatim, including any "/" in the id). Omit for the configured memberModel default (paired with memberLlmProvider when set) or the captain\'s current model.' },
            reasoning_effort: { type: 'string', description: 'Optional reasoning effort override: one of the target model\'s supported effort ids, or "default" to force its default. When omitted, the captain\'s effort is inherited only for the same provider/model; a changed route uses the target default.' },
            executionPrompt: { type: 'string', description: 'Optional member-specific execution prompt. It remains editable while staged.' },
            tool_policy: { type: 'string', description: 'Optional policy id: built-in role preset (reviewer read-only; tester inspection + native shell, no file writers; coder workspace file read/edit, no shell) or an id declared by the deployment owner (config toolPolicies; an owner id overrides a built-in preset). Restricts which global tools this member sees and may invoke: an allow-list also keeps the four coordination tools, and captain-only tools can never be reopened. Explicit id overrides the role preset; omit to use the preset matching reviewer/tester/coder, otherwise the legacy default tool set.' },
            fallback_chain: { type: 'array', description: 'Optional ordered per-member provider/model fallback chain (max 8), tried only on configured retryable failures. When present it replaces the legacy single fallback route for this member. Every route is validated now; budget or policy denial prevents the switch.', items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } } },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    member_name: { type: 'string', required: true },
                    fallback_chain: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true } } } },
                    member_id: { type: 'string', required: true },
                    provider: { type: 'string', required: true },
                    model: { type: 'string', required: true },
                    reasoning_effort: { type: 'string' },
                    tool_policy: { type: 'string' },
                    status: { type: 'string', required: true },
                    phase: { type: 'string', required: true },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: (value.phase === 'staged'
                        ? `Member "${value.member_name}" added to the staged roster (${value.provider}/${value.model}); no child was spawned.`
                        : `Member "${value.member_name}" added (session ${value.member_id || 'starts with first ready task'}, ${value.provider}/${value.model}${value.reasoning_effort === undefined ? '' : `, reasoning ${value.reasoning_effort}`}, status ${value.status}).`)
                        + (value.tool_policy === undefined ? '' : ` Tool policy "${value.tool_policy}" applies to this member.`),
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const fallbackChain = args.fallback_chain === undefined ? undefined : normalizeMemberFallbackChain(args.fallback_chain, 'fallback_chain');
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const created = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const memberName = args.name.trim();
                if (memberName === '')
                    throw new Error('member name must not be empty');
                const memberKey = sanitizeKey(memberName);
                if (memberKey === CAPTAIN_KEY) {
                    throw new Error(`member name "${args.name}" is reserved for the captain`);
                }
                if (fresh.members.some((candidate) => sanitizeKey(candidate.name) === memberKey)) {
                    throw new Error(`member name "${args.name}" has already been used in team "${fresh.name}"`);
                }
                if (fresh.members.filter((candidate) => candidate.status !== 'removed').length >= config.maxMembers) {
                    throw new Error(`team "${fresh.name}" is at its member cap (${config.maxMembers})`);
                }
                const selection = await resolveMemberLlmSelection(ctx, captain, {
                    provider: trimmedOptional(args.provider),
                    model: trimmedOptional(args.model),
                    defaultModel: config.memberModel,
                    defaultProvider: config.memberLlmProvider,
                    reasoningEffort: trimmedOptional(args.reasoning_effort),
                    fallback: config.fallback,
                    ...fallbackChain === undefined || fallbackChain.length === 0 ? {} : { fallbackChain },
                }, exec.signal);
                const toolSelection = memberToolSelection(config, captain, trimmedOptional(args.tool_policy), args.role);
                const member = {
                    id: '',
                    name: memberName,
                    role: args.role,
                    provider: selection.provider,
                    model: selection.model,
                    reasoningEffort: selection.reasoningEffort,
                    ...selection.fallback === undefined ? {} : { fallback: selection.fallback },
                    ...selection.fallbackChain === undefined ? {} : { fallbackChain: [...selection.fallbackChain] },
                    executionPrompt: trimmedOptional(args.executionPrompt),
                    ...toolSelection,
                    joinedAt: Date.now(),
                    status: 'idle',
                };
                await validateMemberLlmSelections(ctx, [selection], exec.signal);
                fresh.members.push(member);
                await writeTeam(stateRoot, fresh);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/member-added', {
                    teamId: fresh.id,
                    memberId: member.id,
                    name: member.name,
                    ...member.role !== undefined ? { role: member.role } : {},
                });
                return {
                    member_name: member.name,
                    member_id: member.id,
                    provider: selection.provider,
                    model: selection.model,
                    ...fallbackChain === undefined || fallbackChain.length === 0 ? {} : { fallback_chain: [...(selection.fallbackChain ?? fallbackChain)] },
                    ...selection.reasoningEffort === undefined
                        ? {}
                        : { reasoning_effort: selection.reasoningEffort },
                    ...member.toolPolicy === undefined ? {} : { tool_policy: member.toolPolicy },
                    status: member.status,
                    phase: fresh.phase ?? 'running',
                };
            });
            await scheduler.kickMember(workspace, team.id, created.member_name, await liveLeadAnchorAgent(ctx, team, captain));
            const latest = (await readTeam(stateRoot, team.id))?.members.find(member => member.name === created.member_name);
            return latest === undefined ? created : { ...created, member_id: latest.id, status: latest.status };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_remove_member',
        description: 'Remove a member safely: revoke its current attempts, return all unfinished owned tasks to the shared pending pool, interrupt its live turn, and mark it removed.',
        parameters: {
            name: { type: 'string', required: true, description: 'Name of the member to remove.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    member_name: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    requeued_tasks: { type: 'array', items: { type: 'string' }, required: true },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Member "${value.member_name}" removed (status ${value.status}); requeued tasks: ${value.requeued_tasks.join(', ') || 'none'}.`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const revoked = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const member = fresh.members.find(item => item.name === args.name);
                if (member === undefined)
                    throw new Error(`no member \"${args.name}\" in team \"${fresh.name}\"`);
                const requeued = [];
                for (const task of fresh.tasks) {
                    if (task.assignee !== member.name || TERMINAL_TASK_STATUSES.includes(task.status))
                        continue;
                    invalidateTaskAttempt(task);
                    task.reassigning = false;
                    requeued.push(task.id);
                }
                member.status = 'removed';
                await discardMailboxMessages(stateRoot, fresh.id, member.name, (await readUnreadMailbox(stateRoot, fresh.id, member.name)).map(message => message.id));
                await writeTeam(stateRoot, fresh);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/member-removed', {
                    teamId: fresh.id,
                    memberId: member.id,
                });
                return { member: { ...member }, requeued };
            });
            if (revoked.member.id !== '') {
                await recordRetiredMemberIds(stateRoot, [revoked.member.id]);
                await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), [revoked.member], exec.signal);
            }
            await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
            return {
                member_name: revoked.member.name,
                status: revoked.member.status,
                requeued_tasks: revoked.requeued,
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_create_task',
        description: 'Create a task in your team\'s task list. Use kind=work (default) for research, repository audits and general tasks. kind=review is only a quality gate for an existing implementation/repair task via reviewedTaskId. Every call must include a non-empty subject, including verification and review tasks. Tasks can depend on other tasks (dependencies): a task is only claimable once every dependency is completed. Optionally assign it to a member, who still claims it before working.',
        parameters: {
            subject: { type: 'string', required: true, description: 'Required non-empty title for this task. Never omit it, including for verification or review tasks.' },
            description: { type: 'string', description: 'What needs to be done, in detail.' },
            dependencies: {
                type: 'array',
                items: { type: 'string' },
                description: 'Task ids this task depends on (must be completed before this task can be claimed).',
            },
            assignee: { type: 'string', description: 'Member name when an owner is specified. Omission puts this task in the shared pool; roles, subjects and descriptions do not assign an owner.' },
            kind: {
                type: 'string',
                enum: ['work', 'requirements', 'implementation', 'verification', 'review', 'repair', 'integration'],
                description: 'Explicit task kind. Omission means work with no quality gates, even if the subject says implementation/review. Quality kinds require a contract. An implementation may be planned before requirements passes when its dependency chain includes that requirements task.',
            },
            round: { type: 'number', description: '1-based review / requirements / repair round.' },
            objective: { type: 'string', description: 'Required non-empty objective for quality kinds.' },
            inScope: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative POSIX paths this task may change.' },
            outOfScope: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative POSIX paths this task must not change.' },
            acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria. Required for quality kinds.' },
            verify: { type: 'array', items: { type: 'string' }, description: 'Verification commands. Required for implementation/repair.' },
            deliverables: { type: 'array', items: { type: 'string' }, description: 'Expected deliverable paths or names.' },
            nonGoals: { type: 'array', items: { type: 'string' }, description: 'Explicit non-goals.' },
            reviewedTaskId: { type: 'string', description: 'Existing AgentTeams implementation/repair task id. Required for kind=review; an external repository audit is kind=work.' },
            sourceTaskId: { type: 'string', description: 'Source implementation/artifact. Required for kind=repair.' },
            sourceFindingIds: { type: 'array', items: { type: 'string' }, description: 'Finding ids this repair must close.' },
            coverageOf: { type: 'array', items: { type: 'string' }, description: 'User-constraint / goal items this task covers.' },
            resume: { type: 'boolean', description: 'If true, clear halted in the same lock before creating the task.' },
            resumeReason: { type: 'string', description: 'Required non-empty reason when resume=true.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    task_id: { type: 'string', required: true },
                    subject: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    kind: { type: 'string', required: true },
                    assignee: { type: 'string' },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Task "${value.subject}" created as ${value.task_id} (status ${value.status}, kind ${value.kind}, ${value.assignee ? `assigned to ${value.assignee}` : 'unassigned shared pool'}).`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            // Some models materialize optional parameters as "" instead of omitting
            // them (issue #105). Normalize blank optional fields to omitted before
            // validation so a blank value can neither be rejected spuriously nor be
            // persisted into team.json, where it would brick the team on reload.
            const input = normalizeBlankOptionalTaskFields(args);
            const created = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const gate = validateCreateTask(fresh, {
                    subject: input.subject,
                    description: input.description,
                    dependencies: input.dependencies,
                    assignee: input.assignee,
                    kind: input.kind,
                    round: input.round,
                    objective: input.objective,
                    inScope: input.inScope,
                    outOfScope: input.outOfScope,
                    acceptance: input.acceptance,
                    verify: input.verify,
                    deliverables: input.deliverables,
                    nonGoals: input.nonGoals,
                    reviewedTaskId: input.reviewedTaskId,
                    sourceTaskId: input.sourceTaskId,
                    sourceFindingIds: input.sourceFindingIds,
                    coverageOf: input.coverageOf,
                    resume: input.resume,
                    resumeReason: input.resumeReason,
                });
                if (!gate.ok)
                    throw new Error(gate.error ?? 'create_task rejected by quality gates');
                if (fresh.halted === true) {
                    const resumed = resumeTeamState(fresh, args.resumeReason ?? '');
                    if (resumed.status !== 'resumed' || resumed.team === undefined) {
                        throw new Error(resumed.error ?? 'team is halted; call agent_teams_resume or pass resume=true with resumeReason');
                    }
                    fresh.halted = false;
                    fresh.haltedAt = undefined;
                    appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/team-resumed', {
                        teamId: fresh.id,
                        reason: args.resumeReason ?? '',
                    });
                }
                const dependencies = args.dependencies ?? [];
                for (const dependency of dependencies) {
                    if (!fresh.tasks.some((task) => task.id === dependency)) {
                        throw new Error(`dependency "${dependency}" does not exist in team "${fresh.name}"`);
                    }
                }
                if (args.assignee !== undefined)
                    requireMember(fresh, args.assignee);
                const kind = gate.kind ?? 'work';
                const objective = kind === 'review' || kind === 'requirements'
                    ? sanitizeReviewObjective(input.objective)
                    : input.objective;
                const acceptance = kind === 'review' || kind === 'requirements'
                    ? sanitizeReviewAcceptance(input.acceptance)
                    : input.acceptance;
                const task = {
                    id: `t${fresh.taskSeq + 1}`,
                    subject: args.subject,
                    description: args.description,
                    status: 'pending',
                    assignee: args.assignee,
                    dependencies,
                    attempt: 0,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                    kind,
                    ...input.round === undefined ? {} : { round: input.round },
                    ...objective === undefined ? {} : { objective },
                    ...input.inScope === undefined ? {} : { inScope: input.inScope },
                    ...input.outOfScope === undefined ? {} : { outOfScope: input.outOfScope },
                    ...acceptance === undefined ? {} : { acceptance },
                    ...input.verify === undefined ? {} : { verify: input.verify },
                    ...input.deliverables === undefined ? {} : { deliverables: input.deliverables },
                    ...input.nonGoals === undefined ? {} : { nonGoals: input.nonGoals },
                    ...input.reviewedTaskId === undefined ? {} : { reviewedTaskId: input.reviewedTaskId },
                    ...input.sourceTaskId === undefined ? {} : { sourceTaskId: input.sourceTaskId },
                    ...input.sourceFindingIds === undefined ? {} : { sourceFindingIds: input.sourceFindingIds },
                    ...input.coverageOf === undefined ? {} : { coverageOf: input.coverageOf },
                };
                fresh.taskSeq += 1;
                fresh.tasks.push(task);
                await writeTeam(stateRoot, fresh);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/task-created', {
                    teamId: fresh.id,
                    taskId: task.id,
                    subject: task.subject,
                    dependencies: task.dependencies,
                    ...task.assignee !== undefined ? { assignee: task.assignee } : {},
                    ...task.kind === undefined ? {} : { kind: task.kind },
                    ...task.round === undefined ? {} : { round: task.round },
                });
                return {
                    task_id: task.id,
                    subject: task.subject,
                    status: task.status,
                    kind: taskKindOf(task),
                    ...task.assignee !== undefined ? { assignee: task.assignee } : {},
                };
            });
            await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
            return created;
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_reassign_task',
        description: 'Atomically retry, reassign, or let the captain take over one ready unfinished/failed task. The old attempt is revoked before its member is interrupted, so late updates cannot overwrite the new owner. Use assignee="captain" only when you will finish that task in this turn; a captain can own only one unfinished takeover at a time, and an unfinished takeover returns to the member pool when the captain becomes idle.',
        parameters: {
            task_id: { type: 'string', required: true, description: 'Task to retry/reassign.' },
            assignee: { type: 'string', required: true, description: 'Active member name, or "captain" for captain takeover.' },
            reason: { type: 'string', description: 'Why the task is being retried or reassigned.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    task_id: { type: 'string', required: true },
                    previous_assignee: { type: 'string', required: true },
                    assignee: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    attempt: { type: 'number', required: true },
                    attempt_id: { type: 'string' },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `Task ${value.task_id} reassigned ${value.previous_assignee || 'unassigned'} → ${value.assignee} (attempt ${value.attempt}, status ${value.status}${value.attempt_id ? `, attempt_id ${value.attempt_id}` : ''}).`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const target = args.assignee.trim();
            if (target === '')
                throw new Error('reassignment assignee must not be empty');
            const revoked = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const task = requireTask(fresh, args.task_id);
                if (task.status === 'completed')
                    throw new Error(`completed task ${task.id} is immutable and cannot be reassigned`);
                if (task.kind === 'review') {
                    const independenceError = reviewAssigneeError(fresh.tasks, task.reviewedTaskId, target);
                    if (independenceError !== undefined)
                        throw new Error(independenceError);
                }
                if (task.reassigning === true) {
                    const previousMember = fresh.members.find(member => member.id === task.handoffFromMemberId && member.stopping === true);
                    if (task.assignee !== target || previousMember === undefined)
                        throw new Error(`task ${task.id} is already being reassigned`);
                    return { previousAssignee: previousMember.name, previousMember: { ...previousMember }, handoffId: task.handoffId };
                }
                const targetMember = target === CAPTAIN_KEY ? undefined : requireMember(fresh, target);
                if (target === CAPTAIN_KEY) {
                    const busy = captainOpenTask(fresh, task.id);
                    if (busy !== undefined) {
                        throw new Error(`captain is busy with ${busy.id}; complete or reassign it before taking over ${task.id}`);
                    }
                    const pending = unsatisfiedDependencies(fresh.tasks, task.dependencies);
                    if (pending.length > 0) {
                        throw new Error(`task ${task.id} is blocked by unfinished dependencies: ${pending.join(', ')} — complete them before captain takeover`);
                    }
                }
                else if (targetMember !== undefined) {
                    const busy = memberOpenTask(fresh, targetMember.name, task.id);
                    if (busy !== undefined) {
                        throw new Error(`member "${targetMember.name}" is busy with ${busy.id}; finish or reassign it first`);
                    }
                }
                const previousAssignee = task.assignee ?? '';
                const previousMember = (task.status !== 'claimed' && task.status !== 'in_progress')
                    || task.assignee === undefined || task.assignee === CAPTAIN_KEY
                    ? undefined
                    : fresh.members.find(member => member.name === task.assignee && member.status !== 'removed');
                const progress = previousMember !== undefined && previousMember.name !== target && target !== CAPTAIN_KEY
                    ? task.output?.trim() : undefined;
                invalidateTaskAttempt(task, target, true);
                if (progress && previousMember !== undefined) {
                    const text = progress.length <= HANDOFF_PROGRESS_LIMIT ? progress
                        : progress.slice(0, HANDOFF_PROGRESS_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
                    task.handoffProgress = { from: previousMember.name, attempt: task.attempt ?? 0, to: target, text };
                }
                if (previousMember !== undefined) {
                    previousMember.stopping = true;
                    task.handoffFromMemberId = previousMember.id;
                    await discardMailboxMessages(stateRoot, fresh.id, previousMember.name, (await readUnreadMailbox(stateRoot, fresh.id, previousMember.name)).map(message => message.id));
                }
                await writeTeam(stateRoot, fresh);
                return {
                    previousAssignee,
                    previousMember: previousMember === undefined ? undefined : { ...previousMember },
                    handoffId: task.handoffId,
                };
            });
            let quiescenceError;
            if (revoked.previousMember !== undefined) {
                try {
                    await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), [revoked.previousMember], exec.signal);
                }
                catch (error) {
                    quiescenceError = error;
                }
            }
            await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const task = requireTask(fresh, args.task_id);
                if (task.handoffId !== revoked.handoffId || task.assignee !== target || task.reassigning !== true) {
                    throw new Error(`task ${task.id} changed during reassignment; refusing to overwrite the newer state`);
                }
                task.reassigning = quiescenceError !== undefined;
                if (quiescenceError === undefined) {
                    const previous = fresh.members.find(member => member.id === revoked.previousMember?.id);
                    if (previous !== undefined)
                        delete previous.stopping;
                    delete task.handoffFromMemberId;
                }
                if (quiescenceError === undefined && target === CAPTAIN_KEY) {
                    beginTaskAttempt(task, CAPTAIN_KEY);
                    // The captain is already in the turn that requested takeover; there
                    // is no later member claim handshake to move claimed -> in_progress.
                    task.status = 'in_progress';
                    task.updatedAt = Date.now();
                }
                await writeTeam(stateRoot, fresh);
                appendTeamEvent(ctx, captain.session, 'agent-teams/task-updated', {
                    teamId: fresh.id,
                    taskId: task.id,
                    status: task.status,
                    assignee: task.assignee,
                    ...args.reason === undefined ? {} : { output: `Reassigned: ${args.reason}` },
                });
            });
            if (quiescenceError !== undefined)
                throw quiescenceError;
            if (target !== CAPTAIN_KEY)
                await scheduler.kickMember(workspace, team.id, target, await liveLeadAnchorAgent(ctx, team, captain));
            const current = await readTeam(stateRoot, team.id);
            const task = current === undefined ? undefined : requireTask(current, args.task_id);
            if (task === undefined)
                throw new Error(`team "${team.name}" ended during reassignment`);
            return {
                task_id: task.id,
                previous_assignee: revoked.previousAssignee,
                assignee: task.assignee ?? '',
                status: task.status,
                attempt: task.attempt ?? 0,
                ...task.attemptId === undefined ? {} : { attempt_id: task.attemptId },
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_claim_task',
        description: 'Members claim their own ready task or read their existing attempt_id. Captains must use reassign_task to assign and wake a member; claim_task does not dispatch work. A member cannot own a second unfinished task. The returned attempt_id is required for updates and becomes stale after retry/reassignment.',
        parameters: {
            task_id: { type: 'string', required: true, description: 'The task id to claim.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    task_id: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    assignee: { type: 'string', required: true },
                    attempt: { type: 'number', required: true },
                    attempt_id: { type: 'string' },
                    task_details: { type: 'string', required: true },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Task ${value.task_id} claimed by ${value.assignee} (attempt ${value.attempt}${value.attempt_id ? `, attempt_id ${value.attempt_id}` : ''}, status ${value.status}).\n${value.task_details}`,
                }],
        },
        async execute(args, exec) {
            const caller = requireCaptain(exec);
            const workspace = workspaceOf(caller);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireParticipantTeam(ctx, workspace, config, caller);
            return withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
                const task = requireTask(fresh, args.task_id);
                if (task.reassigning === true) {
                    throw new Error(`task ${task.id} is being reassigned; wait for the handoff to finish`);
                }
                // The parameter is no longer published, but a gateway may still
                // materialize it and a model may restate its own member name. A blank
                // or self-valued assignee is harmless: it asks for exactly what a
                // claim does anyway.
                const requestedAssignee = legacyClaimAssignee(args);
                let assignee = task.assignee;
                if (identity.kind === 'captain') {
                    // A captain may read the capability of its already-started takeover,
                    // but must never create a member claim without dispatching it (#125).
                    if (requestedAssignee !== undefined || task.assignee !== CAPTAIN_KEY
                        || (task.status !== 'claimed' && task.status !== 'in_progress')) {
                        throw new Error('claim_task is for members claiming their own task; captains must use agent_teams_reassign_task to assign and wake a member');
                    }
                }
                else {
                    if (requestedAssignee !== undefined && requestedAssignee !== identity.name) {
                        throw new Error('members cannot set assignee when claiming a task');
                    }
                    if (assignee !== undefined && assignee !== identity.name) {
                        throw new Error(`task ${task.id} is assigned to "${assignee}", not you`);
                    }
                    assignee = identity.name;
                }
                if (task.kind === 'review') {
                    const independenceError = reviewAssigneeError(fresh.tasks, task.reviewedTaskId, assignee);
                    if (independenceError !== undefined)
                        throw new Error(independenceError);
                }
                // Authorization must happen before the idempotent return: another
                // member must not receive a false success for somebody else's task.
                if (task.status === 'claimed' || task.status === 'in_progress') {
                    if (assignee === undefined || task.assignee !== assignee) {
                        throw new Error(`task ${task.id} is already claimed by "${task.assignee ?? 'nobody'}"`);
                    }
                    return {
                        task_details: taskDetails(fresh, task),
                        task_id: task.id,
                        status: task.status,
                        assignee,
                        attempt: task.attempt ?? 0,
                        ...task.attemptId === undefined ? {} : { attempt_id: task.attemptId },
                    };
                }
                const pending = unsatisfiedDependencies(fresh.tasks, task.dependencies);
                if (pending.length > 0) {
                    throw new Error(`task ${task.id} is blocked by unfinished dependencies: ${pending.join(', ')} — complete them first`);
                }
                const transition = transitionError(task.status, 'claimed');
                if (transition !== undefined)
                    throw new Error(transition);
                if (assignee === undefined) {
                    throw new Error('claiming an unassigned task needs an assignee (claim on behalf of a member)');
                }
                const busy = memberOpenTask(fresh, assignee, task.id);
                if (busy !== undefined) {
                    throw new Error(`member "${assignee}" is busy with ${busy.id}; finish or reassign it first`);
                }
                const attemptId = beginTaskAttempt(task, assignee);
                await writeTeam(stateRoot, fresh);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), 'agent-teams/task-updated', {
                    teamId: fresh.id,
                    taskId: task.id,
                    status: task.status,
                    assignee: task.assignee,
                });
                return {
                    task_details: taskDetails(fresh, task),
                    task_id: task.id,
                    status: task.status,
                    assignee: task.assignee ?? '',
                    attempt: task.attempt ?? 0,
                    attempt_id: attemptId,
                };
            });
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_update_task',
        description: 'Update a task status/output. Members must supply the current attempt_id returned by claim_task; stale attempts are rejected after takeover/reassignment. Terminal results are immutable, but owners and the captain can append acceptanceResults/commandsRun/evidence_note as attributed supplemental evidence, without reclaiming or changing the verdict. A captain must use reassign_task(assignee="captain") before updating active member-owned work.',
        parameters: {
            task_id: { type: 'string', required: true, description: 'The task id to update.' },
            attempt_id: { type: 'string', description: 'Members must explicitly include the current attempt_id from their assignment/claim in EVERY update, including failed reviews with findings. If omitted, retry with the same current id; omission does not revoke the attempt.' },
            fencing_token: { type: 'string', description: 'Required for a member writing against an attempt revived by an explicit resume. Copy fencing_token from the [AgentTeams resumed] prompt. Superseded turns without the current token are rejected.' },
            status: {
                type: 'string',
                enum: ['in_progress', 'completed', 'failed', 'cancelled'],
                description: 'New status (in_progress, completed, failed, cancelled).',
            },
            output: { type: 'string', description: 'For in_progress, record a short progress note for a replacement worker. The final result is immutable after completion/failure.' },
            evidence_note: { type: 'string', description: 'Append-only supplementary observation on a terminal task. Does not reopen work or change the original result.' },
            verdict: {
                type: 'string',
                enum: ['pass', 'needs_revision', 'reject'],
                description: 'Required for completing requirements/review. needs_revision and reject must fail the task.',
            },
            findings: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        id: { type: 'string', required: true },
                        severity: { type: 'string', enum: ['low', 'medium', 'high', 'blocker'], required: true },
                        problem: { type: 'string', required: true },
                        requiredFix: { type: 'string', required: true },
                        file: { type: 'string' },
                        line: { type: 'number' },
                        resolved: { type: 'boolean' },
                    },
                },
                description: 'Structured review findings. Required when verdict is needs_revision or reject; each item needs id, severity, problem, and requiredFix.',
            },
            changedPaths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Workspace-relative POSIX paths changed by this implementation/repair.',
            },
            acceptanceResults: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        criterion: { type: 'string', required: true },
                        status: { type: 'string', enum: ['passed', 'failed'], required: true },
                        evidence: { type: 'string' },
                    },
                },
                description: 'Acceptance evidence in contract order: {criterion, status:"passed"|"failed", evidence?}. Supply one item per acceptance criterion.',
            },
            commandsRun: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        command: { type: 'string', required: true },
                        status: { type: 'string', enum: ['passed', 'failed'], required: true },
                        exitCode: { type: 'number' },
                        evidence: { type: 'string' },
                    },
                },
                description: 'Verification evidence in contract order: {command, status:"passed"|"failed", exitCode?, evidence?}. Supply one item per verify command.',
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    task_id: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    output: { type: 'string' },
                    attempt: { type: 'number', required: true },
                    attempt_id: { type: 'string' },
                    evidence_count: { type: 'number' },
                    follow_up: { type: 'string' },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Task ${value.task_id} attempt ${value.attempt} → ${value.status}${value.output !== undefined ? `\nOutput: ${value.output}` : ''}${value.evidence_count === undefined ? '' : `\nSupplemental evidence records: ${value.evidence_count}. Original result unchanged.`}${value.follow_up ? `\n${value.follow_up}` : ''}`,
                }],
        },
        async execute(args, exec) {
            const caller = requireCaptain(exec);
            const workspace = workspaceOf(caller);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireParticipantTeam(ctx, workspace, config, caller);
            let followUpMessage;
            const updated = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
                const task = requireTask(fresh, args.task_id);
                if (identity.kind === 'captain'
                    && task.assignee !== undefined
                    && task.assignee !== CAPTAIN_KEY
                    && !TERMINAL_TASK_STATUSES.includes(task.status)
                    && !(args.status === 'cancelled' && task.status === 'pending' && (task.attempt ?? 0) === 0 && task.reassigning !== true)) {
                    throw new Error(`task ${task.id} is owned by member "${task.assignee}"; call agent_teams_reassign_task with assignee="captain" before takeover`);
                }
                if (identity.kind === 'member') {
                    if (task.assignee !== identity.name) {
                        throw new Error(`task ${task.id} is assigned to "${task.assignee ?? 'nobody'}", not you`);
                    }
                    if (task.attemptId !== undefined && (args.attempt_id === undefined || args.attempt_id.trim() === '')) {
                        throw new Error(`missing attempt_id for task ${task.id}. Retry this update with attempt_id="${task.attemptId}" from your current assignment. This is a missing parameter, not a revoked attempt; do not restart the work or request reassignment.`);
                    }
                    if (task.attemptId !== undefined && args.attempt_id !== task.attemptId) {
                        throw new Error(`stale attempt for task ${task.id}: expected the current attempt_id; stop work and request fresh assignment`);
                    }
                    const fence = fresh.runtimeControl?.resume?.taskFencingTokens?.[task.id];
                    if (fence !== undefined && fence.attemptId === task.attemptId) {
                        const presented = args.fencing_token?.trim() ?? '';
                        if (presented === '')
                            throw new Error(`missing fencing_token for task ${task.id}: this attempt was revived by an explicit resume; copy fencing_token from the current [AgentTeams resumed] prompt`);
                        if (presented !== fence.token)
                            throw new Error(`stale fencing_token for task ${task.id}: a newer resume superseded this turn; stop writing and do not retry with an old token`);
                    }
                }
                if (TERMINAL_TASK_STATUSES.includes(task.status)) {
                    const appended = appendTaskEvidence(task, {
                        ...args, findings: parseFindings(args.findings), changedPaths: normalizeBlankOptionalTaskFields(args).changedPaths,
                        acceptanceResults: parseAcceptanceResults(args.acceptanceResults), commandsRun: parseCommandResults(args.commandsRun),
                    }, identity.name);
                    if (appended)
                        await writeTeam(stateRoot, fresh);
                    return {
                        evidence_count: task.supplementalEvidence?.length ?? 0,
                        task_id: task.id,
                        status: task.status,
                        attempt: task.attempt ?? 0,
                        ...task.attemptId === undefined ? {} : { attempt_id: task.attemptId },
                        ...task.output !== undefined ? { output: task.output } : {},
                    };
                }
                if (task.kind === 'review' && (args.status === 'completed' || args.verdict === 'pass')) {
                    const independenceError = reviewAssigneeError(fresh.tasks, task.reviewedTaskId, task.assignee);
                    if (independenceError !== undefined)
                        throw new Error(independenceError);
                }
                if (args.evidence_note?.trim())
                    throw new Error('evidence_note is for terminal tasks; record active work with output and structured evidence');
                // Blank optional list entries (e.g. changedPaths:[""]) must not be
                // persisted: hasValidQualityTaskFields rejects them on reload and
                // would brick the whole team state (issue #105 class).
                const input = normalizeBlankOptionalTaskFields(args);
                const findings = parseFindings(args.findings);
                const acceptanceResults = parseAcceptanceResults(args.acceptanceResults);
                const commandsRun = parseCommandResults(args.commandsRun);
                const gate = evaluateQualityCompletion(task, {
                    status: args.status,
                    output: args.output,
                    verdict: args.verdict,
                    findings,
                    changedPaths: input.changedPaths,
                    acceptanceResults,
                    commandsRun,
                });
                if (!gate.ok)
                    throw new Error(gate.error ?? 'update_task rejected by quality gates');
                if (args.status !== undefined) {
                    const transition = transitionError(task.status, args.status);
                    if (transition !== undefined)
                        throw new Error(transition);
                    task.status = args.status;
                }
                if (args.output !== undefined) {
                    task.output = args.output;
                    delete task.handoffProgress;
                }
                if (args.verdict !== undefined)
                    task.verdict = args.verdict;
                if (findings !== undefined)
                    task.findings = findings;
                if (input.changedPaths !== undefined)
                    task.changedPaths = input.changedPaths;
                if (acceptanceResults !== undefined)
                    task.acceptanceResults = acceptanceResults;
                if (commandsRun !== undefined)
                    task.commandsRun = commandsRun;
                // A passing gate is evidence about a revision: record which one, so a
                // later edit cannot leave the team advertising an unreviewed revision.
                bindClosingVerdict(workspace, fresh, task);
                task.updatedAt = Date.now();
                const priorDependencies = new Map(fresh.tasks.map(item => [item.id, [...item.dependencies]]));
                const followUp = (task.status === 'failed' && isQualityKind(taskKindOf(task)))
                    ? applyQualityFollowUp(fresh, task, (paths) => snapshotWorkspacePaths(workspace, paths), (path) => workspacePathExists(workspace, path))
                    : undefined;
                let followUpSummary;
                if ((followUp?.created.length ?? 0) > 0) {
                    const rewired = fresh.tasks.filter(item => priorDependencies.has(item.id) && JSON.stringify(priorDependencies.get(item.id)) !== JSON.stringify(item.dependencies));
                    followUpSummary = `Automatic quality follow-up for ${task.id}: ${followUp.created.map(item => `${item.id} (${item.kind}, owner=${item.assignee ?? 'unassigned'}, deps=${item.dependencies.join(',') || 'none'})`).join('; ')}.${rewired.length ? ` Updated dependencies: ${rewired.map(item => `${item.id} -> ${item.dependencies.join(',')}`).join('; ')}.` : ''} Use these tasks; do not create duplicate repair/review work.${followUp.excludedFindings === undefined ? '' : ` Findings on default-excluded paths were not turned into a contract and stay with the user: ${followUp.excludedFindings.join(', ')}.`}`;
                    followUpMessage = createMessage(CAPTAIN_KEY, CAPTAIN_KEY, followUpSummary);
                }
                if (followUp?.escalated === true) {
                    await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, createMessage(CAPTAIN_KEY, CAPTAIN_KEY, `Quality-gate loop escalated after ${task.id} (${task.kind ?? 'review'} verdict=${task.verdict}). Automatic repair/review stopped.${followUp.reason === undefined ? '' : ` Reason: ${followUp.reason}.`}${followUp.excludedFindings === undefined ? '' : ` Findings left for the user (default-excluded paths, not a member's to edit): ${followUp.excludedFindings.join(', ')}.`}`));
                }
                await writeTeam(stateRoot, fresh);
                if (followUpMessage !== undefined)
                    await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, followUpMessage);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), 'agent-teams/task-updated', {
                    teamId: fresh.id,
                    taskId: task.id,
                    status: task.status,
                    ...task.assignee !== undefined ? { assignee: task.assignee } : {},
                    ...task.output !== undefined ? { output: task.output } : {},
                    ...task.verdict === undefined ? {} : { verdict: task.verdict },
                    ...task.round === undefined ? {} : { round: task.round },
                });
                for (const created of followUp?.created ?? []) {
                    appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), 'agent-teams/task-created', {
                        teamId: fresh.id,
                        taskId: created.id,
                        subject: created.subject,
                        dependencies: created.dependencies,
                        ...created.assignee === undefined ? {} : { assignee: created.assignee },
                        ...created.kind === undefined ? {} : { kind: created.kind },
                        ...created.round === undefined ? {} : { round: created.round },
                    });
                }
                return {
                    ...followUpSummary === undefined ? {} : { follow_up: followUpSummary },
                    task_id: task.id,
                    status: task.status,
                    attempt: task.attempt ?? 0,
                    ...task.attemptId === undefined ? {} : { attempt_id: task.attemptId },
                    ...task.output !== undefined ? { output: task.output } : {},
                };
            });
            if (followUpMessage !== undefined) {
                const captain = nearestLiveLead(ctx, team);
                if (captain !== undefined && steerCaptainReport(captain, CAPTAIN_KEY, followUpMessage.content, mailboxPrompt(team.id, CAPTAIN_KEY, [followUpMessage]))) {
                    await withTeamLock(teamLockKey(stateRoot, team.id), () => markMailboxDelivered(stateRoot, team.id, CAPTAIN_KEY, [followUpMessage.id]));
                }
            }
            await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, caller));
            return updated;
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_amend_task',
        description: 'Captain-only controlled contract amendment for one non-terminal quality task: replace a wrong objective/acceptance/verify/inScope/outOfScope when the original contract makes honest completion impossible (for example a verify command that cannot pass, or an inScope that forbids the file the objective names). The amendment is appended to the task\'s revisions ledger with previous values and the reason, and is rejected once a review/requirements task has passed judgment on this task. Members cannot amend contracts; the implementer re-reads the amended contract before its next quality gate. Lists are full replacements, not deltas.',
        parameters: {
            task_id: { type: 'string', required: true, description: 'Task whose contract is being amended.' },
            reason: { type: 'string', required: true, description: 'Why the current contract is wrong; recorded in the revisions ledger.' },
            objective: { type: 'string', description: 'Replacement objective.' },
            acceptance: { type: 'array', items: { type: 'string' }, description: 'Replacement acceptance criteria (full list, not a delta).' },
            verify: { type: 'array', items: { type: 'string' }, description: 'Replacement verification commands (full list, not a delta).' },
            inScope: { type: 'array', items: { type: 'string' }, description: 'Replacement workspace-relative inScope paths (full list).' },
            outOfScope: { type: 'array', items: { type: 'string' }, description: 'Replacement workspace-relative outOfScope paths (full list).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    task_id: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    revised_fields: { type: 'string', required: true },
                    revision_count: { type: 'number', required: true },
                    contract: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `Task ${value.task_id} contract amended (${value.revised_fields}); ${value.revision_count} revision(s) on record, status ${value.status}. New contract: ${value.contract}`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const amended = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const task = requireTask(fresh, args.task_id);
                const input = {
                    ...args.objective === undefined ? {} : { objective: args.objective },
                    ...args.acceptance === undefined ? {} : { acceptance: args.acceptance },
                    ...args.verify === undefined ? {} : { verify: args.verify },
                    ...args.inScope === undefined ? {} : { inScope: args.inScope },
                    ...args.outOfScope === undefined ? {} : { outOfScope: args.outOfScope },
                };
                const result = amendTaskContract(fresh, task, normalizeBlankOptionalTaskFields(input), CAPTAIN_KEY, args.reason);
                if (!result.ok || result.task === undefined) {
                    throw new Error(result.error ?? 'amend_task rejected by quality gates');
                }
                Object.assign(task, result.task);
                task.updatedAt = Date.now();
                await writeTeam(stateRoot, fresh);
                return {
                    taskId: task.id,
                    status: task.status,
                    fields: result.revision?.fields ?? [],
                    revisionCount: task.revisions?.length ?? 0,
                    contract: {
                        ...task.objective === undefined ? {} : { objective: task.objective },
                        ...task.acceptance === undefined ? {} : { acceptance: task.acceptance },
                        ...task.verify === undefined ? {} : { verify: task.verify },
                        ...task.inScope === undefined ? {} : { inScope: task.inScope },
                        ...task.outOfScope === undefined ? {} : { outOfScope: task.outOfScope },
                    },
                };
            });
            appendTeamEvent(ctx, captainSessionOf(ctx, team.captainSessionId, captain.session), 'agent-teams/task-amended', {
                teamId: team.id,
                taskId: amended.taskId,
                fields: amended.fields,
                reason: args.reason,
            });
            return {
                task_id: amended.taskId,
                status: amended.status,
                revised_fields: amended.fields.join(', '),
                revision_count: amended.revisionCount,
                contract: JSON.stringify(amended.contract),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_send_message',
        description: 'Send coordination or current-task guidance directly to the captain or a teammate. A running recipient receives it at the next model step; an idle recipient wakes. Messages are durably retained until read. Use task creation/reassignment for a new unit of work, not repeated status nudges.',
        parameters: {
            source_task_id: { type: 'string', description: 'Sender task, NOT the recipient task. Members include it with source_attempt_id. Captains sending guidance normally omit both source fields.' },
            source_attempt_id: { type: 'string', description: 'Sender execution capability paired with source_task_id. Stale reports are rejected. Omit for ordinary captain guidance.' },
            fencing_token: { type: 'string', description: 'Required when reporting against an attempt revived by an explicit resume; copy it from the [AgentTeams resumed] prompt. Reports from superseded turns are rejected.' },
            to: { type: 'string', required: true, description: 'Recipient: "captain" or a member name.' },
            content: { type: 'string', required: true, description: 'The message text.' },
            from: { type: 'string', description: 'Sender (defaults to the caller: the captain, or the calling member).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    message_id: { type: 'string', required: true },
                    from: { type: 'string', required: true },
                    to: { type: 'string', required: true },
                    delivered: { type: 'string', required: true, description: 'live (accepted by the live captain), wake (member recipient woken), mailbox (durable inbox only), or duplicate (same message already retained).' },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Message ${value.message_id} ${value.from} → ${value.to} delivered via ${value.delivered}.`,
                }],
        },
        async execute(args, exec) {
            const caller = requireCaptain(exec);
            const workspace = workspaceOf(caller);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireParticipantTeam(ctx, workspace, config, caller);
            const to = args.to.trim();
            const prepared = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const { team: fresh, identity } = await requireFreshParticipant(ctx, stateRoot, team.id, caller.id);
                const from = identity.name;
                // `from` may only be the caller's own identity: impersonating another
                // member (or the captain) would poison the mailbox and event records.
                if (args.from !== undefined && args.from !== from) {
                    throw new Error(`agent_teams_send_message: "from" must be your own identity ("${from}"), not "${args.from}"`);
                }
                const sourceTaskId = args.source_task_id?.trim() || undefined;
                const sourceAttemptId = args.source_attempt_id?.trim() || undefined;
                if ((sourceTaskId === undefined) !== (sourceAttemptId === undefined))
                    throw new Error('send_message requires source_task_id and source_attempt_id together');
                const source = sourceTaskId === undefined
                    ? identity.kind === 'member' ? memberOpenTask(fresh, identity.name) ?? fresh.tasks.filter(item => item.assignee === identity.name && item.attemptId !== undefined).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined
                    : requireTask(fresh, sourceTaskId);
                if (sourceTaskId !== undefined && (source?.assignee !== identity.name || source.attemptId !== sourceAttemptId)) {
                    throw new Error('stale or foreign source attempt; stop sending results from the revoked task');
                }
                if (identity.kind === 'member' && source !== undefined) {
                    const fence = fresh.runtimeControl?.resume?.taskFencingTokens?.[source.id];
                    if (fence !== undefined && fence.attemptId === source.attemptId) {
                        const presented = args.fencing_token?.trim() ?? '';
                        if (presented === '')
                            throw new Error(`missing fencing_token when reporting for revived task ${source.id}; copy it from the current [AgentTeams resumed] prompt`);
                        if (presented !== fence.token)
                            throw new Error(`stale fencing_token when reporting for task ${source.id}: a newer resume superseded this turn`);
                    }
                }
                const sourceFields = source?.attemptId === undefined ? {} : { sourceTaskId: source.id, sourceAttemptId: source.attemptId, sourceTaskStatus: source.status };
                const owned = to === CAPTAIN_KEY ? undefined : memberOpenTask(fresh, requireMember(fresh, to).name);
                const duplicate = (await readMailbox(stateRoot, fresh.id, to)).find(message => message.from === from
                    && message.content === args.content && message.taskId === owned?.id && message.attemptId === owned?.attemptId
                    && message.sourceTaskId === sourceFields.sourceTaskId && message.sourceAttemptId === sourceFields.sourceAttemptId && message.sourceTaskStatus === sourceFields.sourceTaskStatus
                    && isCurrentMail(fresh, message) && (message.attemptId !== undefined || message.sourceAttemptId !== undefined || message.readAt === undefined));
                if (duplicate !== undefined)
                    return { kind: 'duplicate', message: duplicate, from };
                if (to === CAPTAIN_KEY) {
                    const message = { ...createMessage(from, CAPTAIN_KEY, args.content), ...sourceFields, deliveryClaimedAt: Date.now() };
                    await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, message);
                    appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), 'agent-teams/message-sent', {
                        teamId: fresh.id,
                        messageId: message.id,
                        from,
                        to: CAPTAIN_KEY,
                        content: args.content,
                        ts: message.ts,
                    });
                    return { kind: 'captain', fresh, identity, message, from };
                }
                if (fresh.halted === true) {
                    throw new Error(`team "${fresh.name}" is halted; call agent_teams_resume before waking a member`);
                }
                const recipient = requireMember(fresh, to);
                const message = { ...createMessage(from, recipient.name, args.content), ...sourceFields, deliveryClaimedAt: Date.now(),
                    ...owned?.attemptId === undefined ? {} : { taskId: owned.id, attemptId: owned.attemptId },
                };
                await appendMailbox(stateRoot, fresh.id, recipient.name, message);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, caller.session), 'agent-teams/message-sent', {
                    teamId: fresh.id,
                    messageId: message.id,
                    from,
                    to: recipient.name,
                    content: args.content,
                    ts: message.ts,
                });
                return { kind: 'member', fresh, identity, message, from, recipient };
            });
            if (prepared.kind === 'duplicate')
                return { message_id: prepared.message.id, from: prepared.from, to: prepared.message.to, delivered: 'duplicate' };
            // Resolve a live lead only after releasing the state lock: the recorded
            // captain while resident, otherwise the nearest live fork descendant, so
            // a human working in a fork still receives member reports. The plugin
            // mailbox is already durable if no lead session is live.
            const captain = nearestLiveLead(ctx, prepared.fresh);
            if (prepared.kind === 'captain') {
                let delivered = 'mailbox';
                if (captain !== undefined && prepared.identity.kind === 'member') {
                    delivered = steerCaptainReport(captain, prepared.from, args.content, mailboxPrompt(prepared.fresh.id, CAPTAIN_KEY, [prepared.message])) ? 'live' : 'mailbox';
                }
                if (delivered === 'live') {
                    await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => (markMailboxDelivered(stateRoot, prepared.fresh.id, CAPTAIN_KEY, [prepared.message.id])));
                }
                else {
                    await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => (releaseMailboxDelivery(stateRoot, prepared.fresh.id, CAPTAIN_KEY, [prepared.message.id])));
                }
                return { message_id: prepared.message.id, from: prepared.from, to: CAPTAIN_KEY, delivered };
            }
            let delivered = 'mailbox';
            if (captain !== undefined) {
                const text = mailboxPrompt(prepared.fresh.id, prepared.recipient.name, [prepared.message]);
                const accepted = await dispatchMember(captain, prepared.fresh.id, prepared.recipient.name, text, exec.signal, 'steer', prepared.message.attemptId);
                delivered = accepted ? 'wake' : 'mailbox';
                if (accepted) {
                    await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => (markMailboxDelivered(stateRoot, prepared.fresh.id, prepared.recipient.name, [prepared.message.id])));
                }
            }
            if (delivered === 'mailbox') {
                await withTeamLock(teamLockKey(stateRoot, prepared.fresh.id), () => (releaseMailboxDelivery(stateRoot, prepared.fresh.id, prepared.recipient.name, [prepared.message.id])));
            }
            return {
                message_id: prepared.message.id,
                from: prepared.from,
                to: prepared.recipient.name,
                delivered,
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_status',
        description: 'Team snapshot: members with live activity and tasks with status/assignee/dependencies/output. Captains also see every team mailbox; members see only their own inbox. Use after mailbox progress deliveries or for an explicit status request. After dispatch, end your turn while members work; do not repeatedly poll.',
        parameters: {},
        output: {
            schema: { type: 'object', additionalProperties: true, properties: {} },
            render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
        },
        async execute(_args, exec) {
            const caller = requireCaptain(exec);
            const workspace = workspaceOf(caller);
            const stateRoot = stateRootOf(workspace, config);
            const located = await requireParticipantTeam(ctx, workspace, config, caller);
            if (await sessionLeadsTeamAsync(ctx, located, caller.id)) {
                await scheduler.kickTeam(workspace, located.id, await memberOperationParent(ctx, located, caller));
            }
            const { team, identity, captainInbox, ownInbox, memberInboxes, mailboxWarnings, mailboxWarningCount, } = await withTeamLock(teamLockKey(stateRoot, located.id), async () => {
                // Authorize and read mail under the same lock. A team name can be
                // reused while the worker audits the previously captured state.
                const { team, identity } = await requireFreshParticipant(ctx, stateRoot, located.id, caller.id);
                const mailboxWarnings = [];
                let mailboxWarningCount = 0;
                const reportMalformed = (agentKey) => (lineNumber) => {
                    mailboxWarningCount += 1;
                    if (mailboxWarnings.length < 10)
                        mailboxWarnings.push(`${agentKey} mailbox line ${lineNumber}`);
                };
                const captainInbox = identity.kind === 'captain'
                    ? (await readCurrentMailboxLocked(stateRoot, team, CAPTAIN_KEY, reportMalformed(CAPTAIN_KEY))).slice(0, 10)
                    : [];
                let ownInbox = [];
                const memberInboxes = {};
                for (const member of team.members) {
                    if (member.status === 'removed' || (identity.kind === 'member' && member.name !== identity.name))
                        continue;
                    const messages = await readCurrentMailboxLocked(stateRoot, team, member.name, reportMalformed(member.name));
                    if (identity.kind === 'member')
                        ownInbox = messages.slice(0, 10);
                    if (messages.length > 0) {
                        memberInboxes[member.name] = {
                            count: messages.length,
                            latest: messages[messages.length - 1]?.content.slice(0, 200) ?? '',
                        };
                    }
                }
                return { team, identity, captainInbox, ownInbox, memberInboxes, mailboxWarnings, mailboxWarningCount };
            });
            const activity = memberActivity(ctx, team.members.map((member) => member.id));
            const audit = await auditor.audit(workspace, team, stateRoot);
            const members = team.members
                .filter((member) => member.status !== 'removed')
                .map((member) => {
                const route = effectiveMemberRoute(member);
                return {
                    name: member.name,
                    role: member.role ?? '',
                    provider: route.provider,
                    model: route.model,
                    reasoning_effort: route.reasoningEffort ?? '',
                    tool_policy: member.toolPolicy ?? '',
                    status: member.status,
                    activity: member.id !== '' ? (activity.get(member.id) ?? 'unknown') : 'unspawned',
                    paused: isMemberSupervisionPaused(team, member.name),
                    ...(isMemberSupervisionPaused(team, member.name) && team.supervision?.members?.[member.name]?.pausedAt !== undefined ? { paused_at: team.supervision.members[member.name].pausedAt } : {}),
                    ...member.spawnError === undefined ? {} : { spawn_error: member.spawnError },
                };
            });
            const tasks = team.tasks.map((task) => ({
                id: task.id,
                subject: task.subject,
                status: task.status,
                assignee: task.assignee ?? '',
                priority: task.priority ?? 'normal',
                ...task.humanReview === undefined ? {} : {
                    human_review: {
                        required: task.humanReview.required,
                        state: task.humanReview.state,
                        ...task.humanReview.revision === undefined ? {} : { revision: task.humanReview.revision },
                        ...task.humanReview.reviewedAt === undefined ? {} : { reviewed_at: task.humanReview.reviewedAt },
                        ...task.humanReview.reviewer === undefined ? {} : { reviewer: task.humanReview.reviewer },
                        ...task.humanReview.editedAt === undefined ? {} : { edited_at: task.humanReview.editedAt },
                    },
                },
                dependencies: task.dependencies,
                attempt: task.attempt ?? 0,
                attempt_id: task.attemptId ?? '',
                reassigning: task.reassigning === true,
                kind: taskKindOf(task),
                ...task.round === undefined ? {} : { round: task.round },
                ...task.verdict === undefined ? {} : { verdict: task.verdict },
                ...task.supplementalEvidence === undefined ? {} : { supplemental_evidence: JSON.stringify(task.supplementalEvidence) },
                ...task.findingSourceTaskIds === undefined ? {} : { fixes: task.findingSourceTaskIds.join(',') },
                findings_open: (task.findings ?? []).filter((finding) => finding.resolved !== true).length,
                ...task.profileSeedId === undefined ? {} : { seed_id: task.profileSeedId },
                ...task.output !== undefined ? { output: task.output } : {},
            }));
            const coverage = buildCoverageMatrix([...new Set(team.tasks.flatMap((item) => item.coverageOf ?? []))], team.tasks).map((row) => ({
                goal_item: row.goal_item,
                task_ids: [...row.task_ids],
                status: row.status,
                ...row.evidence === undefined ? {} : { evidence: row.evidence },
            }));
            const deliveryCheck = canDeclareDelivery(team, audit);
            const officialConflict = identity.kind === 'captain' && isOfficialAgentTeamEnabled(ctx, caller);
            const delivery = {
                ok: deliveryCheck.ok,
                blockers: [...deliveryCheck.blockers],
                warnings: [
                    ...deliveryCheck.warnings,
                    ...officialConflict ? ['Official DSH Agent teamwork mode is also enabled on this session; disable one to avoid competing task boards.'] : [],
                ],
            };
            const loop = describeQualityLoop(team, audit);
            const rc = effectiveRuntimeControl(team);
            const result = {
                team_id: team.id,
                team_name: team.name,
                description: team.description ?? '',
                phase: team.phase ?? 'running',
                halted: loop.halted,
                paused: isTeamPaused(team),
                supervision: {
                    revision: team.supervision?.revision ?? 0,
                    paused_members: team.members.filter(member => member.status !== 'removed' && isMemberSupervisionPaused(team, member.name)).map(member => member.name),
                    pending_human_review: team.tasks.filter(task => task.humanReview?.required === true && task.humanReview.state === 'pending').map(task => task.id),
                    pending_rework: team.tasks.filter(task => task.humanReview?.required === true && task.humanReview.state === 'rework_requested').map(task => task.id),
                },
                ...team.runtimeControl === undefined ? {} : {
                    runtime_control: {
                        status: rc.status,
                        revision: rc.revision,
                        epoch: rc.epoch,
                        ...rc.ownerRestarted === true ? { owner_restarted: true } : {},
                        ...rc.error === undefined ? {} : { error: rc.error },
                    },
                },
                escalated: loop.escalated,
                loop_state: loop.state,
                loop_summary: loop.summary,
                deliverable: loop.deliverable,
                coverage,
                delivery,
                ...team.profile === undefined ? {} : {
                    profile: {
                        name: team.profile.name,
                        ...team.profile.protocol === undefined
                            ? {}
                            : { protocol: team.profile.protocol.slice(0, 240) },
                        ...team.profile.taskPlanning === undefined ? {} : { task_planning: team.profile.taskPlanning },
                    },
                },
                viewer: identity.name,
                members,
                tasks,
                captain_inbox: captainInbox.map((message) => ({
                    from: message.from,
                    content: mailboxContent(message),
                    ts: message.ts,
                })),
                member_inbox: ownInbox.map(message => ({ from: message.from, content: mailboxContent(message), ts: message.ts })),
                member_inboxes: memberInboxes,
                mailbox_warnings: mailboxWarnings,
                mailbox_warning_count: mailboxWarningCount,
            };
            const acknowledged = identity.kind === 'captain'
                ? captainInbox.map(message => message.id)
                : ownInbox.map(message => message.id);
            if (acknowledged.length > 0) {
                await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                    // Keep acknowledgement after the audit, and never write through
                    // the captured identity if the live team or recipient changed.
                    const current = await readTeam(stateRoot, team.id).catch(() => undefined);
                    if (current === undefined || current.captainSessionId !== team.captainSessionId || current.createdAt !== team.createdAt)
                        return;
                    const recipient = await participantIdentityOf(ctx, current, caller.id);
                    if (recipient?.kind !== identity.kind || recipient.name !== identity.name)
                        return;
                    await acknowledgeMailbox(stateRoot, team.id, recipient.name, acknowledged);
                });
            }
            return result;
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_resume',
        description: 'Explicitly resume a paused or halted team. Requires a non-empty reason. Paused teams revive unfinished members with preserved conversation history; halted teams schedule still-pending work without recreating cancelled tasks.',
        parameters: {
            reason: { type: 'string', required: true, description: 'Why the team is being resumed.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    status: { type: 'string', required: true },
                    team_id: { type: 'string', required: true },
                    reason: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: value.status === 'already_running'
                        ? `Team ${value.team_id} is already running.`
                        : `Team ${value.team_id} resumed (${value.reason}).`,
                }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            if (args.reason.trim() === '')
                throw new Error('resume requires a non-empty reason');
            // When paused/partial/restarted via runtimeControl, delegate to the full
            // durable resume path so open member attempts are revived with history.
            if (team.halted !== true && (isTeamPaused(team) || team.runtimeControl?.status === 'partial')) {
                const anchor = await liveLeadAnchorAgent(ctx, team, captain);
                const outcome = await resumeTeamWork({
                    ctx,
                    scheduler,
                    dispatchMember,
                    stateRoot,
                    teamId: team.id,
                    captain: anchor,
                    attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
                    reason: args.reason,
                    inFlightResumes,
                    signal: exec.signal,
                });
                return {
                    status: outcome.status === 'already_running' ? 'already_running' : 'resumed',
                    team_id: team.id,
                    reason: args.reason,
                };
            }
            const result = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                const resumed = resumeTeamState(fresh, args.reason);
                if (resumed.status === 'rejected')
                    throw new Error(resumed.error ?? 'resume rejected');
                if (resumed.status === 'resumed') {
                    fresh.halted = false;
                    fresh.haltedAt = undefined;
                    if (fresh.runtimeControl !== undefined) {
                        fresh.runtimeControl = {
                            ...fresh.runtimeControl,
                            status: 'running',
                            revision: fresh.runtimeControl.revision + 1,
                            epoch: fresh.runtimeControl.epoch + 1,
                            ownerId: PROCESS_RUNTIME_OWNER_ID,
                            updatedAt: Date.now(),
                        };
                    }
                    await writeTeam(stateRoot, fresh);
                    appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/team-resumed', {
                        teamId: fresh.id,
                        reason: args.reason,
                    });
                }
                return {
                    status: resumed.status,
                    team_id: fresh.id,
                    reason: args.reason,
                };
            });
            if (result.status === 'resumed')
                await scheduler.kickTeam(workspace, team.id, await liveLeadAnchorAgent(ctx, team, captain));
            return result;
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_delete',
        description: 'End and archive your team: interrupts members and moves the current tasks and mailboxes out of active state for later inspection. Use when the work is done or explicitly abandoned. A same-name archive replaces its previous generation.',
        parameters: {},
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    deleted: { type: 'boolean', required: true },
                    team_name: { type: 'string', required: true },
                },
            },
            render: (args, value) => [{
                    type: 'text',
                    text: `Team "${value.team_name}" ended and archived.`,
                }],
        },
        async execute(_args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const stateRoot = stateRootOf(workspace, config);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const members = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                // Include previously removed members so deleting a pre-fix team also
                // retires durable catalog entries left behind by remove_member.
                const roster = fresh.members.map(member => ({ ...member }));
                for (const member of fresh.members) {
                    await discardMailboxMessages(stateRoot, fresh.id, member.name, (await readUnreadMailbox(stateRoot, fresh.id, member.name)).map(message => message.id));
                    if (member.status === 'removed')
                        continue;
                    member.status = 'removed';
                    for (const task of fresh.tasks) {
                        if (task.assignee === member.name && !TERMINAL_TASK_STATUSES.includes(task.status))
                            invalidateTaskAttempt(task);
                    }
                }
                await writeTeam(stateRoot, fresh);
                return roster;
            });
            await recordRetiredMemberIds(stateRoot, members.map(member => member.id));
            await stopTeamMemberActivations(ctx, await memberOperationParent(ctx, team, captain), members, exec.signal);
            await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                const fresh = await requireFreshCaptainTeam(ctx, stateRoot, team.id, captain.id);
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, captain.session), 'agent-teams/team-deleted', {
                    teamId: fresh.id,
                });
                // Archive, not delete: tasks (with their dependency graph) and the
                // mailboxes stay on disk for later review and dependency rebuilds.
                await archiveTeamDir(stateRoot, fresh.id);
            });
            return { deleted: true, team_name: team.name };
        },
    }));
    // Per-agent controls. These tools are captain-only (MEMBER_TOOL_NAMES omits
    // them); the Web UI reaches the same runtime methods through authenticated routes.
    registerTeamTool(defineTool({
        name: 'agent_teams_stop_member',
        description: 'Stop one teammate without pausing the rest of the team. Cancels that member\'s pending, claimed and in-progress tasks (including review or integration work), discards unread inbox mail, interrupts its live turn, and notifies it that its old work must not continue. Other members keep running. Use retry_task or retry_member to restart cancelled work as a fresh attempt. Send request_id to make this control idempotent.',
        parameters: {
            member_name: { type: 'string', required: true, description: 'Active member name to stop.' },
            reason: { type: 'string', description: 'Optional reason recorded on cancelled tasks.' },
            request_id: { type: 'string', description: 'Optional idempotency key (letters, digits, . _ : -, up to 128 chars).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    ok: { type: 'boolean', required: true },
                    team_id: { type: 'string', required: true },
                    member_name: { type: 'string', required: true },
                    request_id: { type: 'string' },
                    replayed: { type: 'boolean', required: true },
                    cancelled_count: { type: 'number', required: true },
                    cancelled_task_ids: { type: 'array', required: true, items: { type: 'string' } },
                    interrupted: { type: 'boolean', required: true },
                    notified: { type: 'boolean', required: true },
                    runtime_status: { type: 'string', required: true },
                } },
            render: (_args, value) => [{ type: 'text', text: `Stopped member ${value.member_name}; cancelled ${value.cancelled_count} task(s)${value.replayed ? ' (replayed request)' : ''}. Runtime is ${value.runtime_status}; other members were not paused.` }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const result = await runtime.stopMember({
                workspace, teamId: team.id, memberName: args.member_name, captain, ...args.reason === undefined ? {} : { reason: args.reason }, ...args.request_id === undefined ? {} : { requestId: args.request_id }, signal: exec.signal,
            });
            return { ok: true, team_id: result.teamId, member_name: result.memberName, ...result.requestId === undefined ? {} : { request_id: result.requestId }, replayed: result.replayed, cancelled_count: result.cancelledCount, cancelled_task_ids: result.cancelledTasks.map(item => item.taskId), interrupted: result.interrupted, notified: result.notified, runtime_status: result.runtime.status };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_retry_task',
        description: 'Reset one failed or cancelled assigned task to pending and ask the scheduler to start a fresh attempt with its current assignee. Completed, running and already-pending tasks are refused; dependencies and quality gates must allow the retry. The previous attempt is revoked and prior result evidence is cleared so late updates are rejected. Send request_id to make this control idempotent.',
        parameters: {
            task_id: { type: 'string', required: true, description: 'Task id to retry.' },
            reason: { type: 'string', description: 'Optional reason for the manual retry.' },
            request_id: { type: 'string', description: 'Optional idempotency key.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    ok: { type: 'boolean', required: true },
                    team_id: { type: 'string', required: true },
                    request_id: { type: 'string' },
                    replayed: { type: 'boolean', required: true },
                    task_id: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    assignee: { type: 'string', required: true },
                    attempt: { type: 'number', required: true },
                    attempt_id: { type: 'string' },
                    started: { type: 'boolean', required: true },
                } },
            render: (_args, value) => [{ type: 'text', text: `Task ${value.task_id} reset for ${value.assignee}: status ${value.status}, attempt ${value.attempt}${value.started ? ' (started)' : ' (waiting for scheduler)'}${value.replayed ? ' [replayed request]' : ''}.` }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const result = await runtime.retryTask({
                workspace, teamId: team.id, taskId: args.task_id, captain, ...args.reason === undefined ? {} : { reason: args.reason }, ...args.request_id === undefined ? {} : { requestId: args.request_id }, signal: exec.signal,
            });
            const task = result.task;
            return { ok: true, team_id: result.teamId, ...result.requestId === undefined ? {} : { request_id: result.requestId }, replayed: result.replayed, task_id: task.taskId, status: task.status, assignee: task.assignee, attempt: task.attempt, ...task.attemptId === undefined ? {} : { attempt_id: task.attemptId }, started: task.started };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_retry_member',
        description: 'Retry every retryable failed or cancelled task assigned to one teammate, skipping completed, running, pending and gate-blocked tasks and reporting why. The scheduler starts fresh attempts for the reset tasks. Does not resume a paused/halted/staged team. Send request_id to make this control idempotent.',
        parameters: {
            member_name: { type: 'string', required: true, description: 'Active member whose assigned tasks should be retried.' },
            reason: { type: 'string', description: 'Optional reason for the manual retry.' },
            request_id: { type: 'string', description: 'Optional idempotency key.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    ok: { type: 'boolean', required: true },
                    team_id: { type: 'string', required: true },
                    member_name: { type: 'string', required: true },
                    request_id: { type: 'string' },
                    replayed: { type: 'boolean', required: true },
                    started_count: { type: 'number', required: true },
                    retried: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { task_id: { type: 'string', required: true }, status: { type: 'string', required: true }, assignee: { type: 'string', required: true }, attempt: { type: 'number', required: true }, attempt_id: { type: 'string' }, started: { type: 'boolean', required: true } } } },
                    skipped: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { task_id: { type: 'string', required: true }, status: { type: 'string', required: true }, code: { type: 'string', required: true }, message: { type: 'string', required: true } } } },
                } },
            render: (_args, value) => [{ type: 'text', text: `Member ${value.member_name}: ${value.retried.length} task(s) reset, ${value.started_count} started, ${value.skipped.length} skipped${value.replayed ? ' [replayed request]' : ''}.` }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const result = await runtime.retryMember({
                workspace, teamId: team.id, memberName: args.member_name, captain, ...args.reason === undefined ? {} : { reason: args.reason }, ...args.request_id === undefined ? {} : { requestId: args.request_id }, signal: exec.signal,
            });
            return { ok: true, team_id: result.teamId, member_name: result.memberName, ...result.requestId === undefined ? {} : { request_id: result.requestId }, replayed: result.replayed, started_count: result.startedCount, retried: result.retried.map(item => ({ task_id: item.taskId, status: item.status, assignee: item.assignee, attempt: item.attempt, ...item.attemptId === undefined ? {} : { attempt_id: item.attemptId }, started: item.started })), skipped: result.skipped.map(item => ({ task_id: item.taskId, status: item.status, code: item.code, message: item.message })) };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_agent_controls',
        description: 'Read the per-agent control snapshot for your team: each member\'s live status and whether stop/retry is allowed and why not, each task\'s attempt and retry eligibility, and recent direct messages with their delivery state (queued, sending, delivered, read, discarded or invalidated). Read-only. Use it before stop_member/retry_task/retry_member to inspect blockers.',
        parameters: {
            message_limit: { type: 'number', description: 'How many recent messages to include (1-500, default 100).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: {
                    ok: { type: 'boolean', required: true },
                    team_id: { type: 'string', required: true },
                    team_name: { type: 'string', required: true },
                    phase: { type: 'string', required: true },
                    runtime_status: { type: 'string', required: true },
                    revision: { type: 'number', required: true },
                    epoch: { type: 'number', required: true },
                    halted: { type: 'boolean', required: true },
                    paused: { type: 'boolean', required: true },
                    members: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { member_name: { type: 'string', required: true }, status: { type: 'string', required: true }, live_status: { type: 'string', required: true }, current_task_id: { type: 'string' }, can_stop: { type: 'boolean', required: true }, stop_blocked_by: { type: 'array', required: true, items: { type: 'string' } }, can_retry: { type: 'boolean', required: true }, retry_blocked_by: { type: 'array', required: true, items: { type: 'string' } } } } },
                    tasks: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { task_id: { type: 'string', required: true }, subject: { type: 'string', required: true }, status: { type: 'string', required: true }, assignee: { type: 'string' }, attempt: { type: 'number', required: true }, can_retry: { type: 'boolean', required: true }, retry_blocked_by: { type: 'array', required: true, items: { type: 'string' } } } } },
                    total_messages: { type: 'number', required: true },
                    truncated_messages: { type: 'boolean', required: true },
                    messages: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { message_id: { type: 'string', required: true }, from: { type: 'string', required: true }, to: { type: 'string', required: true }, delivery_state: { type: 'string', required: true }, request_id: { type: 'string' }, task_id: { type: 'string' } } } },
                } },
            render: (_args, value) => [{ type: 'text', text: `Team ${value.team_id} is ${value.runtime_status} (${value.phase}); ${value.members.length} member(s), ${value.tasks.length} task(s), ${value.total_messages} message(s)${value.truncated_messages ? ' (showing recent only)' : ''}.` }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const snapshot = await runtime.agentControls({ workspace, teamId: team.id, ...args.message_limit === undefined ? {} : { messageLimit: args.message_limit } });
            return {
                ok: true, team_id: snapshot.teamId, team_name: snapshot.teamName, phase: snapshot.phase, runtime_status: snapshot.runtime.status, revision: snapshot.runtime.revision, epoch: snapshot.runtime.epoch, halted: snapshot.runtime.halted, paused: snapshot.runtime.status === 'paused',
                members: snapshot.members.map(member => ({ member_name: member.memberName, status: member.status, live_status: member.liveStatus, ...member.currentTaskId === undefined ? {} : { current_task_id: member.currentTaskId }, can_stop: member.stop.eligible, stop_blocked_by: member.stop.disabledReasons.map(reason => reason.code), can_retry: member.retry.eligible, retry_blocked_by: member.retry.disabledReasons.map(reason => reason.code) })),
                tasks: snapshot.tasks.map(task => ({ task_id: task.taskId, subject: task.subject, status: task.status, ...task.assignee === undefined ? {} : { assignee: task.assignee }, attempt: task.attempt, can_retry: task.eligible, retry_blocked_by: task.disabledReasons.map(reason => reason.code) })),
                total_messages: snapshot.totalMessages, truncated_messages: snapshot.truncatedMessages,
                messages: snapshot.messages.map(message => ({ message_id: message.id, from: message.from, to: message.to, delivery_state: message.deliveryState, ...message.requestId === undefined ? {} : { request_id: message.requestId }, ...message.taskId === undefined ? {} : { task_id: message.taskId } })),
            };
        },
    }));
    registerTeamTool(defineTool({
        name: 'agent_teams_control_center',
        description: 'Team-scoped durable control center for the captain. Actions: snapshot (threads, unread counts, instruction history, notifications), create_thread / reply_thread / mark_thread_read (ordered redacted threads with mailbox delivery), list_instructions / edit_instruction (stage a new member or task instruction while the team is paused; it applies only when a later resume starts a new attempt), notifications / mark_notifications_read (completed tasks, stalled members, approvals awaiting the user). Credentials in text are redacted. Never rewrites a running attempt or a completed result.',
        parameters: {
            action: { type: 'string', required: true, enum: ['snapshot', 'create_thread', 'reply_thread', 'mark_thread_read', 'list_instructions', 'edit_instruction', 'notifications', 'mark_notifications_read'] },
            thread_id: { type: 'string', description: 'Thread id for reply_thread or mark_thread_read.' },
            title: { type: 'string', description: 'Optional thread title for create_thread.' },
            content: { type: 'string', description: 'Message text for create_thread or reply_thread. Secret-looking values are redacted before persistence.' },
            reply_to: { type: 'string', description: 'Optional message id being replied to; defaults to the thread root.' },
            participants: { type: 'array', items: { type: 'string' }, description: 'Thread recipients (user, captain, or active member names). The captain is added automatically.' },
            up_to_sequence: { type: 'number', description: 'Optional inclusive sequence to mark read for the captain; defaults to the latest message.' },
            target_kind: { type: 'string', enum: ['member', 'task'], description: 'Instruction target kind.' },
            target_id: { type: 'string', description: 'Member name or task id.' },
            instruction: { type: 'string', description: 'New authoritative instruction for edit_instruction.' },
            reason: { type: 'string', description: 'Audit reason for edit_instruction.' },
            expected_team_revision: { type: 'number', description: 'Optional optimistic concurrency revision for edit_instruction.' },
            request_id: { type: 'string', description: 'Optional idempotency key for create_thread, reply_thread or edit_instruction.' },
            notification_type: { type: 'string', enum: ['task_completed', 'member_stalled', 'approval_required'], description: 'Optional notification filter.' },
            unread_only: { type: 'boolean', description: 'Return unread notifications only.' },
            stalled_after_ms: { type: 'number', description: 'Age in milliseconds after which an open task with a member error counts as stalled (0..86400000).' },
            notification_ids: { type: 'array', items: { type: 'string' }, description: 'Notification ids to mark read.' },
            mark_all_read: { type: 'boolean', description: 'Mark every notification read.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, action: { type: 'string', required: true }, data: { type: 'object', required: true, additionalProperties: true, properties: {} } } },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify({ action: value.action, ...value.data }).slice(0, 12000) }],
        },
        async execute(args, exec) {
            const captain = requireCaptain(exec);
            const workspace = workspaceOf(captain);
            const team = await requireCaptainTeam(ctx, workspace, config, captain);
            const center = controlCenterFor(workspace, team.id);
            let data;
            switch (args.action) {
                case 'snapshot':
                    data = await center.snapshot();
                    break;
                case 'create_thread':
                    data = await center.createThread({ actor: 'captain', participants: args.participants ?? ['user'], ...args.title === undefined ? {} : { title: args.title }, content: args.content ?? '', ...args.request_id === undefined ? {} : { requestId: args.request_id } });
                    drainControlDeliveries();
                    break;
                case 'reply_thread':
                    data = await center.replyToThread({ threadId: args.thread_id ?? '', actor: 'captain', content: args.content ?? '', ...args.reply_to === undefined ? {} : { replyTo: args.reply_to }, ...args.request_id === undefined ? {} : { requestId: args.request_id } });
                    drainControlDeliveries();
                    break;
                case 'mark_thread_read':
                    data = await center.markThreadRead({ threadId: args.thread_id ?? '', reader: 'captain', ...args.up_to_sequence === undefined ? {} : { upToSequence: args.up_to_sequence } });
                    break;
                case 'list_instructions':
                    data = await center.listInstructions(args.target_kind === undefined || args.target_id === undefined ? {} : { target: { kind: args.target_kind, id: args.target_id } });
                    break;
                case 'edit_instruction':
                    data = await center.editInstruction({ target: { kind: args.target_kind ?? 'task', id: args.target_id ?? '' }, instruction: args.instruction ?? '', reason: args.reason ?? '', editedBy: 'captain', ...args.request_id === undefined ? {} : { requestId: args.request_id }, ...args.expected_team_revision === undefined ? {} : { expectedTeamRevision: args.expected_team_revision } });
                    break;
                case 'notifications':
                    await center.syncNotifications(args.stalled_after_ms === undefined ? {} : { stalledAfterMs: args.stalled_after_ms });
                    data = await center.listNotifications({ ...args.notification_type === undefined ? {} : { type: args.notification_type }, ...args.unread_only === undefined ? {} : { unreadOnly: args.unread_only } });
                    break;
                case 'mark_notifications_read':
                    data = await center.markNotificationsRead(args.mark_all_read === true ? { all: true } : { ...args.notification_ids === undefined ? {} : { ids: args.notification_ids } });
                    break;
                default: throw new Error('unsupported control-center action');
            }
            const plain = JSON.parse(JSON.stringify(data));
            return { ok: true, action: args.action, data: plain };
        },
    }));
    /* ---------------------- durable control center ------------------------ */
    const controlCenters = new Map();
    const controlCenterFor = (workspace, teamId) => {
        const stateRoot = stateRootOf(canonicalTeamWorkspace(workspace), config);
        const key = stateRoot + '\u0000' + teamId;
        const existing = controlCenters.get(key);
        if (existing !== undefined)
            return existing;
        const instance = new ControlCenter(stateRoot, teamId, {
            // Durable mailbox append is idempotent by mailboxMessageId. The follow-up
            // live wake is best effort and may be retried after a crash; it never
            // creates a second mailbox row or a second thread message.
            deliverMailbox: async ({ recipient, message }) => {
                let team;
                try {
                    team = await readTeam(stateRoot, teamId);
                }
                catch {
                    return false;
                }
                if (team === undefined)
                    return false;
                const captain = ctx.agents.get(team.captainSessionId);
                if (captain === undefined)
                    return false;
                if (recipient === CAPTAIN_KEY)
                    return steerCaptainReport(captain, 'user', message.content, mailboxPrompt(teamId, CAPTAIN_KEY, [message]));
                const member = team.members.find(candidate => candidate.name === recipient && candidate.status !== 'removed');
                if (member === undefined)
                    return false;
                return deliverToMember(ctx, captain, member.id, mailboxPrompt(teamId, member.name, [message]), new AbortController().signal, 'queue');
            },
            isMemberLive: async (_targetTeamId, memberName) => {
                try {
                    const member = (await readTeam(stateRoot, teamId))?.members.find(candidate => candidate.name === memberName);
                    // A loaded but idle agent is not making progress. Only a running
                    // child suppresses a stall alert; cold or parked members do not.
                    return member !== undefined && ctx.agents.get(member.id)?.status === 'running';
                }
                catch {
                    return false;
                }
            },
            onAudit: event => {
                observability.recordRuntimeStatus({ stateRoot, teamId, action: 'control-center-event', metadata: { eventAction: event.action.slice(0, 64), actor: event.actor.slice(0, 64) } });
            },
        });
        controlCenters.set(key, instance);
        return instance;
    };
    const drainControlDeliveries = () => {
        for (const [key, instance] of controlCenters) {
            void instance.flushDeliveries().catch((error) => {
                const teamId = key.slice(key.indexOf('\u0000') + 1);
                ctx.logger.warn(`agent-teams: queued control-center delivery failed for ${teamId}: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
    };
    // Live-member hydration validates saved filters against registered tools.
    const memberSelections = installMemberSelectionRuntime(ctx, config.stateDir, (workspace, teamId) => (scheduler.kickTeam(workspace, teamId)), retryPolicy, {
        authorize: async (input) => {
            const decision = await observability.authorizeFallbackRoute(input.stateRoot, input.teamId);
            if (!decision.allowed)
                return { allowed: false, state: decision.state, ...decision.reason === undefined ? {} : { reason: decision.reason } };
            return { allowed: true, state: decision.state };
        },
        record: input => {
            const status = input.outcome === 'switched' ? 'ok' : input.outcome === 'exhausted' ? 'error' : 'cancelled';
            const metadata = { outcome: input.outcome, failureCode: input.failureCode.slice(0, 64), fromProvider: input.from.provider, fromModel: input.from.model, ...input.to === undefined ? {} : { toProvider: input.to.provider, toModel: input.to.model }, ...input.detail === undefined ? {} : { detail: input.detail.slice(0, 240) } };
            observability.recordRuntimeStatus({ stateRoot: input.stateRoot, teamId: input.teamId, action: 'model-fallback-' + input.outcome, status, memberId: input.memberId, memberName: input.memberName, metadata });
        },
    });
    // Fallback policy reads and compare-and-swap updates share the team lock with
    // runtime control. Host route validation happens before persistence; the
    // resident member's controller is replaced only after the team write commits.
    const fallbackPolicyServiceFor = (workspace) => {
        const stateRoot = stateRootOf(canonicalTeamWorkspace(workspace), config);
        return new MemberFallbackPolicyService({
            ctx, stateRoot, selections: memberSelections,
            audit: event => {
                observability.recordRuntimeStatus({
                    stateRoot, teamId: event.teamId, action: 'fallback-policy-updated', status: 'ok',
                    memberId: event.memberId, memberName: event.memberName,
                    metadata: {
                        outcome: event.outcome, previousRevision: event.previousRevision, newRevision: event.newRevision,
                        routeCount: event.routeCount, liveUpdated: event.liveUpdated,
                    },
                });
            },
        });
    };
    const fallbackPolicies = async (input) => fallbackPolicyServiceFor(input.workspace).list(input.teamId);
    const updateMemberFallbackPolicy = async (input) => fallbackPolicyServiceFor(input.workspace).update({
        teamId: input.teamId, memberId: input.memberId, revision: input.revision, fallbackChain: input.fallbackChain,
    });
    const pauseTeam = async ({ workspace, teamId, captain, expectedRevision, signal }) => {
        const stateRoot = stateRootOf(workspace, config);
        try {
            const result = await pauseTeamWork({ ctx, stateRoot, teamId, captain, expectedRevision, signal });
            observability.recordRuntimeStatus({ stateRoot, teamId, action: 'team-paused', status: result.status === 'paused' || result.status === 'partial' ? 'ok' : 'pending', metadata: { controlStatus: String(result.status), alreadyPaused: result.alreadyPaused === true } });
            return result;
        }
        catch (error) {
            observability.recordRuntimeStatus({ stateRoot, teamId, action: 'team-paused', status: 'error', metadata: { outcome: 'error' } });
            throw error;
        }
    };
    const resumeTeam = async ({ workspace, teamId, captain, expectedRevision, requestId, reason, signal }) => {
        const stateRoot = stateRootOf(workspace, config);
        try {
            const result = await resumeTeamWork({
                ctx, scheduler, dispatchMember, stateRoot, teamId, captain,
                attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
                expectedRevision, requestId, reason, inFlightResumes, signal,
                // Two-phase durable handoff: the revision is reserved as applying in
                // the control-center store before the team write, then finalized only
                // after that write commits the new epoch. A crash between the two is
                // recognized by the epoch marker and never appends a second revision.
                beforeResumeCommit: async ({ team, epoch }) => {
                    await controlCenterFor(workspace, teamId).applyPendingInstructions(team, { epoch, by: 'user' });
                },
                afterResumeCommit: async ({ epoch }) => {
                    await controlCenterFor(workspace, teamId).finalizePendingInstructions({ epoch, by: 'user' });
                },
                // If the process died after the team write but before finalization, an
                // idempotent replay reconciles the receipt without waking anyone.
                afterAlreadyRunning: async ({ epoch }) => {
                    await controlCenterFor(workspace, teamId).finalizePendingInstructions({ epoch, by: 'user' });
                },
            });
            drainControlDeliveries();
            observability.recordRuntimeStatus({ stateRoot, teamId, action: 'team-resumed', ...requestId === undefined ? {} : { requestId }, metadata: { ok: result.ok === true } });
            return result;
        }
        catch (error) {
            observability.recordRuntimeStatus({ stateRoot, teamId, action: 'team-resumed', status: 'error', metadata: { outcome: 'error' } });
            throw error;
        }
    };
    const switchModels = ({ workspace, teamId, captain, expectedRevision, captainModel, members, signal }) => (switchTeamModels({
        ctx,
        selections: memberSelections,
        stateRoot: stateRootOf(workspace, config),
        teamId,
        captain,
        attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
        expectedRevision,
        captainModel,
        members,
        signal,
    }));
    const sendDirectMessage = ({ workspace, teamId, captain, to, content, requestId, signal }) => (sendDirectTeamMessage({
        ctx,
        dispatchMember,
        stateRoot: stateRootOf(workspace, config),
        teamId,
        captain,
        attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
        to,
        content,
        ...requestId === undefined ? {} : { requestId },
        signal,
    }));
    const stopMember = async ({ workspace: inputWorkspace, teamId, memberName, reason, requestId, captain, signal }) => {
        const workspace = canonicalTeamWorkspace(inputWorkspace);
        const result = await stopTeamMember({
            ctx,
            stateRoot: stateRootOf(workspace, config),
            teamId,
            memberName,
            ...reason === undefined ? {} : { reason },
            ...requestId === undefined ? {} : { requestId },
            ...captain === undefined ? {} : { captain },
            attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
            signal,
        });
        // Only the explicitly stopped member is settled; a governor-triggered stop reaches this same guarded control.
        try {
            await operations.onMemberSettled(workspace, teamId, memberName, 'cancelled');
        }
        catch (error) {
            ctx.logger.warn('agent-teams: could not persist budget settlement for ' + memberName + ': ' + String(error));
        }
        observability.recordRuntimeStatus({ stateRoot: stateRootOf(workspace, config), teamId, action: 'member-stopped', memberName, ...requestId === undefined ? {} : { requestId }, metadata: { replayed: result.replayed === true, cancelledTasks: Number(result.cancelledTasks ?? 0) } });
        return result;
    };
    const retryTask = ({ workspace, teamId, taskId, reason, requestId, captain, signal }) => (retryTeamTask({
        ctx,
        scheduler,
        stateRoot: stateRootOf(workspace, config),
        workspace,
        teamId,
        taskId,
        ...reason === undefined ? {} : { reason },
        ...requestId === undefined ? {} : { requestId },
        ...captain === undefined ? {} : { captain },
        attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
        signal,
    }));
    const retryMember = ({ workspace, teamId, memberName, reason, requestId, captain, signal }) => (retryTeamMember({
        ctx,
        scheduler,
        stateRoot: stateRootOf(workspace, config),
        workspace,
        teamId,
        memberName,
        ...reason === undefined ? {} : { reason },
        ...requestId === undefined ? {} : { requestId },
        ...captain === undefined ? {} : { captain },
        attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
        signal,
    }));
    const agentControls = ({ workspace, teamId, messageLimit }) => (buildAgentControlSnapshot({
        ctx,
        stateRoot: stateRootOf(workspace, config),
        teamId,
        ...messageLimit === undefined ? {} : { messageLimit },
    }));
    const compactMember = ({ workspace, teamId, memberName, signal }) => (compactTeamSession({
        ctx,
        selections: memberSelections,
        stateRoot: stateRootOf(workspace, config),
        teamId,
        memberName,
        attachCaptain: candidate => attachCaptainInWorkspace(workspace, candidate),
        signal,
    }));
    const reassignTaskFromUi = async ({ workspace, teamId, captain, taskId, assignee, reason, signal }) => {
        const stateRoot = stateRootOf(workspace, config);
        const target = assignee.trim();
        if (taskId.trim() === '' || target === '') {
            throw new RuntimeControlError(400, 'taskId and assignee are required');
        }
        const revoked = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh === undefined)
                throw new RuntimeControlError(404, `team "${teamId}" not found`);
            if (fresh.phase === 'staged')
                throw new RuntimeControlError(409, 'edit staged task assignees via the staged plan editor');
            const task = fresh.tasks.find(candidate => candidate.id === taskId);
            if (task === undefined)
                throw new RuntimeControlError(404, `task "${taskId}" not found`);
            if (task.status === 'completed')
                throw new RuntimeControlError(409, `completed task ${task.id} is immutable and cannot be reassigned`);
            if (task.kind === 'review') {
                const independenceError = reviewAssigneeError(fresh.tasks, task.reviewedTaskId, target);
                if (independenceError !== undefined)
                    throw new RuntimeControlError(409, independenceError);
            }
            if (target === CAPTAIN_KEY) {
                throw new RuntimeControlError(400, 'assign tasks to a team member from the UI; captain takeover requires a captain turn');
            }
            if (task.reassigning === true) {
                const previousMember = fresh.members.find(member => member.id === task.handoffFromMemberId && member.stopping === true);
                if (task.assignee !== target || previousMember === undefined) {
                    throw new RuntimeControlError(409, `task ${task.id} is already being reassigned`);
                }
                return {
                    team: structuredClone(fresh),
                    captainSessionId: fresh.captainSessionId,
                    previousAssignee: previousMember.name,
                    previousMember: { ...previousMember },
                    handoffId: task.handoffId,
                };
            }
            const targetMember = fresh.members.find(member => member.name === target && member.status !== 'removed');
            if (targetMember === undefined)
                throw new RuntimeControlError(404, `active member "${target}" not found`);
            const busy = fresh.tasks.find(candidate => candidate.id !== task.id && candidate.assignee === targetMember.name
                && (candidate.status === 'claimed' || candidate.status === 'in_progress'));
            if (busy !== undefined)
                throw new RuntimeControlError(409, `member "${targetMember.name}" is busy with ${busy.id}`);
            const previousAssignee = task.assignee ?? '';
            const previousMember = (task.status !== 'claimed' && task.status !== 'in_progress')
                || task.assignee === undefined || task.assignee === CAPTAIN_KEY
                ? undefined
                : fresh.members.find(member => member.name === task.assignee && member.status !== 'removed');
            const progress = previousMember !== undefined && previousMember.name !== target
                ? task.output?.trim()
                : undefined;
            invalidateTaskAttempt(task, target, true);
            if (progress && previousMember !== undefined) {
                const text = progress.length <= HANDOFF_PROGRESS_LIMIT
                    ? progress
                    : progress.slice(0, HANDOFF_PROGRESS_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
                task.handoffProgress = { from: previousMember.name, attempt: task.attempt ?? 0, to: target, text };
            }
            if (previousMember !== undefined) {
                previousMember.stopping = true;
                task.handoffFromMemberId = previousMember.id;
                await discardMailboxMessages(stateRoot, fresh.id, previousMember.name, (await readUnreadMailbox(stateRoot, fresh.id, previousMember.name)).map(message => message.id));
            }
            await writeTeam(stateRoot, fresh);
            return {
                team: structuredClone(fresh),
                captainSessionId: fresh.captainSessionId,
                previousAssignee,
                previousMember: previousMember === undefined ? undefined : { ...previousMember },
                handoffId: task.handoffId,
            };
        });
        let anchor = captain?.id === revoked.captainSessionId
            ? captain
            : ctx.agents.get(revoked.captainSessionId);
        if (anchor === undefined) {
            anchor = await attachCaptainInWorkspace(workspace, revoked.team);
        }
        let quiescenceError;
        if (revoked.previousMember !== undefined) {
            if (anchor !== undefined) {
                try {
                    await stopTeamMemberActivations(ctx, anchor, [revoked.previousMember], signal);
                }
                catch (error) {
                    quiescenceError = error;
                }
            }
            else if (revoked.previousMember.id !== '' && ctx.agents.get(revoked.previousMember.id) !== undefined) {
                quiescenceError = new RuntimeControlError(409, `captain session ${revoked.captainSessionId} could not be attached to stop previous assignee "${revoked.previousMember.name}"`);
            }
        }
        const updated = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh === undefined)
                throw new RuntimeControlError(404, `team "${teamId}" not found`);
            const task = fresh.tasks.find(candidate => candidate.id === taskId);
            if (task === undefined || task.handoffId !== revoked.handoffId || task.assignee !== target || task.reassigning !== true) {
                throw new RuntimeControlError(409, `task ${taskId} changed during reassignment`);
            }
            task.reassigning = quiescenceError !== undefined;
            if (quiescenceError === undefined) {
                const previous = fresh.members.find(member => member.id === revoked.previousMember?.id);
                if (previous !== undefined)
                    delete previous.stopping;
                delete task.handoffFromMemberId;
                if (reason !== undefined && reason.trim() !== '') {
                    task.output = `Reassigned: ${reason.trim()}`;
                }
            }
            await writeTeam(stateRoot, fresh);
            if (anchor !== undefined) {
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, anchor.session), 'agent-teams/task-updated', {
                    teamId: fresh.id,
                    taskId: task.id,
                    status: task.status,
                    assignee: task.assignee,
                    ...reason === undefined || reason.trim() === '' ? {} : { output: `Reassigned: ${reason.trim()}` },
                });
            }
            return { taskId: task.id, status: task.status, assignee: task.assignee ?? '' };
        });
        if (quiescenceError !== undefined) {
            if (quiescenceError instanceof RuntimeControlError)
                throw quiescenceError;
            throw new RuntimeControlError(409, quiescenceError instanceof Error ? quiescenceError.message : String(quiescenceError));
        }
        if (anchor !== undefined) {
            await scheduler.kickMember(workspace, teamId, target, anchor);
        }
        return {
            ok: true,
            taskId: updated.taskId,
            previousAssignee: revoked.previousAssignee,
            assignee: updated.assignee,
            status: updated.status,
        };
    };
    const archiveTeamFromUi = async ({ workspace, teamId, captain, signal }) => {
        const stateRoot = stateRootOf(workspace, config);
        const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh === undefined)
                throw new RuntimeControlError(404, `team "${teamId}" not found`);
            const roster = fresh.members.map(member => ({ ...member }));
            for (const member of fresh.members) {
                await discardMailboxMessages(stateRoot, fresh.id, member.name, (await readUnreadMailbox(stateRoot, fresh.id, member.name)).map(message => message.id));
                if (member.status === 'removed')
                    continue;
                member.status = 'removed';
                for (const task of fresh.tasks) {
                    if (task.assignee === member.name && !TERMINAL_TASK_STATUSES.includes(task.status))
                        invalidateTaskAttempt(task);
                }
            }
            await writeTeam(stateRoot, fresh);
            return { teamName: fresh.name, captainSessionId: fresh.captainSessionId, roster };
        });
        await recordRetiredMemberIds(stateRoot, prepared.roster.map(member => member.id));
        const anchor = captain?.id === prepared.captainSessionId
            ? captain
            : ctx.agents.get(prepared.captainSessionId);
        // Abort any active captain turn before draining children so a running turn
        // cannot observe the removing state and race the archive move.
        captain?.cancel({ kind: 'user' }, { keepInbox: true });
        if (anchor !== undefined && anchor !== captain) {
            anchor.cancel({ kind: 'user' }, { keepInbox: true });
        }
        if (anchor !== undefined) {
            try {
                await stopTeamMemberActivations(ctx, anchor, prepared.roster, signal);
            }
            catch (error) {
                throw new RuntimeControlError(409, error instanceof Error ? error.message : String(error));
            }
            // Close any trailing `subagent-settled` notification emitted during drain
            // and wait briefly for captain quiescence before moving the directory.
            anchor.cancel({ kind: 'user' }, { keepInbox: true });
            if (typeof anchor.whenIdle === 'function' && anchor.status !== 'idle') {
                let timer;
                try {
                    await Promise.race([
                        anchor.whenIdle(),
                        new Promise((resolve) => {
                            timer = setTimeout(resolve, 3_000);
                            timer.unref?.();
                        }),
                    ]);
                }
                finally {
                    if (timer !== undefined)
                        clearTimeout(timer);
                }
            }
        }
        if (captain !== undefined && captain !== anchor) {
            captain.cancel({ kind: 'user' }, { keepInbox: true });
        }
        await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            if (fresh === undefined)
                return;
            if (anchor !== undefined) {
                appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, anchor.session), 'agent-teams/team-deleted', {
                    teamId: fresh.id,
                });
            }
            await archiveTeamDir(stateRoot, fresh.id);
        });
        return { ok: true, teamId, teamName: prepared.teamName };
    };
    const stageTeamFromTemplate = async (input) => {
        const store = {
            ...config.templateStorePath === undefined ? {} : { path: config.templateStorePath },
            maxMembers: config.maxMembers,
        };
        const template = await getTemplate(input.templateId, store);
        if (template === undefined)
            throw new TeamTemplateError('not_found', `template "${input.templateId}" not found`);
        const captain = input.captain;
        const workspace = workspaceOf(captain);
        const stateRoot = stateRootOf(workspace, config);
        const requestedName = input.name !== undefined && input.name.trim() !== '' ? input.name.trim() : template.name;
        const teamId = sanitizeKey(requestedName);
        if (teamId === '')
            throw new TeamTemplateError('invalid', 'team name must contain at least one letter or digit');
        const description = input.description !== undefined && input.description.trim() !== ''
            ? input.description.trim()
            : template.definition.goal;
        const created = await withTeamLock(captainLockKey(stateRoot, captain.id), async () => {
            const current = await findTeamByParticipant(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session));
            if (current !== undefined) {
                const leads = await sessionLeadsTeamAsync(ctx, current, captain.id);
                const relationship = leads ? 'lead' : 'belong to';
                const guidance = leads
                    ? 'Use agent_teams_status and continue the existing team. End it only when the user explicitly wants a separate new team.'
                    : 'Continue your assigned member work and report to your captain; do not create a separate team.';
                throw new TeamTemplateError('conflict', `you already ${relationship} team "${current.name}" (id ${current.id}). ${guidance}`);
            }
            return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
                const existing = await readTeam(stateRoot, teamId);
                if (existing !== undefined) {
                    throw new TeamTemplateError('conflict', `team id "${teamId}" is taken by another captain — pick a different team name`);
                }
                return initializeProfileTeam({
                    ctx,
                    config,
                    memberSelections,
                    captain,
                    signal: input.signal,
                    stateRoot,
                    teamName: requestedName,
                    teamId,
                    profileName: `template:${template.id}`,
                    inlinePlan: templateToProfileConfig(template.definition, input.variables),
                    description,
                    // Templates always land as staged drafts: the user reviews and approves them explicitly.
                    staged: true,
                    keepProfile: true,
                });
            });
        });
        try {
            appendTeamEvent(ctx, captain.session, 'agent-teams/team-created', {
                teamId: created.state.id,
                captainSessionId: captain.id,
                name: created.state.name,
                description,
                profile: created.state.profile?.name,
            });
            for (const member of created.state.members) {
                appendTeamEvent(ctx, captain.session, 'agent-teams/member-added', {
                    teamId: created.state.id,
                    memberId: member.id,
                    name: member.name,
                    ...member.role === undefined ? {} : { role: member.role },
                });
            }
            for (const task of created.state.tasks) {
                appendTeamEvent(ctx, captain.session, 'agent-teams/task-created', {
                    teamId: created.state.id,
                    taskId: task.id,
                    subject: task.subject,
                    dependencies: task.dependencies,
                    ...task.assignee === undefined ? {} : { assignee: task.assignee },
                });
            }
        }
        catch (error) {
            ctx.logger.warn(`agent-teams: post-template events failed for "${created.state.id}": ${String(error)}`);
        }
        return {
            teamId: created.state.id,
            teamName: created.state.name,
            templateId: template.id,
            templateVersion: template.version,
            phase: 'staged',
            members: created.state.members.length,
            tasks: created.state.tasks.length,
        };
    };
    const snapshotTeamTemplate = async (input) => {
        let team;
        try {
            team = await findCaptainTeamForTemplate(input.captain, input.teamId);
        }
        catch (error) {
            throw new TeamTemplateError('not_found', error instanceof Error ? error.message : String(error));
        }
        let snapshot;
        try {
            snapshot = snapshotTeamDefinition(team, {
                ...input.name === undefined ? {} : { name: input.name },
                ...input.goal === undefined ? {} : { goal: input.goal },
            });
        }
        catch (error) {
            throw new TeamTemplateError('invalid', error instanceof Error ? error.message : String(error));
        }
        return createTemplate(snapshot, { ...templateStoreOptions(), source: 'snapshot' });
    };
    const supervisionState = ({ workspace, teamId }) => (getSupervisionSnapshot(stateRootOf(canonicalTeamWorkspace(workspace), config), teamId));
    const supervision = async (input) => {
        const workspace = canonicalTeamWorkspace(input.workspace);
        const stateRoot = stateRootOf(workspace, config);
        const teamId = input.teamId;
        const options = input.actor === undefined ? {} : { actor: input.actor };
        const trace = (result, status = 'ok') => {
            try {
                observability.recordRuntimeStatus({
                    stateRoot, teamId, action: ('supervision.' + input.action).slice(0, 64), status,
                    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                    ...(result.memberName === undefined ? {} : { memberName: result.memberName }),
                    ...(result.memberId === undefined ? {} : { memberId: result.memberId }),
                    ...(result.taskId === undefined ? {} : { taskId: result.taskId }),
                    metadata: { revision: result.revision, changed: result.changed === true, ...(input.actor === undefined ? {} : { actor: input.actor.slice(0, 64) }) },
                });
            }
            catch (error) {
                ctx.logger.debug('agent-teams: supervision trace failed: ' + String(error));
            }
        };
        const anchorFor = async () => {
            const team = await readTeam(stateRoot, teamId);
            if (team === undefined)
                return undefined;
            let anchor = input.captain?.id === team.captainSessionId ? input.captain : ctx.agents.get(team.captainSessionId);
            if (anchor === undefined)
                anchor = await attachCaptainInWorkspace(workspace, team);
            return anchor;
        };
        const wake = async (result) => {
            if (result.changed !== true || result.replayed === true || result.shouldWake !== true)
                return;
            const names = result.wakeMembers ?? [];
            if (names.length === 0)
                return;
            try {
                const anchor = await anchorFor();
                if (anchor === undefined)
                    return;
                for (const name of names) {
                    try {
                        await scheduler.kickMember(workspace, teamId, name, anchor);
                    }
                    catch (error) {
                        ctx.logger.warn('agent-teams: supervision wake failed for ' + name + ': ' + (error instanceof Error ? error.message : String(error)));
                    }
                }
            }
            catch (error) {
                ctx.logger.debug('agent-teams: supervision wake skipped: ' + String(error));
            }
        };
        if (input.action === 'pause_member') {
            const first = await beginPauseMember(stateRoot, teamId, {
                expectedRevision: input.expectedRevision,
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                memberName: input.memberName,
                ...(input.reason === undefined ? {} : { reason: input.reason }),
            }, options);
            const firstResult = { ...first, action: 'pause_member', paused: true };
            if (first.quiescence === 'quiescent' && first.replayed === true) {
                trace(firstResult);
                return firstResult;
            }
            const team = await readTeam(stateRoot, teamId);
            if (team === undefined)
                throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId });
            const member = team.members.find(candidate => candidate.name === first.memberName && candidate.status !== 'removed');
            let drainError;
            if (member !== undefined) {
                try {
                    const liveMember = member.id === '' ? undefined : ctx.agents.get(member.id);
                    if (liveMember !== undefined && liveMember.status === 'running' && typeof liveMember.cancel === 'function') {
                        liveMember.cancel({ kind: 'user' }, { keepInbox: true });
                    }
                    let anchor = input.captain?.id === team.captainSessionId ? input.captain : ctx.agents.get(team.captainSessionId);
                    if (anchor === undefined)
                        anchor = await attachCaptainInWorkspace(workspace, team);
                    if (anchor !== undefined) {
                        await stopTeamMemberActivations(ctx, anchor, [member], input.signal);
                    }
                    else if (member.id !== '' && ctx.agents.get(member.id) !== undefined) {
                        drainError = new RuntimeControlError(409, 'captain session ' + team.captainSessionId + ' could not be attached to confirm pause of "' + member.name + '"');
                    }
                }
                catch (error) {
                    drainError = error;
                }
            }
            const errorText = drainError === undefined ? undefined : drainError instanceof Error ? drainError.message : String(drainError);
            const finalized = await finalizePauseMember(stateRoot, teamId, {
                memberName: first.memberName ?? input.memberName ?? '',
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                ok: drainError === undefined,
                ...(errorText === undefined ? {} : { error: errorText }),
            });
            if (drainError !== undefined) {
                const incomplete = { ...firstResult, quiescence: 'error', revision: finalized.revision };
                trace(incomplete, 'error');
                throw new RuntimeControlError(409, errorText ?? 'member did not confirm pause', finalized.revision, 'member_pause_incomplete', {
                    memberName: finalized.memberName, paused: true, recoverable: true, ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                });
            }
            const result = { ...firstResult, ...finalized, ok: true, action: 'pause_member', paused: true, changed: first.changed, quiescence: 'quiescent' };
            trace(result);
            return result;
        }
        if (input.action === 'message_member') {
            const to = (input.memberName ?? '').trim();
            const sent = await sendDirectMessage({ workspace, teamId, ...(input.captain === undefined ? {} : { captain: input.captain }), to, content: input.content ?? '', ...(input.requestId === undefined ? {} : { requestId: input.requestId }), ...(input.signal === undefined ? {} : { signal: input.signal }) });
            const audited = await recordSupervisionMessageAudit(stateRoot, teamId, { ...(input.actor === undefined ? {} : { actor: input.actor }), memberName: to, messageId: sent.messageId, ...(input.requestId === undefined ? {} : { requestId: input.requestId }) });
            const result = {
                ok: true, action: 'message_member', teamId, revision: audited.revision, changed: sent.replayed !== true && audited.recorded === true, replayed: sent.replayed === true,
                memberName: to, messageId: sent.messageId, delivered: sent.delivered, selectiveWake: sent.selectiveWake, deliveryState: sent.deliveryState,
                ...(sent.requestId === undefined ? {} : { requestId: sent.requestId }),
            };
            trace(result);
            return result;
        }
        if (input.action === 'reassign_task' || input.action === 'revoke_task') {
            const prepared = await prepareReassignTask(stateRoot, teamId, {
                expectedRevision: input.expectedRevision,
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                taskId: input.taskId,
                ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
                ...(input.unassign === undefined ? {} : { unassign: input.unassign }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
                ...(input.actor === undefined ? {} : { actor: input.actor }),
            }, options);
            const preparedResult = { ...prepared };
            if (prepared.quiescence === 'quiescent' && (prepared.replayed === true || prepared.changed === false)) {
                trace(preparedResult);
                return preparedResult;
            }
            let drainError;
            if (prepared.previousMember !== undefined) {
                const team = await readTeam(stateRoot, teamId);
                if (team === undefined)
                    throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId });
                let anchor = input.captain?.id === team.captainSessionId ? input.captain : ctx.agents.get(team.captainSessionId);
                if (anchor === undefined)
                    anchor = await attachCaptainInWorkspace(workspace, team);
                try {
                    // The old assignee must stop producing before its task capability is handed to anyone else.
                    const livePrevious = prepared.previousMember.id === '' ? undefined : ctx.agents.get(prepared.previousMember.id);
                    if (livePrevious !== undefined && livePrevious.status === 'running' && typeof livePrevious.cancel === 'function') {
                        livePrevious.cancel({ kind: 'user' }, { keepInbox: true });
                    }
                    if (anchor !== undefined)
                        await stopTeamMemberActivations(ctx, anchor, [prepared.previousMember], input.signal);
                    else if (prepared.previousMember.id !== '' && ctx.agents.get(prepared.previousMember.id) !== undefined)
                        drainError = new RuntimeControlError(409, 'captain session ' + team.captainSessionId + ' could not be attached to stop previous assignee "' + prepared.previousMember.name + '"');
                }
                catch (error) {
                    drainError = error;
                }
            }
            const errorText = drainError === undefined ? undefined : drainError instanceof Error ? drainError.message : String(drainError);
            const finalized = await finalizeReassignTask(stateRoot, teamId, {
                action: prepared.action, taskId: prepared.taskId, handoffId: prepared.handoffId, target: prepared.target,
                quiescent: drainError === undefined,
                ...(errorText === undefined ? {} : { error: errorText }),
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
                ...(input.actor === undefined ? {} : { actor: input.actor }),
            });
            const result = { ...finalized };
            if (drainError !== undefined) {
                trace({ ...result, quiescence: 'error' }, 'error');
                throw new RuntimeControlError(409, errorText ?? 'previous assignee did not confirm handoff', finalized.revision, 'member_reassign_incomplete', {
                    taskId: finalized.taskId, handoffId: finalized.handoffId, recoverable: true, ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                });
            }
            if (result.changed === true && result.replayed !== true && typeof result.target === 'string' && result.target !== '') {
                try {
                    const team = await readTeam(stateRoot, teamId);
                    if (team !== undefined && team.halted !== true) {
                        let anchor = input.captain?.id === team.captainSessionId ? input.captain : ctx.agents.get(team.captainSessionId);
                        if (anchor === undefined)
                            anchor = await attachCaptainInWorkspace(workspace, team);
                        if (anchor !== undefined)
                            await scheduler.kickMember(workspace, teamId, result.target, anchor);
                    }
                }
                catch (error) {
                    ctx.logger.warn('agent-teams: supervision handoff wake failed: ' + (error instanceof Error ? error.message : String(error)));
                }
            }
            trace(result);
            return result;
        }
        const { workspace: _workspace, teamId: _teamId, captain: _captain, actor: _actor, action, signal: _signal, ...mutation } = input;
        const result = await applySupervisionMutation(stateRoot, teamId, action, mutation, options);
        await wake(result);
        trace(result);
        return result;
    };
    const runtime = {
        isPendingMember: memberSelections.isPendingMember,
        updateStagedPlan,
        updateStagedPlanBatch,
        approveStagedTeam,
        continueStagedPlanning,
        discardStagedTeam,
        pauseTeam,
        resumeTeam,
        switchModels,
        sendDirectMessage,
        supervisionState,
        supervision,
        stopMember,
        retryTask,
        retryMember,
        agentControls,
        compactMember,
        reassignTask: reassignTaskFromUi,
        archiveTeam: archiveTeamFromUi,
        stageTeamFromTemplate,
        snapshotTeamTemplate,
        security,
        securitySnapshot: security.snapshot,
        operationsSnapshot: input => operations.operationsSnapshot(input),
        checkpointWorktree: input => operations.checkpointWorktree(input),
        prepareWorktreeIntegration: input => operations.prepareWorktreeIntegration(input),
        integrateWorktree: input => operations.integrateWorktree(input),
        cleanupWorktree: input => operations.cleanupWorktree(input),
        recoverWorktrees: input => operations.recoverWorktrees(input),
        integrationSnapshot: input => operations.integrationSnapshot(input),
        integrationEnqueue: input => operations.integrationEnqueue(input),
        integrationGet: input => operations.integrationGet(input),
        integrationDiff: input => operations.integrationDiff(input),
        integrationDraft: input => operations.integrationDraft(input),
        integrationRefresh: input => operations.integrationRefresh(input),
        integrationWithdraw: input => operations.integrationWithdraw(input),
        integrationPrepareProof: input => operations.integrationPrepareProof(input),
        integrationApprove: input => operations.integrationApprove(input),
        integrationIntegrate: input => operations.integrationIntegrate(input),
        observability,
        recovery,
        fallbackPolicies: input => fallbackPolicies(input),
        updateMemberFallbackPolicy: input => updateMemberFallbackPolicy(input),
        controlCenter: input => controlCenterFor(input.workspace, input.teamId),
    };
    budgetRuntime = runtime;
    // Timers are unref'd and started only after the complete runtime exists. Dispose stops polling; durable governor state stays in its sidecar.
    ctx.effect(() => {
        operations.start();
        return () => operations.dispose();
    }, 'agent-teams: operations lifetime');
    // The scoped usage-budget poll loop is inert unless config.observability.budgets is configured.
    ctx.effect(() => {
        observability.start();
        return () => { observability.dispose(); };
    }, 'agent-teams: observability lifetime');
    // Closing marks still-pending receipts unknown (best effort) and closes the
    // journal handles. It never restores files automatically.
    ctx.effect(() => () => {
        void recovery.close().catch((error) => { try {
            ctx.logger.warn(`agent-teams: recovery shutdown failed: ${String(error)}`);
        }
        catch { /* logging must not break teardown */ } });
    }, 'agent-teams: recovery lifetime');
    registerSurfaceTools({ ctx, config, runtime });
    return runtime;
}
function templateSummary(template) {
    return {
        template_id: template.id,
        name: template.name,
        builtin: template.builtin,
        read_only: template.readOnly,
        version: template.version,
        goal: template.definition.goal,
        ...template.definition.description === undefined ? {} : { description: template.definition.description },
        member_count: template.definition.members.length,
        task_count: template.definition.tasks.length,
        ...template.updatedAt === undefined ? {} : { updated_at: template.updatedAt },
    };
}
async function initializeProfileTeam(input) {
    // Tool gateways can materialize omitted optional strings as blanks (#234).
    // Normalize only the tool-supplied roster; owner profile validation remains
    // strict, and required fields, unknown policies and route pairing still fail.
    const inlinePlan = input.inlinePlan === undefined ? undefined : {
        ...input.inlinePlan,
        members: input.inlinePlan.members.map(member => ({
            ...member,
            role: trimmedOptional(member.role),
            provider: trimmedOptional(member.provider),
            model: trimmedOptional(member.model),
            reasoning_effort: trimmedOptional(member.reasoning_effort),
            executionPrompt: trimmedOptional(member.executionPrompt),
            tool_policy: trimmedOptional(member.tool_policy),
        })),
    };
    const profile = resolveTeamProfile(inlinePlan === undefined ? input.config.profiles : { [input.profileName]: inlinePlan }, input.profileName, input.config.maxMembers);
    const selections = [];
    for (const template of profile.members) {
        selections.push(await resolveMemberLlmSelection(input.ctx, input.captain, {
            provider: template.provider,
            model: template.model,
            defaultModel: input.config.memberModel,
            defaultProvider: input.config.memberLlmProvider,
            reasoningEffort: template.reasoningEffort,
            fallback: template.fallback ?? profile.fallback ?? input.config.fallback,
        }, input.signal));
    }
    await validateMemberLlmSelections(input.ctx, selections, input.signal);
    const now = Date.now();
    const seedToActual = new Map(profile.tasks.map((template, index) => [template.id, `t${index + 1}`]));
    const draft = {
        name: input.teamName,
        id: input.teamId,
        description: input.description,
        profile: {
            name: profile.name,
            ...profile.description === undefined ? {} : { description: profile.description },
            ...profile.protocol === undefined ? {} : { protocol: profile.protocol },
            ...profile.executionPrompt === undefined ? {} : { executionPrompt: profile.executionPrompt },
            ...profile.fallback === undefined ? {} : { fallback: profile.fallback },
            taskPlanning: profile.taskPlanning,
            ...profile.reviewPolicy === undefined ? {} : { reviewPolicy: profile.reviewPolicy },
        },
        ...profile.reviewPolicy === undefined ? {} : { reviewPolicy: profile.reviewPolicy },
        captainSessionId: input.captain.id,
        createdAt: now,
        ...input.staged
            ? { phase: 'staged', planReviewState: 'awaiting_review' }
            : { runtimeControl: initialRunningRuntimeControl(now) },
        members: profile.members.map((template, index) => {
            const selection = selections[index];
            // A profile member selects a policy by id; an unknown id fails here,
            // before the team directory and any child session exist (#59).
            const toolSelection = memberToolSelection(input.config, input.captain, template.toolPolicy, template.role);
            return {
                id: '',
                name: template.name,
                role: template.role,
                provider: selection.provider,
                model: selection.model,
                reasoningEffort: selection.reasoningEffort,
                executionPrompt: template.executionPrompt ?? profile.executionPrompt ?? input.config.executionPrompt,
                ...selection.fallback === undefined ? {} : { fallback: selection.fallback },
                ...toolSelection,
                joinedAt: now,
                status: 'idle',
            };
        }),
        tasks: profile.tasks.map((template, index) => ({
            id: `t${index + 1}`,
            profileSeedId: template.id,
            subject: template.subject,
            description: template.description,
            status: 'pending',
            assignee: template.assignee,
            dependencies: template.dependencies.map((dependency) => seedToActual.get(dependency) ?? dependency),
            ...template.kind === undefined ? {} : { kind: template.kind },
            ...template.round === undefined ? {} : { round: template.round },
            ...template.objective === undefined ? {} : { objective: template.objective },
            ...template.inScope === undefined ? {} : { inScope: [...template.inScope] },
            ...template.outOfScope === undefined ? {} : { outOfScope: [...template.outOfScope] },
            ...template.acceptance === undefined ? {} : { acceptance: [...template.acceptance] },
            ...template.verify === undefined ? {} : { verify: [...template.verify] },
            ...template.deliverables === undefined ? {} : { deliverables: [...template.deliverables] },
            ...template.nonGoals === undefined ? {} : { nonGoals: [...template.nonGoals] },
            ...template.reviewedTaskId === undefined ? {} : { reviewedTaskId: seedToActual.get(template.reviewedTaskId) ?? template.reviewedTaskId },
            ...template.sourceTaskId === undefined ? {} : { sourceTaskId: seedToActual.get(template.sourceTaskId) ?? template.sourceTaskId },
            ...template.sourceFindingIds === undefined ? {} : { sourceFindingIds: [...template.sourceFindingIds] },
            ...template.coverageOf === undefined ? {} : { coverageOf: [...template.coverageOf] },
            attempt: 0,
            createdAt: now,
            updatedAt: now,
        })),
        taskSeq: profile.tasks.length,
    };
    // Roster creation is durable planning only. The scheduler starts each
    // member with its first actual task once its dependencies are satisfied.
    if (input.inlinePlan !== undefined && input.keepProfile !== true)
        delete draft.profile;
    await createTeamDir(input.stateRoot, draft);
    return { committed: true, state: draft };
}
function parseFindings(value) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value))
        throw new Error('findings must be an array');
    return value.map((item, index) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            throw new Error(`findings[${index}] must be an object`);
        }
        const raw = item;
        if (typeof raw['id'] !== 'string' || raw['id'].trim() === '')
            throw new Error(`findings[${index}].id is required`);
        if (raw['severity'] !== 'low' && raw['severity'] !== 'medium' && raw['severity'] !== 'high' && raw['severity'] !== 'blocker') {
            throw new Error(`findings[${index}].severity is invalid`);
        }
        if (typeof raw['problem'] !== 'string' || raw['problem'].trim() === '')
            throw new Error(`findings[${index}].problem is required`);
        if (typeof raw['requiredFix'] !== 'string' || raw['requiredFix'].trim() === '')
            throw new Error(`findings[${index}].requiredFix is required`);
        return {
            id: raw['id'].trim(),
            severity: raw['severity'],
            problem: raw['problem'],
            requiredFix: raw['requiredFix'],
            // A blank optional file must be omitted, not persisted: durable-state
            // validation requires non-empty optional strings (issue #105 class).
            ...typeof raw['file'] === 'string' && raw['file'].trim() !== '' ? { file: raw['file'] } : {},
            // Only a contract-valid line is persisted. A model that materializes
            // "no line number" as -1 (or sends a non-integer) must not write a record
            // the durable validator rejects on the next read, which used to brick the
            // entire team (issue #188). The predicate is shared with
            // `isReviewFinding`, so the two sides cannot drift apart again.
            ...isValidFindingLine(raw['line']) ? { line: raw['line'] } : {},
            ...typeof raw['resolved'] === 'boolean' ? { resolved: raw['resolved'] } : {},
        };
    });
}
function parseAcceptanceResults(value) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value))
        throw new Error('acceptanceResults must be an array');
    return value.map((item, index) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            throw new Error(`acceptanceResults[${index}] must be an object`);
        }
        const raw = item;
        if (typeof raw['criterion'] !== 'string' || raw['criterion'].trim() === '') {
            throw new Error(`acceptanceResults[${index}].criterion is required`);
        }
        if (raw['status'] !== 'passed' && raw['status'] !== 'failed') {
            throw new Error(`acceptanceResults[${index}].status must be passed or failed`);
        }
        return {
            criterion: raw['criterion'],
            status: raw['status'],
            ...typeof raw['evidence'] === 'string' ? { evidence: raw['evidence'] } : {},
        };
    });
}
function parseCommandResults(value) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value))
        throw new Error('commandsRun must be an array');
    return value.map((item, index) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            throw new Error(`commandsRun[${index}] must be an object`);
        }
        const raw = item;
        if (typeof raw['command'] !== 'string' || raw['command'].trim() === '') {
            throw new Error(`commandsRun[${index}].command is required`);
        }
        if (raw['status'] !== 'passed' && raw['status'] !== 'failed') {
            throw new Error(`commandsRun[${index}].status must be passed or failed`);
        }
        return {
            command: raw['command'],
            status: raw['status'],
            ...typeof raw['exitCode'] === 'number' ? { exitCode: raw['exitCode'] } : {},
            ...typeof raw['evidence'] === 'string' ? { evidence: raw['evidence'] } : {},
        };
    });
}
export function applyQualityFollowUp(team, closed, snapshotPaths, pathExists) {
    const planned = planQualityFollowUp(team, closed, pathExists === undefined ? {} : { pathExists });
    if (planned.escalated === true)
        team.escalated = true;
    const created = [];
    const existing = [...team.tasks];
    const now = Date.now();
    const idBySubject = new Map();
    for (const draft of planned.created) {
        team.taskSeq += 1;
        const id = `t${team.taskSeq}`;
        if (draft.id !== undefined)
            idBySubject.set(draft.id, id);
        if (draft.subject !== undefined)
            idBySubject.set(draft.subject, id);
        const dependencies = (draft.dependencies ?? []).map((dependency) => {
            if (team.tasks.some((item) => item.id === dependency))
                return dependency;
            return idBySubject.get(dependency) ?? dependency;
        });
        // Record the workspace the generated work order was derived from, so a
        // later round that changes a cited file can mark it stale instead of
        // letting a member read a frozen snapshot as authoritative (issue #174).
        const contractSnapshot = draft.contractPaths === undefined || draft.contractPaths.length === 0 || snapshotPaths === undefined
            ? undefined
            : snapshotPaths(draft.contractPaths);
        const next = {
            id,
            subject: draft.subject ?? `${draft.kind}-round-${draft.round ?? 1}`,
            status: 'pending',
            assignee: draft.assignee,
            dependencies,
            attempt: 0,
            createdAt: now,
            updatedAt: now,
            kind: draft.kind,
            ...draft.description === undefined ? {} : { description: draft.description },
            ...draft.round === undefined ? {} : { round: draft.round },
            ...draft.objective === undefined ? {} : { objective: draft.objective },
            ...draft.inScope === undefined ? {} : { inScope: draft.inScope },
            ...draft.outOfScope === undefined ? {} : { outOfScope: draft.outOfScope },
            ...draft.acceptance === undefined ? {} : { acceptance: draft.acceptance },
            ...draft.verify === undefined ? {} : { verify: draft.verify },
            ...draft.sourceTaskId === undefined ? {} : { sourceTaskId: draft.sourceTaskId },
            ...draft.sourceFindingIds === undefined ? {} : { sourceFindingIds: draft.sourceFindingIds },
            ...draft.findingSourceTaskIds === undefined ? {} : { findingSourceTaskIds: draft.findingSourceTaskIds },
            ...draft.reviewedTaskId === undefined ? {} : { reviewedTaskId: idBySubject.get(draft.reviewedTaskId) ?? draft.reviewedTaskId },
            ...contractSnapshot === undefined ? {} : { contractSnapshot },
        };
        team.tasks.push(next);
        created.push(next);
    }
    // A staged full delivery plan may already contain downstream integration
    // work that points at the first requirements/review gate. When that gate
    // opens an automatic revision loop, move only still-pending downstream
    // edges to the new terminal gate so the approved plan can continue after
    // the repair instead of waiting forever on an intentionally failed task.
    const replacement = created.at(-1);
    if (replacement !== undefined) {
        for (const task of existing) {
            if (task.status !== 'pending' || !task.dependencies.includes(closed.id))
                continue;
            task.dependencies = task.dependencies.map((dependency) => (dependency === closed.id ? replacement.id : dependency));
            task.updatedAt = now;
        }
    }
    return {
        created,
        escalated: planned.escalated === true,
        ...planned.reason === undefined ? {} : { reason: planned.reason },
        ...planned.excludedFindings === undefined ? {} : { excludedFindings: planned.excludedFindings },
    };
}
/** Build the `memberRuntime` config handed to member helpers. */
function memberRuntime(config) {
    return {
        provider: config.memberProvider,
        maxDepth: config.memberMaxDepth,
        executionPrompt: config.executionPrompt,
        fallback: config.fallback,
    };
}
/** Render the status snapshot as compact text for the model. */
function renderStatus(value) {
    const team = value;
    const flags = [
        team.halted ? 'halted' : undefined,
        team.escalated ? 'escalated' : undefined,
        team.deliverable ? 'deliverable' : undefined,
        team.loop_state && team.loop_state !== 'running' && team.loop_state !== 'halted' && team.loop_state !== 'escalated'
            ? team.loop_state
            : undefined,
    ].filter((item, index, all) => item !== undefined && all.indexOf(item) === index);
    const lines = [
        `Team "${team.team_name}"${team.description ? ` — ${team.description}` : ''}${flags.length > 0 ? ` [${flags.join(', ')}]` : ''}`,
        ...team.profile === undefined ? [] : [`Profile: ${team.profile.name}${team.profile.task_planning ? ` [${team.profile.task_planning}]` : ''}${team.profile.protocol ? ` — ${team.profile.protocol}` : ''}`],
        ...team.loop_summary ? [`Loop: ${team.loop_state ?? ''} — ${team.loop_summary}`.replace(/^Loop:  — /u, 'Loop: ')] : [],
        `Viewing as: ${team.viewer}`,
        `Members (${team.members.length}):`,
        ...team.members.map((member) => {
            const route = member.provider && member.model ? ` · ${member.provider}/${member.model}` : '';
            const effort = member.reasoning_effort ? ` · reasoning ${member.reasoning_effort}` : '';
            const failure = member.spawn_error === undefined ? '' : `\n      start failed: ${member.spawn_error.slice(0, 400)}`;
            const policy = member.tool_policy ? ` · policy ${member.tool_policy}` : '';
            return `  - ${member.name} [${member.role}] ${member.status}/${member.activity}${route}${effort}${policy}${failure}`;
        }),
        `Tasks (${team.tasks.length}):`,
        ...team.tasks.map((task) => {
            const deps = task.dependencies.length > 0 ? ` (deps: ${task.dependencies.join(',')})` : '';
            const output = task.output !== undefined ? `\n      output: ${task.output.slice(0, 300)}` : '';
            const evidence = task.supplemental_evidence ? `\n      Supplemental observations (original verdict unchanged): ${task.supplemental_evidence}` : '';
            const handoff = task.reassigning ? ' (reassigning)' : '';
            const seed = task.seed_id === undefined || task.seed_id === '' ? '' : ` seed ${task.seed_id}`;
            const kind = task.kind ? ` ${task.kind}` : '';
            const round = task.round === undefined ? '' : ` r${task.round}`;
            const verdict = task.verdict === undefined ? '' : ` verdict ${task.verdict}`;
            const fixes = task.fixes === undefined ? '' : ` fixes ${task.fixes}`;
            return `  - ${task.id} [${task.status}]${kind}${round}${verdict}${fixes} attempt ${task.attempt}${handoff}${seed} ${task.subject} → ${task.assignee || 'unassigned'}${deps}${output}${evidence}`;
        }),
        ...team.coverage === undefined || team.coverage.length === 0 ? [] : [
            'Coverage:',
            ...team.coverage.map((row) => `  - ${row.goal_item}: ${row.status} (${row.task_ids.join(',') || 'none'})`),
        ],
        ...team.delivery === undefined ? [] : [
            `Delivery: ${team.delivery.ok ? 'ok' : `blocked (${team.delivery.blockers.join('; ')})`}`,
        ],
        ...(team.delivery?.warnings ?? []).length === 0 ? [] : [
            'Gate warnings (delivery is not blocked, but these recorded verdicts or generated work orders no longer describe the current bytes):',
            ...(team.delivery?.warnings ?? []).map((warning) => `  - ${warning}`),
        ],
        `Captain inbox (${team.captain_inbox.length}):`,
        ...team.captain_inbox.map((message) => `  - [${message.from}] ${message.content}`),
        ...(team.member_inbox ?? []).map(message => `  - [${message.from}] ${message.content}`),
    ];
    for (const [name, inbox] of Object.entries(team.member_inboxes)) {
        lines.push(`Member inbox ${name} (${inbox.count}): latest — ${inbox.latest.slice(0, 120)}`);
    }
    if (team.mailbox_warning_count > 0) {
        lines.push(`Mailbox warnings (${team.mailbox_warning_count}; malformed lines were skipped; showing up to 10):`, ...team.mailbox_warnings.map((warning) => `  - ${warning}`));
    }
    return lines.join('\n');
}
