import { createUserMessage } from '@deepseek-ai/dsh-llm';
import * as dshSession from '@deepseek-ai/dsh-session';
import * as dshSubagent from '@deepseek-ai/dsh-subagent';
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter } from "./tool-policies.js";
/**
 * Exact protocol exported by dsh-subagent/internal in Alpha.5 and rc.1.
 * That subpath does not exist in Alpha.2, so importing it statically prevents
 * the plugin from loading there. This small adapter uses the same process-
 * stable symbol and call signature as upstream queueHostSubagentPrompt.
 * Source: packages/subagent/subagent/src/internal.ts at dsh-v0.1.2-rc.1.
 */
const hostPromptQueue = Symbol.for('dsh.subagent.queuePrompt');
// 0.1.5 keeps queueHostSubagentPrompt but replaces its symbol with this
// delivery-mode-aware implementation (packages/subagent/subagent/src/internal.ts).
const hostPromptDeliver = Symbol.for('dsh.subagent.deliverPrompt');
const treeWork = new WeakMap();
function treeBoundary(runtime) {
    const tree = runtime;
    if (typeof tree.rootOf !== 'function' || typeof tree.prompt !== 'function')
        return undefined;
    if (typeof tree.manager?.deliverToMember !== 'function' || typeof tree.manager.dispose !== 'function'
        || !(tree.manager.resident instanceof Map))
        return unsupported('missing audited tree delivery manager');
    return tree;
}
/** Track exact branch work before its first await so a targeted stop can join it. */
function trackTreeWork(manager, root, branch, signal, operation) {
    const pending = treeWork.get(manager) ?? new Set();
    treeWork.set(manager, pending);
    const controller = new AbortController();
    let finish;
    const settled = new Promise(resolve => { finish = resolve; });
    const work = { root, branch, controller, settled };
    pending.add(work);
    try {
        return operation(AbortSignal.any([signal, controller.signal])).finally(() => { pending.delete(work); finish(); });
    }
    catch (error) {
        pending.delete(work);
        finish();
        throw error;
    }
}
function deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, delivery) {
    const root = tree.rootOf.call(runtime, parent);
    return tree.manager.deliverToMember.call(tree.manager, root, childId, content, {
        source, signal, delivery,
        // Recheck the exact live caller immediately before native inbox acceptance.
        authorize: () => {
            if (tree.rootOf.call(runtime, parent) !== root)
                throw new dshSubagent.SubagentError('AgentTeams caller left its subagent tree', 'UNAUTHORIZED');
        },
    });
}
/** Harness 0.3 moved child preparation into the manager. Older providers supply the hook. */
export function supportsContinuableMembers(provider) {
    if ('continuable' in provider)
        return provider.continuable === true;
    return 'prepareContinuable' in provider && typeof provider.prepareContinuable === 'function';
}
export function usesManagedActivations(runtime) {
    return typeof runtime.startActivation === 'function';
}
export async function startMember(runtime, spec) {
    const host = runtime;
    if (typeof host.startActivation === 'function') {
        const { persona: _persona, toolFilter: _filter, ...request } = spec.request;
        const activation = await Reflect.apply(host.startActivation, runtime, [treeBoundary(runtime) === undefined
                ? { ...spec, request, delivery: 'parent' }
                : { provider: spec.provider, label: spec.label, ...request, signal: spec.signal, delivery: 'parent' }]);
        // Preserve native settlement as the missing-report/error fallback on both
        // fresh and resumed activations. mailbox.ts deduplicates successful reports.
        void activation.result.catch(() => undefined);
        return activation;
    }
    if (typeof host.startContinuable !== 'function')
        return unsupported('missing member creation API');
    return host.startContinuable.call(runtime, spec);
}
function nonNegativeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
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
export function hostDelegationBudget(runtime) {
    const resolve = runtime.resolveMaxDepth;
    if (typeof resolve !== 'function')
        return undefined;
    try {
        return nonNegativeInteger(resolve.call(runtime));
    }
    catch {
        // A host that refuses the configured shape keeps the advisory silent.
        return undefined;
    }
}
/**
 * Absolute delegation depth of one live agent: the Host function when present,
 * the persisted session header otherwise. The header is the authoritative,
 * monotone lower bound the Host itself uses, so the fallback cannot undercount.
 * @param agent - the agent whose depth is read.
 * @returns its non-negative depth, or `0` when neither source reports one.
 */
