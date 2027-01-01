/**
 * The audited Harness 0.1.2 / 0.1.5 / 0.1.7 subagent boundary. Keep version-specific shapes
 * here: API presence alone is not a promise of support for future versions.
 *
 * Alpha.2 owns followup/registerContinuableSetup; Alpha.5 and rc.1 own a
 * host-only FIFO queue; 0.1.5 uses a queue/steer deliverer. Both emit
 * synchronous agent/session-start with the explicit Agent. Their public
 * sendMessage instead steers a running Agent and must never carry team jobs.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, MessageId, MessageSource, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as dshSession from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as dshSubagent from '@deepseek-ai/dsh-subagent'
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter, type MemberToolFilter } from './tool-policies.ts'

/**
 * Exact protocol exported by dsh-subagent/internal in Alpha.5 and rc.1.
 * That subpath does not exist in Alpha.2, so importing it statically prevents
 * the plugin from loading there. This small adapter uses the same process-
 * stable symbol and call signature as upstream queueHostSubagentPrompt.
 * Source: packages/subagent/subagent/src/internal.ts at dsh-v0.1.2-rc.1.
 */
const hostPromptQueue = Symbol.for('dsh.subagent.queuePrompt')
// 0.1.5 keeps queueHostSubagentPrompt but replaces its symbol with this
// delivery-mode-aware implementation (packages/subagent/subagent/src/internal.ts).
const hostPromptDeliver = Symbol.for('dsh.subagent.deliverPrompt')
type Setup = (childCtx: Context, child: Agent) => () => void
type LegacySetup = (childCtx: Context & { agent?: Agent }) => () => void
type Followup = (parent: Agent, childId: SessionId, content: ContentBlock[], options: {
  source: MessageSource; signal: AbortSignal
}) => Promise<MessageId>
type Queue = (parent: Agent, childId: SessionId, content: ContentBlock[], source: MessageSource, signal: AbortSignal) => Promise<MessageId>
type Deliver = (parent: Agent, childId: SessionId, content: ContentBlock[], source: MessageSource, signal: AbortSignal, delivery: 'queue' | 'steer') => Promise<MessageId>
type Send = (sender: Agent, targetId: SessionId, content: ContentBlock[], options: { signal: AbortSignal }) => Promise<MessageId>
interface RuntimeBoundary {
  followup?: Followup
  registerContinuableSetup?: (setup: LegacySetup) => () => void
  sendMessage?: Send
  [hostPromptQueue]?: Queue
  [hostPromptDeliver]?: Deliver
}

/**
 * Audited 0.2.2-rc.2 tree manager seam. Upstream removed the symbol adapter
 * without a public host-authored FIFO replacement. All native model/browser
 * delivery converges on deliverToMember; keep that receiver, authorization,
 * cancellation, provenance and wake/restore transaction intact.
 * Source: dsh-v0.2.2-rc.2 subagent/src/{index,manager}.ts.
 */
interface TreeActivation {
  childId: SessionId
  root: Agent
  ancestors: readonly SessionId[]
  /** Harness 0.2.3-alpha.2+ marks temporary cold selectModel() activations as maintenance. */
  maintenance?: boolean
}
interface TreeDeliveryOptions {
  source: MessageSource
  signal: AbortSignal
  delivery: 'queue' | 'steer'
  authorize?: () => void
}
type TreeDeliver = (root: Agent, childId: SessionId, content: ContentBlock[], options: TreeDeliveryOptions) => Promise<MessageId>
interface TreeManager {
  deliverToMember: TreeDeliver
  resident: ReadonlyMap<SessionId, TreeActivation>
  dispose: (activation: TreeActivation) => Promise<void>
}
interface TreeBoundary {
  rootOf: (caller: Agent) => Agent
  manager: TreeManager
}
interface TreeWork {
  root: Agent
  branch: readonly SessionId[]
  controller: AbortController
  settled: Promise<void>
}
const treeWork = new WeakMap<TreeManager, Set<TreeWork>>()

function treeBoundary(runtime: Context['subagents']): TreeBoundary | undefined {
  const tree = runtime as unknown as TreeBoundary & { prompt?: unknown }
  if (typeof tree.rootOf !== 'function' || typeof tree.prompt !== 'function') return undefined
  if (typeof tree.manager?.deliverToMember !== 'function' || typeof tree.manager.dispose !== 'function'
      || !(tree.manager.resident instanceof Map)) return unsupported('missing audited tree delivery manager')
  return tree
}

/** Track exact branch work before its first await so a targeted stop can join it. */
function trackTreeWork<T>(
  manager: TreeManager, root: Agent, branch: readonly SessionId[], signal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const pending = treeWork.get(manager) ?? new Set<TreeWork>()
  treeWork.set(manager, pending)
  const controller = new AbortController()
  let finish!: () => void
  const settled = new Promise<void>(resolve => { finish = resolve })
  const work = { root, branch, controller, settled }
  pending.add(work)
  try {
    return operation(AbortSignal.any([signal, controller.signal])).finally(() => { pending.delete(work); finish() })
  } catch (error) {
    pending.delete(work)
    finish()
    throw error
  }
}

