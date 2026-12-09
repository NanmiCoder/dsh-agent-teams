/**
 * Pure client helpers shared across WorkspaceActivity, TeamConsole,
 * RuntimeControls, MemberInspector, CommunicationFeed, StagingPlanEditor,
 * and DSH 0.2.3 Session Island / Sidebar indicators.
 * @module dsh-agent-teams/client/team-running
 */

import {
  ACTIVITY_MODELS_URL,
  type ActivityFeedMessage,
  type ActivityMember,
  type ActivityRuntimeControlStatus,
  type ActivitySessionTelemetry,
  type ActivityTask,
  type ActivityTeam,
} from './activity-monitor.ts'

/** Providers whose `off` reasoning effort is hidden in DSH 0.2.3-alpha.4 (`92b81f61d8`). */
export const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set([
  'deepseek-account',
  'deepseek-official',
])

export interface ReasoningEffortChoice {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface ClientModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly ReasoningEffortChoice[]
    readonly defaultEffort?: string
  }
}

export interface ClientModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ClientModelCatalogModel[]
}

export interface ClientModelCatalog {
  readonly groups: readonly ClientModelCatalogGroup[]
  readonly failures: readonly { readonly provider: string; readonly message: string }[]
  readonly default?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
}

/**
 * Filter reasoning effort choices mirroring DSH `ui-model-selection` (`92b81f61d8`):
 * hide `'off'` on DeepSeek official/account providers unless it is the model's
 * own default effort.
 */
export function filterReasoningEfforts(
  providerId: string,
  reasoning: { readonly efforts: readonly ReasoningEffortChoice[]; readonly defaultEffort?: string } | undefined,
): readonly ReasoningEffortChoice[] {
  if (reasoning === undefined) return []
  if (!OFF_HIDDEN_PROVIDERS.has(providerId)) return reasoning.efforts
  return reasoning.efforts.filter((effort) => effort.id !== 'off' || effort.id === reasoning.defaultEffort)
}

/** Effective runtime control status of a live (non-historic) team. */
export function effectiveControlStatus(
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>,
): ActivityRuntimeControlStatus {
  if (team.runtimeControl !== undefined) return team.runtimeControl.status
  if (team.halted === true) return 'paused'
  return 'running'
}

/** Whether a live team is paused or transitioning through pause. */
export function isTeamPaused(
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>,
): boolean {
  if (team.phase === 'staged' || team.halted === true) return false
  const status = team.runtimeControl?.status
  return status === 'paused' || status === 'pausing'
}

/**
 * Single source of truth for whether a team is actively running.
 * Drives Session Island, sidebar badges, polling priority, and DAG flow animations.
 */
export function isTeamRunning(
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>,
  historic = false,
): boolean {
  if (historic || team.phase === 'staged' || team.halted === true) return false
  const status = team.runtimeControl?.status
  if (status === 'paused' || status === 'pausing') return false
  if (status === 'resuming') return true
  if (team.members.some((member) => member.activity === 'working' || member.status === 'working')) return true
  return team.tasks.some((task) => task.status === 'pending' || task.status === 'claimed' || task.status === 'in_progress')
}

export type StalledTaskOwnerState = 'paused' | 'halted' | 'retrying' | 'error' | null

/**
 * Honest stalled-owner indicator for a task card. Prevents animating a fake
 * spinner/progress bar when the owning member is paused, halted, retrying, or errored.
 */
export function stalledTaskState(
  task: Pick<ActivityTask, 'status' | 'assignee'>,
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members'>,
): StalledTaskOwnerState {
  if (task.status !== 'claimed' && task.status !== 'in_progress') return null
  if (team.halted === true) return 'halted'
  if (isTeamPaused(team)) return 'paused'
  const owner = team.members.find((member) => member.name === task.assignee)
  if (owner === undefined) return null
  if (owner.telemetry?.retry?.active === true) return 'retrying'
  if ((owner.lastError !== undefined && owner.lastError !== '') || (owner.spawnError !== undefined && owner.spawnError !== '')) {
    if (owner.activity !== 'working') return 'error'
  }
  return null
}

/** Count of members ready to be woken on Resume (prefer server-computed count). */
export function resumeEligibleCount(team: Pick<ActivityTeam, 'runtimeControl' | 'members' | 'tasks'>): number {
  if (typeof team.runtimeControl?.resumeEligibleCount === 'number' && Number.isFinite(team.runtimeControl.resumeEligibleCount)) {
    return team.runtimeControl.resumeEligibleCount
  }
  const doneIds = new Set(team.tasks.filter((task) => task.status === 'completed').map((task) => task.id))
  const eligible = new Set<string>()
  for (const task of team.tasks) {
    if (task.status === 'claimed' || task.status === 'in_progress') {
      if (task.assignee !== '' && task.assignee !== 'captain') eligible.add(task.assignee)
    } else if (task.status === 'pending' && task.dependencies.every((dep) => doneIds.has(dep))) {
      if (task.assignee !== '' && task.assignee !== 'captain') {
        eligible.add(task.assignee)
      } else if (task.assignee === '') {
        for (const member of team.members) {
          if (member.status !== 'removed') eligible.add(member.name)
        }
      }
    }
  }
  return eligible.size
}

/**
 * Load the deployment's session-independent model catalog, preferring:
 * 1. DSH 0.2.3-alpha.4+ `remote.models.catalog()`
 * 2. DSH 0.2.2-rc.5 `remote.session.modelCatalog()`
 * 3. Plugin Host route `GET /plugins/dsh-agent-teams/models`
 */