export function hostDelegationDepth(agent) {
    const read = dshSubagent.delegationDepthOf;
    if (typeof read === 'function') {
        try {
            const depth = nonNegativeInteger(read(agent));
            if (depth !== undefined)
                return depth;
        }
        catch {
            // Strict hosts reject an Agent without runtime options; the header is
            // still there and carries the same persisted depth.
        }
    }
    return nonNegativeInteger(agent.session?.header?.delegationDepth) ?? 0;
}
/**
 * Whether an error is the Host's own depth refusal. Duck-typed on purpose:
 * older hosts may not export `SubagentDepthError`, and the class name plus the
 * two numeric fields are the stable part of that contract.
 * @param error - the error thrown by a creation call.
 * @returns whether it is a Host depth refusal, narrowed to its numbers.
 */
export function isHostDepthRefusal(error) {
    if (error === null || typeof error !== 'object')
        return false;
    const candidate = error;
    return candidate.name === 'SubagentDepthError'
        && nonNegativeInteger(candidate.attemptedDepth) !== undefined
        && nonNegativeInteger(candidate.maxDepth) !== undefined;
}
/**
 * Rewrite the Host's terse depth refusal into an actionable AgentTeams error.
 * Every other error is returned unchanged, so provider, quota and contract
 * failures keep their own text.
 * @param error - the error thrown by a creation call.
 * @param memberName - the delegating member, when the parent chain names one.
 * @returns a new Error for a Host depth refusal, else the original error.
 */
export function explainDelegationRefusal(error, memberName) {
    if (!isHostDepthRefusal(error))
        return error;
    const who = memberName === undefined ? 'an AgentTeams member' : `member "${memberName}"`;
    const detail = error instanceof Error ? error.message : String(error);
    return new Error(`AgentTeams: ${who} cannot delegate — the Host refused a child at delegation depth ${error.attemptedDepth} `
        + `because its limit is ${error.maxDepth}. Raise the Host setting "Maximum recursion depth"`
        + ` (Plugins → Subagent → Limits, config subagent.maxDepth) to at least ${error.attemptedDepth}. `
        + 'memberMaxDepth only bounds how far AgentTeams members may go; it cannot raise the Host limit. '
        + `If the Host limit cannot be changed, report to the captain instead of delegating. (host: ${detail})`, { cause: error });
}
/**
 * Wrap every available creation API, restoring only this plugin's own methods.
 * @param ctx - the plugin context (injects `subagents`).
 * @param check - the member-relative policy check, run before the Host call.
 * @param onError - optional translator for a failed creation; the default
 *   rethrows the Host error untouched.
 */
export function guardSubagentCreation(ctx, check, onError) {
    const runtime = ctx.subagents;
    const tree = treeBoundary(ctx.subagents);
    ctx.effect(() => {
        const disposers = [];
        for (const key of ['start', 'startContinuable', 'startActivation']) {
            const original = runtime[key];
            if (typeof original !== 'function')
                continue;
            const descriptor = Object.getOwnPropertyDescriptor(runtime, key);
            const guarded = async (...args) => {
                const request = key === 'start' ? args[1] : key === 'startActivation' && tree !== undefined
                    ? args[0] : args[0].request;
                const parent = request.parent;
                check(parent);
                try {
                    if (key === 'startActivation' && tree !== undefined) {
                        const spec = args[0];
                        const root = tree.rootOf.call(ctx.subagents, parent);
                        const branch = [parent.id, ...tree.manager.resident.get(parent.id)?.ancestors ?? []];
                        return await trackTreeWork(tree.manager, root, branch, spec.signal, signal => Reflect.apply(original, ctx.subagents, [{ ...spec, signal }]));
                    }
                    return await Reflect.apply(original, ctx.subagents, args);
                }
                catch (error) {
                    if (onError === undefined)
                        throw error;
                    throw onError(error, parent);
                }
            };
            Object.defineProperty(runtime, key, { value: guarded, writable: true, configurable: true });
            disposers.push(() => {
                if (Object.getOwnPropertyDescriptor(runtime, key)?.value !== guarded)
                    return;
                if (descriptor === undefined)
                    Reflect.deleteProperty(runtime, key);
                else
                    Object.defineProperty(runtime, key, descriptor);
            });
        }
        return () => { for (const dispose of disposers)
            dispose(); };
    }, 'agent-teams: member delegation budget');
}
function boundary(runtime) {
    return runtime;
}
function unsupported(detail) {
    throw new Error(`agent-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`);
}
/** Package identity a released plugin-wrapper source names on older hosts. */
export const AGENT_TEAMS_PLUGIN_NAME = '@nanmicoder/dsh-agent-teams';
/**
 * First stored format generation whose migration edges admit producer-owned
 * source kinds. The released v2→v3 payload audit validates every message source
 * against a closed list of released kinds, so a stored format older than this
 * must carry a released source or the whole session becomes unreadable once a
 * newer host opens it (#160).
 */