function deliverTreePrompt(
  runtime: Context['subagents'], tree: TreeBoundary, parent: Agent, childId: SessionId,
  content: ContentBlock[], source: MessageSource, signal: AbortSignal, delivery: 'queue' | 'steer',
): Promise<MessageId> {
  const root = tree.rootOf.call(runtime, parent)
  return tree.manager.deliverToMember.call(tree.manager, root, childId, content, {
    source, signal, delivery,
    // Recheck the exact live caller immediately before native inbox acceptance.
    authorize: () => {
      if (tree.rootOf.call(runtime, parent) !== root) throw new dshSubagent.SubagentError('AgentTeams caller left its subagent tree', 'UNAUTHORIZED')
    },
  })
}

/** Version-independent creation contract; legacy-only options stay at this seam. */
export interface MemberStartSpec {
  provider: string
  label: string
  request: {
    parent: Agent
    prompt: ContentBlock[]
    agentOptions?: AgentOptions
    persona?: string
    toolFilter?: MemberToolFilter
  }
  signal: AbortSignal
}
interface CreationBoundary {
  start?: (name: string, request: MemberStartSpec['request']) => Promise<unknown>
  startContinuable?: (spec: MemberStartSpec) => Promise<{ childId: SessionId }>
  startActivation?: (spec: MemberStartSpec & { delivery: 'parent' }) => Promise<{
    childId: SessionId
    result: Promise<unknown>
  }>
}
/** Harness 0.3 moved child preparation into the manager. Older providers supply the hook. */
export function supportsContinuableMembers(provider: object): boolean {
  if ('continuable' in provider) return provider.continuable === true
  return 'prepareContinuable' in provider && typeof provider.prepareContinuable === 'function'
}

export function usesManagedActivations(runtime: Context['subagents']): boolean {
  return typeof (runtime as unknown as CreationBoundary).startActivation === 'function'
}

export async function startMember(runtime: Context['subagents'], spec: MemberStartSpec): Promise<{ childId: SessionId }> {
  const host = runtime as unknown as CreationBoundary
  if (typeof host.startActivation === 'function') {
    const { persona: _persona, toolFilter: _filter, ...request } = spec.request
    const activation = await Reflect.apply(host.startActivation, runtime, [treeBoundary(runtime) === undefined
      ? { ...spec, request, delivery: 'parent' }
      : { provider: spec.provider, label: spec.label, ...request, signal: spec.signal, delivery: 'parent' }]) as { childId: SessionId; result: Promise<unknown> }
    // Preserve native settlement as the missing-report/error fallback on both
    // fresh and resumed activations. mailbox.ts deduplicates successful reports.
    void activation.result.catch(() => undefined)
    return activation
  }
  if (typeof host.startContinuable !== 'function') return unsupported('missing member creation API')
  return host.startContinuable.call(runtime, spec)
}

/** Structural view of the Host delegation-depth API (absent on older hosts). */
interface DelegationDepthView {
  resolveMaxDepth?: (configured?: number | 'provider-managed') => unknown
  delegationDepthOf?: (agent: Agent) => unknown
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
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
export function hostDelegationBudget(runtime: Context['subagents']): number | undefined {
  const resolve = (runtime as unknown as DelegationDepthView).resolveMaxDepth
  if (typeof resolve !== 'function') return undefined
  try {
    return nonNegativeInteger(resolve.call(runtime))
  } catch {
    // A host that refuses the configured shape keeps the advisory silent.
    return undefined
  }
}

/**
 * Absolute delegation depth of one live agent: the Host function when present,
 * the persisted session header otherwise. The header is the authoritative,
 * monotone lower bound the Host itself uses, so the fallback cannot undercount.
 * @param agent - the agent whose depth is read.
 * @returns its non-negative depth, or `0` when neither source reports one.
 */
export function hostDelegationDepth(agent: Agent): number {
  const read = (dshSubagent as unknown as DelegationDepthView).delegationDepthOf
  if (typeof read === 'function') {
    try {
      const depth = nonNegativeInteger(read(agent))
      if (depth !== undefined) return depth
    } catch {
      // Strict hosts reject an Agent without runtime options; the header is
      // still there and carries the same persisted depth.
    }
  }
  return nonNegativeInteger(agent.session?.header?.delegationDepth) ?? 0
}

/**
 * Whether an error is the Host's own depth refusal. Duck-typed on purpose:
 * older hosts may not export `SubagentDepthError`, and the class name plus the
 * two numeric fields are the stable part of that contract.
 * @param error - the error thrown by a creation call.
 * @returns whether it is a Host depth refusal, narrowed to its numbers.
 */
export function isHostDepthRefusal(error: unknown): error is { attemptedDepth: number; maxDepth: number } {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; attemptedDepth?: unknown; maxDepth?: unknown }
  return candidate.name === 'SubagentDepthError'
    && nonNegativeInteger(candidate.attemptedDepth) !== undefined
    && nonNegativeInteger(candidate.maxDepth) !== undefined
}

