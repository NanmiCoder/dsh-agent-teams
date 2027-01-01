/**
 * The audited Harness 0.1.2 / 0.1.5 / 0.1.7 subagent boundary. Keep version-specific shapes
 * here: API presence alone is not a promise of support for future versions.
 *
 * Alpha.2 owns followup/registerContinuableSetup; Alpha.5 and rc.1 own a
 * host-only FIFO queue; 0.1.5 uses a queue/steer deliverer. Both emit
 * synchronous agent/session-start with the explicit Agent. Their public
 * sendMessage instead steers a running Agent and must never carry team jobs.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import { type MemberToolFilter } from './tool-policies.ts';
type Setup = (childCtx: Context, child: Agent) => () => void;
/** Version-independent creation contract; legacy-only options stay at this seam. */
export interface MemberStartSpec {
    provider: string;
    label: string;
    request: {
        parent: Agent;
        prompt: ContentBlock[];
        agentOptions?: AgentOptions;
        persona?: string;
        toolFilter?: MemberToolFilter;
    };
    signal: AbortSignal;
}
/** Harness 0.3 moved child preparation into the manager. Older providers supply the hook. */
export declare function supportsContinuableMembers(provider: object): boolean;
export declare function usesManagedActivations(runtime: Context['subagents']): boolean;
export declare function startMember(runtime: Context['subagents'], spec: MemberStartSpec): Promise<{
    childId: SessionId;
}>;
/**
 * Effective Host delegation budget, or undefined when this host cannot report
 * it.
 *
 * `resolveMaxDepth()` returns the Host setting (`subagent.maxDepth`); a
 * delegation tool that declares its own `maxDepth` overrides it, and this
 * plugin cannot read another plugin's tool configuration. The value is
 * therefore advisory only (spawn-time warning): it must never pre-empt a
 * creation the Host itself would admit. The authoritative numbers for the
 * actionable refusal come from the thrown `SubagentDepthError` instead.
 * @param runtime - the injected subagents service.
 * @returns the Host depth setting, or undefined when unavailable/invalid.
 */
export declare function hostDelegationBudget(runtime: Context['subagents']): number | undefined;
/**
 * Absolute delegation depth of one live agent: the Host function when present,
 * the persisted session header otherwise. The header is the authoritative,
 * monotone lower bound the Host itself uses, so the fallback cannot undercount.
 * @param agent - the agent whose depth is read.
 * @returns its non-negative depth, or `0` when neither source reports one.
 */
export declare function hostDelegationDepth(agent: Agent): number;
/**
 * Whether an error is the Host's own depth refusal. Duck-typed on purpose:
 * older hosts may not export `SubagentDepthError`, and the class name plus the
 * two numeric fields are the stable part of that contract.
 * @param error - the error thrown by a creation call.
 * @returns whether it is a Host depth refusal, narrowed to its numbers.
 */
export declare function isHostDepthRefusal(error: unknown): error is {
    attemptedDepth: number;
    maxDepth: number;
};
/**
 * Rewrite the Host's terse depth refusal into an actionable AgentTeams error.
 * Every other error is returned unchanged, so provider, quota and contract
 * failures keep their own text.
 * @param error - the error thrown by a creation call.
 * @param memberName - the delegating member, when the parent chain names one.
 * @returns a new Error for a Host depth refusal, else the original error.
 */
export declare function explainDelegationRefusal(error: unknown, memberName: string | undefined): unknown;
/**
 * Wrap every available creation API, restoring only this plugin's own methods.
 * @param ctx - the plugin context (injects `subagents`).
 * @param check - the member-relative policy check, run before the Host call.
 * @param onError - optional translator for a failed creation; the default
 *   rethrows the Host error untouched.
 */