export async function fetchClientModelCatalog(
  remote?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<ClientModelCatalog> {
  const rpc = remote as {
    models?: { catalog?: () => Promise<unknown> }
    session?: { modelCatalog?: () => Promise<unknown> }
  } | undefined
  const unwrap = (value: unknown): ClientModelCatalog | undefined => {
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    const inner = record['ok'] === true && typeof record['value'] === 'object' && record['value'] !== null
      ? record['value'] as Record<string, unknown>
      : record
    if (!Array.isArray(inner['groups'])) return undefined
    return {
      groups: inner['groups'] as readonly ClientModelCatalogGroup[],
      failures: Array.isArray(inner['failures'])
        ? inner['failures'] as readonly { provider: string; message: string }[]
        : [],
      ...typeof inner['default'] === 'object' && inner['default'] !== null
        ? { default: inner['default'] as ClientModelCatalog['default'] }
        : {},
    }
  }
  try {
    const modelsService = rpc?.models
    if (typeof modelsService?.catalog === 'function') {
      const parsed = unwrap(await modelsService.catalog())
      if (parsed !== undefined && parsed.groups.length > 0) return parsed
    }
  } catch { /* fall through — Cordis proxy throws when optional remote service is not injected */ }
  try {
    const sessionService = rpc?.session
    if (typeof sessionService?.modelCatalog === 'function') {
      const parsed = unwrap(await sessionService.modelCatalog())
      if (parsed !== undefined && parsed.groups.length > 0) return parsed
    }
  } catch { /* fall through — Cordis proxy throws when remote.session is not injected */ }
  const response = await fetchImpl(ACTIVITY_MODELS_URL, { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = await response.json()
  return unwrap(body) ?? { groups: [], failures: [] }
}

/** Format token counts compactly (e.g., `12.4k`, `1.2M`). */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(Math.round(count))
}

/** Total tokens recorded on a session telemetry object. */
export function totalTokensOf(telemetry: ActivitySessionTelemetry | undefined): number {
  const u = telemetry?.tokenUsage
  if (u === undefined) return 0
  return (u.uncachedInputTokens ?? 0)
    + (u.outputTokens ?? 0)
    + (u.cacheReadTokens ?? 0)
    + (u.cacheWriteTokens ?? 0)
}

/** Context window fill percentage (`0..100`), or `undefined` if unknown. */
export function contextPressurePercent(telemetry: ActivitySessionTelemetry | undefined): number | undefined {
  const p = telemetry?.contextPressure
  if (p === undefined || p.contextWindow === undefined || p.contextWindow <= 0) return undefined
  const used = p.projectedTokens ?? p.pressureTokens
  if (used === undefined) return undefined
  return Math.min(100, Math.max(0, Math.round((used / p.contextWindow) * 100)))
}

/** Compact duration format (`420ms`, `3.2s`, `2m 15s`). */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const totalSec = Math.round(ms / 1_000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`
}

export type FeedMessageCategory = 'assignments' | 'direct' | 'reports' | 'system'

/** Classify one team communication-feed message semantically. */
export function classifyFeedMessage(message: ActivityFeedMessage): FeedMessageCategory {
  const from = message.from.toLowerCase()
  const to = message.to.toLowerCase()
  const text = message.content.trim()
  if (message.id.startsWith('parked-attempt:')
    || /^\[AgentTeams/i.test(text)
    || /is idle with open task/i.test(text)
    || /scheduling is parked/i.test(text)) {
    return 'system'
  }
  if (to === 'captain') return 'reports'
  if (from === 'captain' || from === 'user') return 'assignments'
  return 'direct'
}

export interface CollapsedFeedEntry {
  readonly message: ActivityFeedMessage
  readonly category: FeedMessageCategory
  readonly repeats: number
}

/** Collapse consecutive identical-sender `system` messages into one row with `×N`. */
export function collapseFeedMessages(
  messages: readonly ActivityFeedMessage[],
  filter: 'all' | FeedMessageCategory = 'all',
): readonly CollapsedFeedEntry[] {
  const result: CollapsedFeedEntry[] = []
  for (const message of messages) {
    const category = classifyFeedMessage(message)
    if (filter !== 'all' && category !== filter) continue
    const prev = result[result.length - 1]
    if (category === 'system' && prev !== undefined && prev.category === 'system'
      && prev.message.from === message.from && prev.message.to === message.to) {
      result[result.length - 1] = { message, category, repeats: prev.repeats + 1 }
    } else {
      result.push({ message, category, repeats: 1 })
    }
  }
  return result
}

/** Minimal staged-member fields tracked for 3-way conflict reapplication. */
export interface StagedMemberDraftFields {
  readonly role: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
  readonly executionPrompt: string
}

/**
 * 3-way merge of a user's staged member edits onto a newer server snapshot.
 * Only fields the user actually modified relative to `baseline` override `latest`;
 * untouched fields automatically pick up the lead's newer proposal!
 */
export function reapplyStagedMemberDraft(
  baseline: StagedMemberDraftFields,
  draft: StagedMemberDraftFields,
  latest: StagedMemberDraftFields,
): StagedMemberDraftFields {
  return {
    role: draft.role !== baseline.role ? draft.role : latest.role,
    provider: draft.provider !== baseline.provider ? draft.provider : latest.provider,
    model: draft.model !== baseline.model ? draft.model : latest.model,
    reasoningEffort: draft.reasoningEffort !== baseline.reasoningEffort ? draft.reasoningEffort : latest.reasoningEffort,
    executionPrompt: draft.executionPrompt !== baseline.executionPrompt ? draft.executionPrompt : latest.executionPrompt,
  }
}

/** Member route display helper including active vs initial indicator. */
export function hasSwitchedMemberRoute(member: ActivityMember): boolean {
  return member.routeSource === 'manual'
    || member.fallbackActive === true
    || (member.initialModel !== undefined && member.initialModel !== '' && member.initialModel !== member.model)
}