/**
 * Rewrite the Host's terse depth refusal into an actionable AgentTeams error.
 * Every other error is returned unchanged, so provider, quota and contract
 * failures keep their own text.
 * @param error - the error thrown by a creation call.
 * @param memberName - the delegating member, when the parent chain names one.
 * @returns a new Error for a Host depth refusal, else the original error.
 */
export function explainDelegationRefusal(error: unknown, memberName: string | undefined): unknown {
  if (!isHostDepthRefusal(error)) return error
  const who = memberName === undefined ? 'an AgentTeams member' : `member "${memberName}"`
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `AgentTeams: ${who} cannot delegate — the Host refused a child at delegation depth ${error.attemptedDepth} `
    + `because its limit is ${error.maxDepth}. Raise the Host setting "Maximum recursion depth"`
    + ` (Plugins → Subagent → Limits, config subagent.maxDepth) to at least ${error.attemptedDepth}. `
    + 'memberMaxDepth only bounds how far AgentTeams members may go; it cannot raise the Host limit. '
    + `If the Host limit cannot be changed, report to the captain instead of delegating. (host: ${detail})`,
    { cause: error },
  )
}

/**
 * Wrap every available creation API, restoring only this plugin's own methods.
 * @param ctx - the plugin context (injects `subagents`).
 * @param check - the member-relative policy check, run before the Host call.
 * @param onError - optional translator for a failed creation; the default
 *   rethrows the Host error untouched.
 */
export function guardSubagentCreation(
  ctx: Context,
  check: (parent: Agent) => void,
  onError?: (error: unknown, parent: Agent) => unknown,
): void {
  const runtime = ctx.subagents as unknown as CreationBoundary
  const tree = treeBoundary(ctx.subagents)
  ctx.effect(() => {
    const disposers: (() => void)[] = []
    for (const key of ['start', 'startContinuable', 'startActivation'] as const) {
      const original = runtime[key]
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(runtime, key)
      const guarded = async (...args: unknown[]): Promise<unknown> => {
        const request = key === 'start' ? args[1] : key === 'startActivation' && tree !== undefined
          ? args[0] : (args[0] as MemberStartSpec).request
        const parent = (request as MemberStartSpec['request']).parent
        check(parent)
        try {
          if (key === 'startActivation' && tree !== undefined) {
            const spec = args[0] as { signal: AbortSignal }
            const root = tree.rootOf.call(ctx.subagents, parent)
            const branch = [parent.id, ...tree.manager.resident.get(parent.id)?.ancestors ?? []]
            return await trackTreeWork(tree.manager, root, branch, spec.signal, signal =>
              Reflect.apply(original, ctx.subagents, [{ ...spec, signal }]) as Promise<unknown>)
          }
          return await Reflect.apply(original, ctx.subagents, args)
        } catch (error: unknown) {
          if (onError === undefined) throw error
          throw onError(error, parent)
        }
      }
      Object.defineProperty(runtime, key, { value: guarded, writable: true, configurable: true })
      disposers.push(() => {
        if (Object.getOwnPropertyDescriptor(runtime, key)?.value !== guarded) return
        if (descriptor === undefined) Reflect.deleteProperty(runtime, key)
        else Object.defineProperty(runtime, key, descriptor)
      })
    }
    return () => { for (const dispose of disposers) dispose() }
  }, 'agent-teams: member delegation budget')
}

function boundary(runtime: Context['subagents']): RuntimeBoundary {
  return runtime as unknown as RuntimeBoundary
}

function unsupported(detail: string): never {
  throw new Error(`agent-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`)
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agent-teams': { readonly kind: 'agent-teams' }
  }
}

/** Package identity a released plugin-wrapper source names on older hosts. */
export const AGENT_TEAMS_PLUGIN_NAME = '@nanmicoder/dsh-agent-teams'

/**
 * First stored format generation whose migration edges admit producer-owned
 * source kinds. The released v2→v3 payload audit validates every message source
 * against a closed list of released kinds, so a stored format older than this
 * must carry a released source or the whole session becomes unreadable once a
 * newer host opens it (#160).
 */
export const RELEASED_SOURCE_VOCABULARY_VERSION = 3

/** Source kinds this plugin mints on a host whose stored format admits them. */
export type AgentTeamsSource =
  | { readonly kind: 'agent-teams' }
  | { readonly kind: 'agent-teams-command'; readonly goal?: string; readonly profile?: string }