export declare function guardSubagentCreation(ctx: Context, check: (parent: Agent) => void, onError?: (error: unknown, parent: Agent) => unknown): void;
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        'agent-teams': {
            readonly kind: 'agent-teams';
        };
    }
}
/** Package identity a released plugin-wrapper source names on older hosts. */
export declare const AGENT_TEAMS_PLUGIN_NAME = "@nanmicoder/dsh-agent-teams";
/**
 * First stored format generation whose migration edges admit producer-owned
 * source kinds. The released v2→v3 payload audit validates every message source
 * against a closed list of released kinds, so a stored format older than this
 * must carry a released source or the whole session becomes unreadable once a
 * newer host opens it (#160).
 */
export declare const RELEASED_SOURCE_VOCABULARY_VERSION = 3;
/** Source kinds this plugin mints on a host whose stored format admits them. */
export type AgentTeamsSource = {
    readonly kind: 'agent-teams';
} | {
    readonly kind: 'agent-teams-command';
    readonly goal?: string;
    readonly profile?: string;
};
/** Anything that exposes the stored format generation on its live session header. */
export interface SessionFormatBearer {
    readonly session?: {
        readonly header?: {
            readonly version?: unknown;
        };
    } | undefined;
}
/**
 * Stored format generation observed on a live session, when the host exposes it.
 *
 * The module constant is only a fallback: a plugin can resolve a *nested*
 * `@deepseek-ai/dsh-session` copy that belongs to a different host generation
 * than the process loading it (a profile whose lockfile pins the DSH package
 * line, a Desktop shell with an embedded core, a duplicated store). That copy
 * then reports the wrong generation — 0 on a v4 host — which selects the
 * retired `plugin` wrapper and makes every durable AgentTeams message fail the
 * host's own admission check (#236). The live session header belongs to the
 * host that persists the message, so it outranks the resolved module.
 */
export declare function observedSessionFormatVersion(subject?: SessionFormatBearer): number | undefined;
/**
 * Stored session format generation of the running host; 0 when neither the live
 * session nor the resolved module exposes one.
 * @param observed - a live session observation; preferred over the module constant.
 */
export declare function hostSessionFormatVersion(observed?: number): number;
/**
 * Source for one AgentTeams-authored message on the running host.
 *
 * Current hosts mint producer-owned kinds: the Harness documents message
 * sources as a merge-extensible vocabulary without a catch-all, so this plugin
 * declares its own. Hosts that still store a pre-v3 generation are a different
 * contract — their released v2→v3 migration rejects any source outside the
 * released vocabulary, which is exactly how a plugin kind written on an older
 * supported host poisons its session log for every later host. On those hosts
 * the released plugin wrapper is used instead; the goal and profile already
 * travel in the message text.
 * @param modern - the producer-owned source to use where the host admits it.
 * @param observed - the live session's stored format generation, when callers
 * have the owning agent at hand. Never trust the resolved module alone: on a
 * host whose profile pins another DSH line it reports a retired generation and
 * the v4 writer rejects the wrapper (#236).
 * @returns a source accepted by the running host and by its migration chain.
 */
export declare function agentTeamsSource(modern: AgentTeamsSource, observed?: number): MessageSource;
/**
 * 0.1.6 moved startup admission to serial agent/created. Older created events
 * have no source and precede session-start; ignore those until the old hook.
 * Keep the removed event's type confined to this audited compatibility seam.
 */
export declare function onAgentReady(ctx: Context, listener: (agent: Agent, vetoable: boolean) => void): () => void;
/** Failed request shape shared by the legacy and 0.4 recovery seams. */
export interface HostRequestFailure {
    agent: Agent;
    turn: number;
    step: number;
    failure: {
        code: string;
        message: string;
    };
    signal: AbortSignal;
}
type RequestRecoveryAction = {
    kind: 'retry';
    beforeResend?: () => Promise<void>;
} | undefined;
type RequestRecoveryNext = () => Promise<RequestRecoveryAction>;
/**
 * Subscribe to the host's request recovery seam across the 0.4 boundary.
 * Legacy hosts emit `agent/request-error`; 0.4 replaced it with the
 * `agent/request-finish` waterfall, which also reports completed and aborted
 * attempts. Only failed attempts reach `listener`, and other finishes keep
 * delegating downstream. Returning `retry` remains the legacy same-step path;
 * 0.4 callers switch through the native model selection and a fresh turn.
 */