export const RELEASED_SOURCE_VOCABULARY_VERSION = 3;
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
export function observedSessionFormatVersion(subject) {
    const version = subject?.session?.header?.version;
    return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : undefined;
}
/**
 * Stored session format generation of the running host; 0 when neither the live
 * session nor the resolved module exposes one.
 * @param observed - a live session observation; preferred over the module constant.
 */
export function hostSessionFormatVersion(observed) {
    if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0)
        return observed;
    const version = dshSession.SESSION_FORMAT_VERSION;
    return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 0;
}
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
export function agentTeamsSource(modern, observed) {
    if (hostSessionFormatVersion(observed) >= RELEASED_SOURCE_VOCABULARY_VERSION)
        return modern;
    // Released-format hosts persist plugin-authored messages as this wrapper; the
    // current vocabulary retired it, so the cast stays confined to this branch
    // and `modern` is the only shape a current host ever sees.
    return { kind: 'plugin', plugin: AGENT_TEAMS_PLUGIN_NAME };
}
/**
 * 0.1.6 moved startup admission to serial agent/created. Older created events
 * have no source and precede session-start; ignore those until the old hook.
 * Keep the removed event's type confined to this audited compatibility seam.
 */
export function onAgentReady(ctx, listener) {
    const stopCreated = ctx.on('agent/created', payload => {
        if ('source' in payload)
            listener(payload.agent, true);
        return undefined;
    });
    const legacy = ctx;
    const stopLegacy = legacy.on('agent/session-start', ({ agent }) => listener(agent, false));
    return () => { stopCreated(); stopLegacy(); };
}
/**
 * Subscribe to the host's request recovery seam across the 0.4 boundary.
 * Legacy hosts emit `agent/request-error`; 0.4 replaced it with the
 * `agent/request-finish` waterfall, which also reports completed and aborted
 * attempts. Only failed attempts reach `listener`, and other finishes keep
 * delegating downstream. Returning `retry` remains the legacy same-step path;
 * 0.4 callers switch through the native model selection and a fresh turn.
 */
export function onRequestFailure(ctx, listener) {
    const legacy = ctx;
    const stopLegacy = legacy.on('agent/request-error', listener);
    const modern = ctx;
    const stopModern = modern.on('agent/request-finish', async (payload, next) => {
        if (payload.reason.kind !== 'error')
            return next();
        const code = payload.reason.failure?.code;
        if (typeof code !== 'string')
            return next();
        const message = payload.reason.failure?.message;
        return listener({
            agent: payload.agent,
            turn: payload.turn,
            step: payload.step,
            failure: { code, message: typeof message === 'string' ? message : code },
            signal: payload.signal,
        }, next);
    });
    return () => { stopLegacy(); stopModern(); };
}
function legacyOwnSessionEvents(session) {
    const current = session;
    if (typeof current.ownEvents === 'function')
        return current.ownEvents.call(session);
    const legacy = session;
    if (!Array.isArray(legacy.events))
        return unsupported('missing ownEvents/legacy session log');
    return legacy.events.slice(legacy.header.seedLength ?? 0);
}
/**
 * Search child-owned history in bounded reads on hosts with ranged snapshots.
 * Stop at the first match in the requested direction without copying the full log.
 */