/** Anything that exposes the stored format generation on its live session header. */
export interface SessionFormatBearer {
  readonly session?: { readonly header?: { readonly version?: unknown } } | undefined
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
export function observedSessionFormatVersion(subject?: SessionFormatBearer): number | undefined {
  const version = subject?.session?.header?.version
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : undefined
}

/**
 * Stored session format generation of the running host; 0 when neither the live
 * session nor the resolved module exposes one.
 * @param observed - a live session observation; preferred over the module constant.
 */
export function hostSessionFormatVersion(observed?: number): number {
  if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0) return observed
  const version = (dshSession as unknown as { SESSION_FORMAT_VERSION?: number }).SESSION_FORMAT_VERSION
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 0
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
export function agentTeamsSource(modern: AgentTeamsSource, observed?: number): MessageSource {
  if (hostSessionFormatVersion(observed) >= RELEASED_SOURCE_VOCABULARY_VERSION) return modern
  // Released-format hosts persist plugin-authored messages as this wrapper; the
  // current vocabulary retired it, so the cast stays confined to this branch
  // and `modern` is the only shape a current host ever sees.
  return { kind: 'plugin', plugin: AGENT_TEAMS_PLUGIN_NAME } as unknown as MessageSource
}

/**
 * 0.1.6 moved startup admission to serial agent/created. Older created events
 * have no source and precede session-start; ignore those until the old hook.
 * Keep the removed event's type confined to this audited compatibility seam.
 */
export function onAgentReady(ctx: Context, listener: (agent: Agent, vetoable: boolean) => void): () => void {
  const stopCreated = ctx.on('agent/created', payload => {
    if ('source' in payload) listener(payload.agent, true)
    return undefined
  })
  const legacy = ctx as unknown as {
    on(name: 'agent/session-start', listener: (payload: { agent: Agent }) => void): () => void
  }
  const stopLegacy = legacy.on('agent/session-start', ({ agent }) => listener(agent, false))
  return () => { stopCreated(); stopLegacy() }
}

/** Failed request shape shared by the legacy and 0.4 recovery seams. */
export interface HostRequestFailure {
  agent: Agent
  turn: number
  step: number
  failure: { code: string; message: string }
  signal: AbortSignal
}

type RequestRecoveryAction = { kind: 'retry'; beforeResend?: () => Promise<void> } | undefined
type RequestRecoveryNext = () => Promise<RequestRecoveryAction>

/**
 * Subscribe to the host's request recovery seam across the 0.4 boundary.
 * Legacy hosts emit `agent/request-error`; 0.4 replaced it with the
 * `agent/request-finish` waterfall, which also reports completed and aborted
 * attempts. Only failed attempts reach `listener`, and other finishes keep
 * delegating downstream. Returning `retry` remains the legacy same-step path;
 * 0.4 callers switch through the native model selection and a fresh turn.
 */
export function onRequestFailure(
  ctx: Context,
  listener: (payload: HostRequestFailure, next: RequestRecoveryNext) => Promise<RequestRecoveryAction>,
): () => void {
  const legacy = ctx as unknown as {
    on(name: 'agent/request-error', listener: (payload: HostRequestFailure, next: RequestRecoveryNext) => Promise<RequestRecoveryAction>): () => void
  }
  const stopLegacy = legacy.on('agent/request-error', listener)
  const modern = ctx as unknown as {
    on(name: 'agent/request-finish', listener: (payload: {
      agent: Agent
      turn: number
      step: number
      reason: { kind: string; failure?: { code?: unknown; message?: unknown } }
      signal: AbortSignal
    }, next: RequestRecoveryNext) => Promise<RequestRecoveryAction>): () => void
  }
  const stopModern = modern.on('agent/request-finish', async (payload, next) => {
    if (payload.reason.kind !== 'error') return next()
    const code = payload.reason.failure?.code
    if (typeof code !== 'string') return next()
    const message = payload.reason.failure?.message
    return listener({
      agent: payload.agent,
      turn: payload.turn,
      step: payload.step,
      failure: { code, message: typeof message === 'string' ? message : code },
      signal: payload.signal,
    }, next)
  })
  return () => { stopLegacy(); stopModern() }
}

function legacyOwnSessionEvents(session: Session): readonly SessionEvent[] {
  const current = session as unknown as { ownEvents?: () => readonly SessionEvent[] }
  if (typeof current.ownEvents === 'function') return current.ownEvents.call(session)
  const legacy = session as unknown as { events?: readonly SessionEvent[]; header: { seedLength?: number } }
  if (!Array.isArray(legacy.events)) return unsupported('missing ownEvents/legacy session log')
  return legacy.events.slice(legacy.header.seedLength ?? 0)
}

/**
 * Search child-owned history in bounded reads on hosts with ranged snapshots.
 * Stop at the first match in the requested direction without copying the full log.
 */
export function findOwnSessionEvent(
  session: Session,
  matches: (event: SessionEvent) => boolean,
  options: { order?: 'oldest' | 'newest'; fromSeq?: number } = {},
): SessionEvent | undefined {
  const { order = 'oldest', fromSeq = 0 } = options
  const start = Math.max(session.inheritedEventCount, fromSeq)
  const end = session.seq
  const search = (events: readonly SessionEvent[]) => {
    if (order === 'oldest') return events.find(matches)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (matches(event)) return event
    }
  }
  if (typeof session.snapshotEvents !== 'function' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return search(legacyOwnSessionEvents(session))
  }
  const batchSize = 256
  let cursor: number = order === 'oldest' ? start : end
  while (order === 'oldest' ? cursor < end : cursor > start) {
    const from = order === 'oldest' ? cursor : Math.max(start, cursor - batchSize)
    const to = order === 'oldest' ? Math.min(end, cursor + batchSize) : cursor
    const event = search(session.snapshotEvents(from as SessionLogOffset, to as SessionLogOffset))
    if (event !== undefined) return event
    cursor = order === 'oldest' ? to : from
  }
}