export declare function onRequestFailure(ctx: Context, listener: (payload: HostRequestFailure, next: RequestRecoveryNext) => Promise<RequestRecoveryAction>): () => void;
/**
 * Search child-owned history in bounded reads on hosts with ranged snapshots.
 * Stop at the first match in the requested direction without copying the full log.
 */
export declare function findOwnSessionEvent(session: Session, matches: (event: SessionEvent) => boolean, options?: {
    order?: 'oldest' | 'newest';
    fromSeq?: number;
}): SessionEvent | undefined;
/** Legacy hosts log each chunk separately; current hosts embed the committed stream. */
export declare function outputLimitTurn(event: SessionEvent): number | undefined;
/** rc.2 summaries use tree names; the new structured reason owns the outcome. */
export declare function successfulSubagentSettlement(source: MessageSource | undefined): source is Extract<MessageSource, {
    kind: 'subagent-settled';
}>;
/** Install before the first request, including cold resume, with HMR cleanup. */
export declare function installContinuableMemberSetup(ctx: Context, setup: Setup): void;
/** Queue a distinct host-authored turn; never substitute model-message steer. */
export declare function queueMemberPrompt(runtime: Context['subagents'], parent: Agent, childId: SessionId, content: ContentBlock[], signal: AbortSignal): Promise<MessageId>;
/** Coordination joins the nearest step, including waking an idle/cold child. */
export declare function steerMemberPrompt(runtime: Context['subagents'], parent: Agent, childId: SessionId, content: ContentBlock[], signal: AbortSignal, live?: Agent): Promise<MessageId>;
/** Guard all resumable delivery paths, preserving the native service receiver. */
export declare function guardSubagentDelivery(ctx: Context, isRetired: (sender: Agent, targetId: SessionId) => Promise<boolean>): void;
/**
 * Directory owned by one workspace record. Legacy hosts store `path` on the
 * entity; 0.4 moved it behind `workspaceRegistry.environments.mainDirectory`
 * and identifies it with `defaultEnvironmentId`. Throws when a record has
 * neither a usable legacy path nor a directory its environment registry can
 * resolve, so routes report the broken record instead of silently omitting
 * its teams.
 * @param registry - the host workspace registry.
 * @param workspace - one workspace record from that registry.
 * @returns the non-empty workspace directory.
 */
export declare function workspaceDirectory(registry: object, workspace: object): string;
/**
 * Names the host's `tools.restrict()` would admit for this agent's layer
 * chain, or undefined when the host does not expose its registry view.
 * restrict() rejects unknown names with a hard error, so the spawn path must
 * check entries against this view before forwarding them. Source:
 * dsh-tools view()/restrict() in 0.1.5-rc.1; older Harness generations lack
 * the surface and keep the verbatim list.
 */
export declare function restrictableToolNames(agent: Agent): ReadonlySet<string> | undefined;
/**
 * Member `toolFilter` for one spawn. Captain-only names are registered by
 * this plugin itself and always resolvable; the depth-related entries name
 * HOST tools and are only known under some compositions, so they must be
 * resolved against the running host's registry: the delegation tool name is
 * host configuration (dsh-tool-subagent `toolName`, default `subagent`,
 * renamed per composition, e.g. `subagent_fork` in web-style profiles), and
 * forwarding a name the host dropped aborts every member spawn (#163, #164).
 * Depth enforcement itself does not depend on these names —
 * installMemberDelegationGuard bounds descendant creation by parent chain.
 *
 * This is the legacy filter of a member without a configured tool policy; a
 * selected policy resolves through `resolveMemberToolFilter` instead (#59).
 */