export function findOwnSessionEvent(session, matches, options = {}) {
    const { order = 'oldest', fromSeq = 0 } = options;
    const start = Math.max(session.inheritedEventCount, fromSeq);
    const end = session.seq;
    const search = (events) => {
        if (order === 'oldest')
            return events.find(matches);
        for (let i = events.length - 1; i >= 0; i--) {
            const event = events[i];
            if (matches(event))
                return event;
        }
    };
    if (typeof session.snapshotEvents !== 'function' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
        return search(legacyOwnSessionEvents(session));
    }
    const batchSize = 256;
    let cursor = order === 'oldest' ? start : end;
    while (order === 'oldest' ? cursor < end : cursor > start) {
        const from = order === 'oldest' ? cursor : Math.max(start, cursor - batchSize);
        const to = order === 'oldest' ? Math.min(end, cursor + batchSize) : cursor;
        const event = search(session.snapshotEvents(from, to));
        if (event !== undefined)
            return event;
        cursor = order === 'oldest' ? to : from;
    }
}
/** Legacy hosts log each chunk separately; current hosts embed the committed stream. */
export function outputLimitTurn(event) {
    const record = event;
    if (record.type === 'assistant/chunk') {
        const { chunk, turn } = record.data;
        return chunk.type === 'finish' && chunk.reason.kind === 'max-tokens' ? turn : undefined;
    }
    if (record.type === 'assistant/message' && record.data.stream?.some(item => item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
        return record.data.turn;
    }
}
/** rc.2 summaries use tree names; the new structured reason owns the outcome. */
export function successfulSubagentSettlement(source) {
    if (source?.kind !== 'subagent-settled')
        return false;
    const current = source;
    return current.stopReason === undefined
        ? source.summary === `Background subagent ${source.senderSessionId} finished and will do no further work unless you send it more.`
        : current.stopReason === 'completed';
}
/** Install before the first request, including cold resume, with HMR cleanup. */
export function installContinuableMemberSetup(ctx, setup) {
    const runtime = boundary(ctx.subagents);
    if (typeof runtime.registerContinuableSetup === 'function') {
        // Upstream owns this registration with this.ctx.effect. Cordis resolves
        // that ctx to the accessing plugin, so its disposal revokes installations
        // even while the subagents service and child Agents remain live.
        runtime.registerContinuableSetup.call(ctx.subagents, (childCtx) => {
            if (childCtx.agent === undefined)
                return unsupported('legacy setup lacks child Agent');
            return setup(childCtx, childCtx.agent);
        });
        return;
    }
    if (treeBoundary(ctx.subagents) === undefined && ((typeof runtime[hostPromptQueue] !== 'function' && typeof runtime[hostPromptDeliver] !== 'function') || typeof runtime.sendMessage !== 'function')) {
        return unsupported('missing continuable setup and modern host queue');
    }
    const installed = new WeakSet();
    const active = new Set();
    ctx.effect(() => {
        const attach = (agent, vetoable) => {
            if (installed.has(agent))
                return;
            // Deliberately synchronous: awaiting here loses the first-request race.
            let teardown;
            try {
                teardown = setup(agent.ctx, agent);
            }
            catch (error) {
                if (vetoable)
                    throw error;
                // session-start is a notification: Harness logs a thrown listener and
                // still admits the first prompt. Reject request assembly explicitly so
                // a malformed saved route cannot silently execute on a default model.
                const failure = new Error(`agent-teams: member initialization failed: ${String(error)}`, { cause: error });
                ctx.logger.warn(failure.message);
                teardown = agent.ctx.on('agent/request', () => { throw failure; });
            }
            installed.add(agent);
            let disposed = false;
            const dispose = () => {
                if (disposed)
                    return;
                disposed = true;
                active.delete(dispose);
                installed.delete(agent);
                teardown();
            };
            active.add(dispose);
            // Listeners contributed to agent.ctx already follow its lifetime. Also
            // release our bookkeeping and remove them if this plugin is reloaded.
            try {
                agent.ctx.effect(() => dispose, 'agent-teams: child compatibility setup');
            }
            catch (error) {
                dispose();
                throw error;
            }
        };
        const stop = onAgentReady(ctx, attach);
        const cleanup = () => {
            stop();
            for (const dispose of [...active])
                dispose();
        };
        try {
            // Reloads keep Agents alive but dispose the previous plugin's setup.
            // Subscribe first, then hydrate the live registry; attach is idempotent.
            for (const agent of ctx.agents.list())
                attach(agent, false);
        }
        catch (error) {
            cleanup();
            throw error;
        }
        return cleanup;
    }, 'agent-teams: member lifecycle compatibility');
}
/** Queue a distinct host-authored turn; never substitute model-message steer. */
export async function queueMemberPrompt(runtime, parent, childId, content, signal) {
    const host = boundary(runtime);
    const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(parent));
    const tree = treeBoundary(runtime);
    if (tree !== undefined)
        return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, 'queue');
    if (typeof host.followup === 'function') {
        return host.followup.call(runtime, parent, childId, content, { source, signal });
    }
    const deliver = host[hostPromptDeliver];
    if (typeof deliver === 'function')
        return deliver.call(runtime, parent, childId, content, source, signal, 'queue');
    const queue = host[hostPromptQueue];
    if (typeof queue !== 'function')
        return unsupported('missing host FIFO delivery');
    return queue.call(runtime, parent, childId, content, source, signal);
}
/** Coordination joins the nearest step, including waking an idle/cold child. */
export async function steerMemberPrompt(runtime, parent, childId, content, signal, live) {
    const host = boundary(runtime);
    const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(live ?? parent));
    const tree = treeBoundary(runtime);
    if (tree !== undefined)
        return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, 'steer');
    const deliver = host[hostPromptDeliver];
    if (typeof deliver === 'function')
        return deliver.call(runtime, parent, childId, content, source, signal, 'steer');
    if (typeof host.sendMessage === 'function')
        return host.sendMessage.call(runtime, parent, childId, content, { signal });
    if (typeof host.followup === 'function') {
        if (live === undefined)
            return queueMemberPrompt(runtime, parent, childId, content, signal);
        if (live.id !== childId || live.session.header.parentSession !== parent.id)
            throw new Error('invalid member steering authority');
        signal.throwIfAborted();
        const message = createUserMessage({ content, source });
        live.steer(message);
        return message.id;
    }
    return unsupported('missing step-boundary message delivery');
}
/** Guard all resumable delivery paths, preserving the native service receiver. */
export function guardSubagentDelivery(ctx, isRetired) {
    const runtime = ctx.subagents;
    const tree = treeBoundary(runtime);
    if (tree !== undefined) {
        const manager = tree.manager;
        ctx.effect(() => {
            const original = manager.deliverToMember;
            const descriptor = Object.getOwnPropertyDescriptor(manager, 'deliverToMember');
            let active = true;
            const guarded = async (root, childId, content, options) => {
                if (!active)
                    return original.call(manager, root, childId, content, options);
                const branch = [childId, ...manager.resident.get(childId)?.ancestors ?? []];
                return trackTreeWork(manager, root, branch, options.signal, async (signal) => {
                    signal.throwIfAborted();
                    if (await isRetired(root, childId)) {
                        throw new dshSubagent.SubagentError(`AgentTeams member "${childId}" was retired and cannot be resumed`, 'NOT_RESUMABLE');
                    }
                    signal.throwIfAborted();
                    return original.call(manager, root, childId, content, { ...options, signal });
                });
            };
            manager.deliverToMember = guarded;
            return () => {
                active = false;
                if (Object.getOwnPropertyDescriptor(manager, 'deliverToMember')?.value !== guarded)
                    return;
                if (descriptor === undefined)
                    Reflect.deleteProperty(manager, 'deliverToMember');
                else
                    Object.defineProperty(manager, 'deliverToMember', descriptor);
            };
        }, 'agent-teams: tree retired member guard');
        return;
    }
    const host = boundary(runtime);
    const legacy = host.followup;
    const queue = host[hostPromptQueue];
    const deliver = host[hostPromptDeliver];
    const send = host.sendMessage;
    if (typeof legacy !== 'function' && ((typeof queue !== 'function' && typeof deliver !== 'function') || typeof send !== 'function')) {
        return unsupported('cannot install complete retired-member guard');
    }
    ctx.effect(() => {
        const descriptors = new Map([
            ['followup', Object.getOwnPropertyDescriptor(host, 'followup')],
            [hostPromptQueue, Object.getOwnPropertyDescriptor(host, hostPromptQueue)],
            [hostPromptDeliver, Object.getOwnPropertyDescriptor(host, hostPromptDeliver)],
            ['sendMessage', Object.getOwnPropertyDescriptor(host, 'sendMessage')],
        ]);
        let active = true;
        const check = async (sender, targetId) => {
            if (active && await isRetired(sender, targetId)) {
                throw new dshSubagent.SubagentError(`AgentTeams member "${targetId}" was retired and cannot be resumed`, 'NOT_RESUMABLE');
            }
        };
        const guardedLegacy = async (parent, childId, content, options) => {
            await check(parent, childId);
            return legacy.call(runtime, parent, childId, content, options);
        };
        const guardedQueue = async (parent, childId, content, source, signal) => {
            await check(parent, childId);
            return queue.call(runtime, parent, childId, content, source, signal);
        };
        const guardedSend = async (sender, targetId, content, options) => {
            await check(sender, targetId);
            return send.call(runtime, sender, targetId, content, options);
        };
        const guardedDeliver = async (parent, childId, content, source, signal, delivery) => {
            await check(parent, childId);
            return deliver.call(runtime, parent, childId, content, source, signal, delivery);
        };
        if (typeof legacy === 'function')
            host.followup = guardedLegacy;
        if (typeof queue === 'function')
            host[hostPromptQueue] = guardedQueue;
        if (typeof deliver === 'function')
            host[hostPromptDeliver] = guardedDeliver;
        if (typeof send === 'function')
            host.sendMessage = guardedSend;
        // Cordis wraps method reads in fresh Proxies. Compare the actual own
        // descriptor to restore only our contribution, including prototype methods.
        const restore = (key, installed) => {
            if (Object.getOwnPropertyDescriptor(host, key)?.value !== installed)
                return;
            const original = descriptors.get(key);
            if (original === undefined)
                Reflect.deleteProperty(host, key);
            else
                Object.defineProperty(host, key, original);
        };
        return () => {
            active = false;
            if (typeof legacy === 'function')
                restore('followup', guardedLegacy);
            if (typeof queue === 'function')
                restore(hostPromptQueue, guardedQueue);
            if (typeof deliver === 'function')
                restore(hostPromptDeliver, guardedDeliver);
            if (typeof send === 'function')
                restore('sendMessage', guardedSend);
        };
    }, 'agent-teams: retired member guard');
}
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
export function workspaceDirectory(registry, workspace) {
    const legacy = workspace;
    if (typeof legacy.path === 'string' && legacy.path !== '')
        return legacy.path;
    const current = workspace;
    const unavailable = (detail, cause) => new Error(`agent-teams: cannot resolve workspace directory: ${detail}`, cause === undefined ? undefined : { cause });
    if (typeof current.defaultEnvironmentId !== 'string' || current.defaultEnvironmentId === '') {
        throw unavailable('the workspace has neither a path nor a default environment id');
    }
    const environments = registry.environments;
    if (typeof environments?.mainDirectory !== 'function') {
        throw unavailable('the host workspace registry cannot resolve environment directories');
    }
    let directory;
    try {
        directory = environments.mainDirectory(current.defaultEnvironmentId);
    }
    catch (error) {
        throw unavailable(error instanceof Error ? error.message : String(error), error);
    }
    if (typeof directory !== 'string' || directory === '') {
        throw unavailable('the default environment has no directory');
    }
    return directory;
}
/**
 * Names the host's `tools.restrict()` would admit for this agent's layer
 * chain, or undefined when the host does not expose its registry view.
 * restrict() rejects unknown names with a hard error, so the spawn path must
 * check entries against this view before forwarding them. Source:
 * dsh-tools view()/restrict() in 0.1.5-rc.1; older Harness generations lack
 * the surface and keep the verbatim list.
 */