/** Legacy hosts log each chunk separately; current hosts embed the committed stream. */
export function outputLimitTurn(event: SessionEvent): number | undefined {
  const record = event as SessionEvent | {
    type: 'assistant/chunk'
    data: { turn: number; chunk: StreamChunk }
  }
  if (record.type === 'assistant/chunk') {
    const { chunk, turn } = record.data
    return chunk.type === 'finish' && chunk.reason.kind === 'max-tokens' ? turn : undefined
  }
  if (record.type === 'assistant/message' && record.data.stream?.some(item =>
    item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
    return record.data.turn
  }
}

/** rc.2 summaries use tree names; the new structured reason owns the outcome. */
export function successfulSubagentSettlement(source: MessageSource | undefined): source is Extract<MessageSource, { kind: 'subagent-settled' }> {
  if (source?.kind !== 'subagent-settled') return false
  const current = source as typeof source & { stopReason?: string }
  return current.stopReason === undefined
    ? source.summary === `Background subagent ${source.senderSessionId} finished and will do no further work unless you send it more.`
    : current.stopReason === 'completed'
}

/** Install before the first request, including cold resume, with HMR cleanup. */
export function installContinuableMemberSetup(ctx: Context, setup: Setup): void {
  const runtime = boundary(ctx.subagents)
  if (typeof runtime.registerContinuableSetup === 'function') {
    // Upstream owns this registration with this.ctx.effect. Cordis resolves
    // that ctx to the accessing plugin, so its disposal revokes installations
    // even while the subagents service and child Agents remain live.
    runtime.registerContinuableSetup.call(ctx.subagents, (childCtx) => {
      if (childCtx.agent === undefined) return unsupported('legacy setup lacks child Agent')
      return setup(childCtx, childCtx.agent)
    })
    return
  }
  if (treeBoundary(ctx.subagents) === undefined && ((typeof runtime[hostPromptQueue] !== 'function' && typeof runtime[hostPromptDeliver] !== 'function') || typeof runtime.sendMessage !== 'function')) {
    return unsupported('missing continuable setup and modern host queue')
  }
  const installed = new WeakSet<Agent>()
  const active = new Set<() => void>()
  ctx.effect(() => {
    const attach = (agent: Agent, vetoable: boolean): void => {
      if (installed.has(agent)) return
      // Deliberately synchronous: awaiting here loses the first-request race.
      let teardown: () => void
      try {
        teardown = setup(agent.ctx, agent)
      } catch (error: unknown) {
        if (vetoable) throw error
        // session-start is a notification: Harness logs a thrown listener and
        // still admits the first prompt. Reject request assembly explicitly so
        // a malformed saved route cannot silently execute on a default model.
        const failure = new Error(`agent-teams: member initialization failed: ${String(error)}`, { cause: error })
        ctx.logger.warn(failure.message)
        teardown = agent.ctx.on('agent/request', () => { throw failure })
      }
      installed.add(agent)
      let disposed = false
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        active.delete(dispose)
        installed.delete(agent)
        teardown()
      }
      active.add(dispose)
      // Listeners contributed to agent.ctx already follow its lifetime. Also
      // release our bookkeeping and remove them if this plugin is reloaded.
      try {
        agent.ctx.effect(() => dispose, 'agent-teams: child compatibility setup')
      } catch (error) {
        dispose()
        throw error
      }
    }
    const stop = onAgentReady(ctx, attach)
    const cleanup = (): void => {
      stop()
      for (const dispose of [...active]) dispose()
    }
    try {
      // Reloads keep Agents alive but dispose the previous plugin's setup.
      // Subscribe first, then hydrate the live registry; attach is idempotent.
      for (const agent of ctx.agents.list()) attach(agent, false)
    } catch (error) {
      cleanup()
      throw error
    }
    return cleanup
  }, 'agent-teams: member lifecycle compatibility')
}

/** Queue a distinct host-authored turn; never substitute model-message steer. */
export async function queueMemberPrompt(
  runtime: Context['subagents'], parent: Agent, childId: SessionId,
  content: ContentBlock[], signal: AbortSignal,
): Promise<MessageId> {
  const host = boundary(runtime)
  const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(parent))
  const tree = treeBoundary(runtime)
  if (tree !== undefined) return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, 'queue')
  if (typeof host.followup === 'function') {
    return host.followup.call(runtime, parent, childId, content, { source, signal })
  }
  const deliver = host[hostPromptDeliver]
  if (typeof deliver === 'function') return deliver.call(runtime, parent, childId, content, source, signal, 'queue')
  const queue = host[hostPromptQueue]
  if (typeof queue !== 'function') return unsupported('missing host FIFO delivery')
  return queue.call(runtime, parent, childId, content, source, signal)
}