export declare function memberToolFilter(maxDepth: number | undefined, knownTools: ReadonlySet<string> | undefined): MemberToolFilter;
/**
 * Start one member, dropping only the built-in filter names the host reports
 * as unknown and retrying.
 *
 * Resolving the filter against the registry view ({@link memberToolFilter})
 * only covers hosts that expose one. A rejected filter still leaves the member
 * without a session for the lifetime of the team, so the start must survive the
 * cases that resolution cannot see — no registry view, a name that is known but
 * not restrictable, a composition that mounted differently than expected. The
 * host names the offenders in its rejection, so the relaxable ones are removed
 * and the start retried.
 *
 * Only `relaxableDeny` names may be dropped, and only from `deny`. The default
 * is exactly the built-in captain-only and depth entries (#163/#164); a name an
 * owner-declared tool policy contributed is never removed, because silently
 * spawning a member with a different filter than the owner declared is contract
 * drift, not recovery. Dropping a denied name the host does not register
 * changes nothing; dropping an allowed name would loosen the policy, so `allow`
 * is never relaxed and the four required coordination tools can never be
 * removed.
 * @param start - performs one start attempt for the given `toolFilter`.
 * @param filter - the filter to attempt first.
 * @param relaxableDeny - built-in deny names the retry may drop.
 * @returns the started member.
 */
export declare function startMemberWithLenientFilter<T>(start: (filter: MemberToolFilter) => Promise<T>, filter: MemberToolFilter, relaxableDeny?: readonly string[]): Promise<T>;
/** Targeted recursive cancellation renamed with the unified activation manager. */
export declare function drainMemberChildren(runtime: Context['subagents'], parent: Agent, ids: readonly SessionId[]): Promise<void>;
/**
 * Whether `childId` is currently held by a temporary Harness 0.2.3-alpha.2+
 * cold maintenance restore (for example `ctx.subagents.selectModel()`).
 * Maintenance restores must never be clobbered with an older `team.json` route
 * or treated as a live working member.
 */
export declare function isMaintenanceActivation(runtime: Context['subagents'], childId: SessionId): boolean;
/**
 * Safe provider listing for error diagnostics: `ctx.subagents.list()` was
 * removed in Harness 0.2.2+, so feature-detect before calling.
 */
export declare function availableSubagentProviders(runtime: Context['subagents']): string[];
/**
 * Switch a continuable subagent's model via Harness 0.2.3-alpha.2+'s official
 * `ctx.subagents.selectModel()` (handles both resident and cold children,
 * flushes, and verifies durable readback without modifying `agentDefaultModel`).
 */
export declare function selectSubagentModel(runtime: Context['subagents'], childId: SessionId, selection: Readonly<{
    provider: string;
    model: string;
    reasoningEffort?: unknown;
}>, authority: {
    readonly kind: 'user';
} | {
    readonly kind: 'ancestor';
    readonly agent: Agent;
}, signal?: AbortSignal): Promise<{
    readonly supported: true;
    readonly selected: Readonly<{
        provider: string;
        model: string;
        reasoningEffort?: unknown;
    }>;
} | {
    readonly supported: false;
}>;
/**
 * Explicitly flush durable session events when the host exposes `ctx.sessions.flush`.
 * Harness does not flush automatically on `turn/end`, so critical mutations
 * (model switches, pause checkpoints, compaction) must flush explicitly.
 */
export declare function flushAgentSession(ctx: Context, session: Session): Promise<void>;
/**
 * Whether upstream DSH's built-in `agent-team` mode (`ctx.agentTeams`) is
 * currently enabled on this root session alongside `@nanmicoder/dsh-agent-teams`.
 */
export declare function isOfficialAgentTeamEnabled(ctx: Context, agent: Agent | undefined): boolean;
export {};