export function restrictableToolNames(agent) {
    const tools = agent?.ctx?.tools;
    if (typeof tools?.view !== 'function')
        return undefined;
    try {
        const names = tools.view.call(tools, agent.ctx)?.restrictableNames;
        return names instanceof Set ? names : undefined;
    }
    catch {
        return undefined;
    }
}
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
export function memberToolFilter(maxDepth, knownTools) {
    return resolveMemberToolFilter(undefined, { maxDepth, knownTools });
}
/**
 * Names a `tools.restrict()` rejection reported as unknown, or an empty list
 * for every other failure. The host names the offenders verbatim
 * (`tools.restrict() names unknown global tool "x"; known global tools: …`);
 * only that report may relax a filter (#164, #166).
 */
function unknownToolNames(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('unknown global tool') && !message.includes('unknown inherited tool'))
        return [];
    return [...message.matchAll(/"([^"]+)"/g)].map(match => match[1]);
}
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
export async function startMemberWithLenientFilter(start, filter, relaxableDeny = BUILTIN_DENY_TOOLS) {
    const current = {
        ...filter.allow === undefined ? {} : { allow: [...filter.allow] },
        deny: [...filter.deny],
    };
    for (;;) {
        try {
            return await start(current);
        }
        catch (error) {
            const unknown = unknownToolNames(error);
            if (unknown.length === 0)
                throw error;
            const droppable = unknown.filter(name => relaxableDeny.includes(name) && current.deny.includes(name));
            if (droppable.length === 0)
                throw error;
            current.deny = current.deny.filter(name => !droppable.includes(name));
        }
    }
}
/** Targeted recursive cancellation renamed with the unified activation manager. */
export async function drainMemberChildren(runtime, parent, ids) {
    const tree = treeBoundary(runtime);
    if (tree !== undefined) {
        const root = tree.rootOf.call(runtime, parent);
        const selected = new Set(ids);
        // The native tree-wide drain also stops unrelated siblings and permanently
        // closes the captain. Join only work in the selected creation branches.
        const pending = [...treeWork.get(tree.manager) ?? []].filter(work => work.root === root && work.branch.some(id => selected.has(id)));
        for (const work of pending)
            work.controller.abort();
        await Promise.all(pending.map(work => work.settled));
        const targets = [...tree.manager.resident.values()].filter(item => item.root === root
            && item.maintenance !== true
            && item.ancestors.includes(parent.id) && (selected.has(item.childId) || item.ancestors.some(id => selected.has(id))));
        const results = await Promise.allSettled(targets.map(item => tree.manager.dispose.call(tree.manager, item)));
        const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (failures.length)
            throw new AggregateError(failures, 'AgentTeams member teardown failed');
        return;
    }
    const host = runtime;
    const drain = host.drainChildren ?? host.drainContinuableChildren;
    if (typeof drain !== 'function')
        return unsupported('missing targeted child drain');
    await drain.call(runtime, parent, ids);
}
/**
 * Whether `childId` is currently held by a temporary Harness 0.2.3-alpha.2+
 * cold maintenance restore (for example `ctx.subagents.selectModel()`).
 * Maintenance restores must never be clobbered with an older `team.json` route
 * or treated as a live working member.
 */