/** Coordination joins the nearest step, including waking an idle/cold child. */
export async function steerMemberPrompt(
  runtime: Context['subagents'], parent: Agent, childId: SessionId,
  content: ContentBlock[], signal: AbortSignal, live?: Agent,
): Promise<MessageId> {
  const host = boundary(runtime)
  const source = agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(live ?? parent))
  const tree = treeBoundary(runtime)
  if (tree !== undefined) return deliverTreePrompt(runtime, tree, parent, childId, content, source, signal, 'steer')
  const deliver = host[hostPromptDeliver]
  if (typeof deliver === 'function') return deliver.call(runtime, parent, childId, content, source, signal, 'steer')
  if (typeof host.sendMessage === 'function') return host.sendMessage.call(runtime, parent, childId, content, { signal })
  if (typeof host.followup === 'function') {
    if (live === undefined) return queueMemberPrompt(runtime, parent, childId, content, signal)
    if (live.id !== childId || live.session.header.parentSession !== parent.id) throw new Error('invalid member steering authority')
    signal.throwIfAborted()
    const message = createUserMessage({ content, source })
    live.steer(message)
    return message.id
  }
  return unsupported('missing step-boundary message delivery')
}

/** Guard all resumable delivery paths, preserving the native service receiver. */
export function guardSubagentDelivery(
  ctx: Context, isRetired: (sender: Agent, targetId: SessionId) => Promise<boolean>,
): void {
  const runtime = ctx.subagents
  const tree = treeBoundary(runtime)
  if (tree !== undefined) {
    const manager = tree.manager
    ctx.effect(() => {
      const original = manager.deliverToMember
      const descriptor = Object.getOwnPropertyDescriptor(manager, 'deliverToMember')
      let active = true
      const guarded: TreeDeliver = async (root, childId, content, options) => {
        if (!active) return original.call(manager, root, childId, content, options)
        const branch = [childId, ...manager.resident.get(childId)?.ancestors ?? []]
        return trackTreeWork(manager, root, branch, options.signal, async signal => {
          signal.throwIfAborted()
          if (await isRetired(root, childId)) {
            throw new dshSubagent.SubagentError(`AgentTeams member "${childId}" was retired and cannot be resumed`, 'NOT_RESUMABLE')
          }
          signal.throwIfAborted()
          return original.call(manager, root, childId, content, { ...options, signal })
        })
      }
      manager.deliverToMember = guarded
      return () => {
        active = false
        if (Object.getOwnPropertyDescriptor(manager, 'deliverToMember')?.value !== guarded) return
        if (descriptor === undefined) Reflect.deleteProperty(manager, 'deliverToMember')
        else Object.defineProperty(manager, 'deliverToMember', descriptor)
      }
    }, 'agent-teams: tree retired member guard')
    return
  }
  const host = boundary(runtime)
  const legacy = host.followup
  const queue = host[hostPromptQueue]
  const deliver = host[hostPromptDeliver]
  const send = host.sendMessage
  if (typeof legacy !== 'function' && ((typeof queue !== 'function' && typeof deliver !== 'function') || typeof send !== 'function')) {
    return unsupported('cannot install complete retired-member guard')
  }
  ctx.effect(() => {
    const descriptors = new Map<PropertyKey, PropertyDescriptor | undefined>([
      ['followup', Object.getOwnPropertyDescriptor(host, 'followup')],
      [hostPromptQueue, Object.getOwnPropertyDescriptor(host, hostPromptQueue)],
      [hostPromptDeliver, Object.getOwnPropertyDescriptor(host, hostPromptDeliver)],
      ['sendMessage', Object.getOwnPropertyDescriptor(host, 'sendMessage')],
    ])
    let active = true
    const check = async (sender: Agent, targetId: SessionId): Promise<void> => {
      if (active && await isRetired(sender, targetId)) {
        throw new dshSubagent.SubagentError(`AgentTeams member "${targetId}" was retired and cannot be resumed`, 'NOT_RESUMABLE')
      }
    }
    const guardedLegacy: Followup = async (parent, childId, content, options) => {
      await check(parent, childId)
      return legacy!.call(runtime, parent, childId, content, options)
    }
    const guardedQueue: Queue = async (parent, childId, content, source, signal) => {
      await check(parent, childId)
      return queue!.call(runtime, parent, childId, content, source, signal)
    }
    const guardedSend: Send = async (sender, targetId, content, options) => {
      await check(sender, targetId)
      return send!.call(runtime, sender, targetId, content, options)
    }
    const guardedDeliver: Deliver = async (parent, childId, content, source, signal, delivery) => {
      await check(parent, childId)
      return deliver!.call(runtime, parent, childId, content, source, signal, delivery)
    }
    if (typeof legacy === 'function') host.followup = guardedLegacy
    if (typeof queue === 'function') host[hostPromptQueue] = guardedQueue
    if (typeof deliver === 'function') host[hostPromptDeliver] = guardedDeliver
    if (typeof send === 'function') host.sendMessage = guardedSend
    // Cordis wraps method reads in fresh Proxies. Compare the actual own
    // descriptor to restore only our contribution, including prototype methods.
    const restore = (key: PropertyKey, installed: unknown): void => {
      if (Object.getOwnPropertyDescriptor(host, key)?.value !== installed) return
      const original = descriptors.get(key)
      if (original === undefined) Reflect.deleteProperty(host, key)
      else Object.defineProperty(host, key, original)
    }
    return () => {
      active = false
      if (typeof legacy === 'function') restore('followup', guardedLegacy)
      if (typeof queue === 'function') restore(hostPromptQueue, guardedQueue)
      if (typeof deliver === 'function') restore(hostPromptDeliver, guardedDeliver)
      if (typeof send === 'function') restore('sendMessage', guardedSend)
    }
  }, 'agent-teams: retired member guard')
}

/** Structural shape of the host tool registry view (dsh-tools `view()`). */
interface ToolsRegistryView {
  restrictableNames?: ReadonlySet<string>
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
export function workspaceDirectory(registry: object, workspace: object): string {
  const legacy = workspace as { path?: unknown }
  if (typeof legacy.path === 'string' && legacy.path !== '') return legacy.path
  const current = workspace as { defaultEnvironmentId?: unknown }
  const unavailable = (detail: string, cause?: unknown): Error => new Error(
    `agent-teams: cannot resolve workspace directory: ${detail}`,
    cause === undefined ? undefined : { cause },
  )
  if (typeof current.defaultEnvironmentId !== 'string' || current.defaultEnvironmentId === '') {
    throw unavailable('the workspace has neither a path nor a default environment id')
  }
  const environments = (registry as { environments?: { mainDirectory?: (id: unknown) => unknown } }).environments
  if (typeof environments?.mainDirectory !== 'function') {
    throw unavailable('the host workspace registry cannot resolve environment directories')
  }
  let directory: unknown
  try {
    directory = environments.mainDirectory(current.defaultEnvironmentId)
  } catch (error: unknown) {
    throw unavailable(error instanceof Error ? error.message : String(error), error)
  }
  if (typeof directory !== 'string' || directory === '') {
    throw unavailable('the default environment has no directory')
  }
  return directory
}

/**
 * Names the host's `tools.restrict()` would admit for this agent's layer
 * chain, or undefined when the host does not expose its registry view.
 * restrict() rejects unknown names with a hard error, so the spawn path must
 * check entries against this view before forwarding them. Source:
 * dsh-tools view()/restrict() in 0.1.5-rc.1; older Harness generations lack
 * the surface and keep the verbatim list.
 */
export function restrictableToolNames(agent: Agent): ReadonlySet<string> | undefined {
  const tools = (agent?.ctx as unknown as { tools?: { view?: (scope?: unknown) => ToolsRegistryView } })?.tools
  if (typeof tools?.view !== 'function') return undefined
  try {
    const names = tools.view.call(tools, agent.ctx)?.restrictableNames
    return names instanceof Set ? names : undefined
  } catch {
    return undefined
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
export function memberToolFilter(maxDepth: number | undefined, knownTools: ReadonlySet<string> | undefined): MemberToolFilter {
  return resolveMemberToolFilter(undefined, { maxDepth, knownTools })
}

/**
 * Names a `tools.restrict()` rejection reported as unknown, or an empty list
 * for every other failure. The host names the offenders verbatim
 * (`tools.restrict() names unknown global tool "x"; known global tools: …`);
 * only that report may relax a filter (#164, #166).
 */
function unknownToolNames(error: unknown): string[] {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes('unknown global tool') && !message.includes('unknown inherited tool')) return []
  return [...message.matchAll(/"([^"]+)"/g)].map(match => match[1] as string)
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
export async function startMemberWithLenientFilter<T>(
  start: (filter: MemberToolFilter) => Promise<T>,
  filter: MemberToolFilter,
  relaxableDeny: readonly string[] = BUILTIN_DENY_TOOLS,
): Promise<T> {
  const current: MemberToolFilter = {
    ...filter.allow === undefined ? {} : { allow: [...filter.allow] },
    deny: [...filter.deny],
  }
  for (;;) {
    try {
      return await start(current)
    } catch (error: unknown) {
      const unknown = unknownToolNames(error)
      if (unknown.length === 0) throw error
      const droppable = unknown.filter(name => relaxableDeny.includes(name) && current.deny.includes(name))
      if (droppable.length === 0) throw error
      current.deny = current.deny.filter(name => !droppable.includes(name))
    }
  }
}

/** Targeted recursive cancellation renamed with the unified activation manager. */
export async function drainMemberChildren(runtime: Context['subagents'], parent: Agent, ids: readonly SessionId[]): Promise<void> {
  const tree = treeBoundary(runtime)
  if (tree !== undefined) {
    const root = tree.rootOf.call(runtime, parent)
    const selected = new Set(ids)
    // The native tree-wide drain also stops unrelated siblings and permanently
    // closes the captain. Join only work in the selected creation branches.
    const pending = [...treeWork.get(tree.manager) ?? []].filter(work => work.root === root && work.branch.some(id => selected.has(id)))
    for (const work of pending) work.controller.abort()
    await Promise.all(pending.map(work => work.settled))
    const targets = [...tree.manager.resident.values()].filter(item => item.root === root
      && item.maintenance !== true
      && item.ancestors.includes(parent.id) && (selected.has(item.childId) || item.ancestors.some(id => selected.has(id))))
    const results = await Promise.allSettled(targets.map(item => tree.manager.dispose.call(tree.manager, item)))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (failures.length) throw new AggregateError(failures, 'AgentTeams member teardown failed')
    return
  }
  const host = runtime as unknown as {
    drainChildren?: (parent: Agent, ids: readonly SessionId[]) => Promise<void>
    drainContinuableChildren?: (parent: Agent, ids: readonly SessionId[]) => Promise<void>
  }
  const drain = host.drainChildren ?? host.drainContinuableChildren
  if (typeof drain !== 'function') return unsupported('missing targeted child drain')
  await drain.call(runtime, parent, ids)
}

/**
 * Whether `childId` is currently held by a temporary Harness 0.2.3-alpha.2+
 * cold maintenance restore (for example `ctx.subagents.selectModel()`).
 * Maintenance restores must never be clobbered with an older `team.json` route
 * or treated as a live working member.
 */
export function isMaintenanceActivation(runtime: Context['subagents'], childId: SessionId): boolean {
  try {
    const tree = treeBoundary(runtime)
    return tree?.manager.resident.get(childId)?.maintenance === true
  } catch {
    return false
  }
}

/**
 * Safe provider listing for error diagnostics: `ctx.subagents.list()` was
 * removed in Harness 0.2.2+, so feature-detect before calling.
 */
export function availableSubagentProviders(runtime: Context['subagents']): string[] {
  const host = runtime as unknown as { list?: () => readonly string[] }
  if (typeof host.list !== 'function') return []
  try {
    return [...host.list()]
  } catch {
    return []
  }
}

/**
 * Switch a continuable subagent's model via Harness 0.2.3-alpha.2+'s official
 * `ctx.subagents.selectModel()` (handles both resident and cold children,
 * flushes, and verifies durable readback without modifying `agentDefaultModel`).
 */
export async function selectSubagentModel(
  runtime: Context['subagents'],
  childId: SessionId,
  selection: Readonly<{ provider: string; model: string; reasoningEffort?: unknown }>,
  authority: { readonly kind: 'user' } | { readonly kind: 'ancestor'; readonly agent: Agent },
  signal?: AbortSignal,
): Promise<{ readonly supported: true; readonly selected: Readonly<{ provider: string; model: string; reasoningEffort?: unknown }> } | { readonly supported: false }> {
  const host = runtime as unknown as {
    selectModel?: (
      id: SessionId,
      next: Readonly<{ provider: string; model: string; reasoningEffort?: unknown }>,
      auth: { readonly kind: 'user' } | { readonly kind: 'ancestor'; readonly agent: Agent },
      sig?: AbortSignal,
    ) => Promise<Readonly<{ provider: string; model: string; reasoningEffort?: unknown }>>
  }
  if (typeof host.selectModel !== 'function') return { supported: false }
  const selected = await host.selectModel.call(runtime, childId, selection, authority, signal ?? new AbortController().signal)
  return { supported: true, selected }
}

function getOptionalService(ctx: Context, name: string): unknown {
  const candidate = ctx as unknown as { get?: (key: string) => unknown }
  return typeof candidate.get === 'function' ? candidate.get(name) : undefined
}

/**
 * Explicitly flush durable session events when the host exposes `ctx.sessions.flush`.
 * Harness does not flush automatically on `turn/end`, so critical mutations
 * (model switches, pause checkpoints, compaction) must flush explicitly.
 */
export async function flushAgentSession(ctx: Context, session: Session): Promise<void> {
  const sessions = getOptionalService(ctx, 'sessions') as { flush?: (target: Session) => Promise<unknown> } | undefined
  if (typeof sessions?.flush !== 'function') return
  await sessions.flush(session)
}

/**
 * Whether upstream DSH's built-in `agent-team` mode (`ctx.agentTeams`) is
 * currently enabled on this root session alongside `@nanmicoder/dsh-agent-teams`.
 */
export function isOfficialAgentTeamEnabled(ctx: Context, agent: Agent | undefined): boolean {
  if (agent === undefined) return false
  const agentCtx = (agent as unknown as { ctx?: { get?: (key: string) => unknown } }).ctx
  const official = (agentCtx?.get?.('agentTeams') ?? getOptionalService(ctx, 'agentTeams')) as {
    isEnabled?: (caller: Agent) => boolean
  } | undefined
  if (typeof official?.isEnabled !== 'function') return false
  try {
    return official.isEnabled(agent) === true
  } catch {
    return false
  }
}