export function isMaintenanceActivation(runtime, childId) {
    try {
        const tree = treeBoundary(runtime);
        return tree?.manager.resident.get(childId)?.maintenance === true;
    }
    catch {
        return false;
    }
}
/**
 * Safe provider listing for error diagnostics: `ctx.subagents.list()` was
 * removed in Harness 0.2.2+, so feature-detect before calling.
 */
export function availableSubagentProviders(runtime) {
    const host = runtime;
    if (typeof host.list !== 'function')
        return [];
    try {
        return [...host.list()];
    }
    catch {
        return [];
    }
}
/**
 * Switch a continuable subagent's model via Harness 0.2.3-alpha.2+'s official
 * `ctx.subagents.selectModel()` (handles both resident and cold children,
 * flushes, and verifies durable readback without modifying `agentDefaultModel`).
 */
export async function selectSubagentModel(runtime, childId, selection, authority, signal) {
    const host = runtime;
    if (typeof host.selectModel !== 'function')
        return { supported: false };
    const selected = await host.selectModel.call(runtime, childId, selection, authority, signal ?? new AbortController().signal);
    return { supported: true, selected };
}
function getOptionalService(ctx, name) {
    const candidate = ctx;
    return typeof candidate.get === 'function' ? candidate.get(name) : undefined;
}
/**
 * Explicitly flush durable session events when the host exposes `ctx.sessions.flush`.
 * Harness does not flush automatically on `turn/end`, so critical mutations
 * (model switches, pause checkpoints, compaction) must flush explicitly.
 */
export async function flushAgentSession(ctx, session) {
    const sessions = getOptionalService(ctx, 'sessions');
    if (typeof sessions?.flush !== 'function')
        return;
    await sessions.flush(session);
}
/**
 * Whether upstream DSH's built-in `agent-team` mode (`ctx.agentTeams`) is
 * currently enabled on this root session alongside `@nanmicoder/dsh-agent-teams`.
 */
export function isOfficialAgentTeamEnabled(ctx, agent) {
    if (agent === undefined)
        return false;
    const agentCtx = agent.ctx;
    const official = (agentCtx?.get?.('agentTeams') ?? getOptionalService(ctx, 'agentTeams'));
    if (typeof official?.isEnabled !== 'function')
        return false;
    try {
        return official.isEnabled(agent) === true;
    }
    catch {
        return false;
    }
}
