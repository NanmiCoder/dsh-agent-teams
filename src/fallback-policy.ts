/**
 * Owner-scoped read/update seam for a member's automatic fallback policy.
 * Updates serialize on the team lock, compare an opaque revision derived from
 * the durable generation and policy, validate candidates against the host
 * before persisting, and replace the resident member's in-memory policy
 * without touching its configured primary or active route.
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  configuredMemberFallbackChain, effectiveMemberRoute, normalizeMemberFallbackChain,
  resolveMemberFallbackChain, type MemberSelectionRuntime,
} from './members.ts'
import { redactAuditText } from './security-audit.ts'
import { readTeam, withTeamLock, writeTeam } from './state.ts'
import type { TeamMember, TeamModelFallback, TeamState } from './types.ts'

export interface FallbackRouteView { readonly provider: string; readonly model: string }
export type EffectiveFallbackRouteSource = 'primary' | 'fallback' | 'manual'
export interface MemberFallbackPolicyView {
  readonly memberId: string
  readonly name: string
  readonly status: TeamMember['status']
  readonly primary: FallbackRouteView
  readonly effective: { readonly provider: string; readonly model: string; readonly routeSource: EffectiveFallbackRouteSource; readonly fallbackActive: boolean }
  readonly fallbackChain: FallbackRouteView[]
  readonly editable: boolean
  readonly reason?: string
  readonly revision: string
}
export interface FallbackPolicySnapshot { readonly teamId: string; readonly members: MemberFallbackPolicyView[] }
export interface MemberFallbackPolicyAvailability { readonly editable: boolean; readonly reason?: string }
export interface UpdateMemberFallbackPolicyInput {
  readonly teamId: string
  readonly memberId: string
  readonly revision: string
  /** Normalized as an array of at most eight {provider, model} routes; [] clears. */
  readonly fallbackChain: readonly unknown[]
}
export interface MemberFallbackPolicyAuditEvent {
  readonly teamId: string
  readonly memberId: string
  readonly memberName: string
  readonly outcome: 'updated'
  readonly previousRevision: string
  readonly newRevision: string
  readonly routeCount: number
  readonly liveUpdated: boolean
}

export class FallbackPolicyError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'FallbackPolicyError'
    this.status = status
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const TEAM_LOCK_PREFIX = 'team:'
const MAX_ID_LENGTH = 256
const DEFAULT_VALIDATION_TIMEOUT_MS = 15_000
const INVALID_HOST_ROUTE_CODES = new Set([
  'UNKNOWN_MODEL', 'NO_ADAPTER', 'INVALID_CONFIG', 'MODEL_NOT_FOUND', 'UNKNOWN_PROVIDER',
  'INVALID_MODEL', 'INVALID_PROVIDER', 'MODEL_UNAVAILABLE', 'UNSUPPORTED_MODEL',
])

function teamLockKey(stateRoot: string, teamId: string): string {
  return TEAM_LOCK_PREFIX + stateRoot + ':' + teamId
}

function policyCounter(member: Pick<TeamMember, 'fallbackPolicyRevision'>): number {
  const value = member.fallbackPolicyRevision
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Opaque compare-and-swap token. The counter makes no-op edits and clears distinct. */
export function memberFallbackPolicyRevision(
  teamId: string, member: Pick<TeamMember, 'id' | 'fallback' | 'fallbackChain' | 'fallbackPolicyRevision'>,
): string {
  const digest = createHash('sha256')
    .update(['agent-teams-member-fallback-policy-v1', teamId, member.id, String(policyCounter(member)), JSON.stringify(configuredMemberFallbackChain(member))].join('\u0000'))
    .digest('base64url')
  return 'fp1_' + digest.slice(0, 16)
}

function defaultAvailability(member: TeamMember): MemberFallbackPolicyAvailability {
  if (member.id.trim() === '') return { editable: false, reason: 'member has no session id yet' }
  if ((member.provider?.trim() ?? '') === '' || (member.model?.trim() ?? '') === '') {
    return { editable: false, reason: 'member has no configured primary provider and model' }
  }
  return { editable: true }
}

/** Present the persisted policy and the derived effective route; never reports active as primary. */
export function memberFallbackPolicyView(
  teamId: string, member: TeamMember, availability?: MemberFallbackPolicyAvailability,
): MemberFallbackPolicyView {
  const editable = availability ?? defaultAvailability(member)
  let chain: FallbackRouteView[]
  try {
    chain = configuredMemberFallbackChain(member).map(candidate => ({ provider: candidate.provider.trim(), model: candidate.model.trim() }))
  } catch {
    chain = []
  }
  const primary = { provider: member.provider?.trim() ?? '', model: member.model?.trim() ?? '' }
  const route = effectiveMemberRoute(member)
  const switched = member.fallbackActive === true || member.routeSource === 'fallback'
    || route.provider !== primary.provider || route.model !== primary.model
  const routeSource: EffectiveFallbackRouteSource = member.routeSource === 'manual' ? 'manual' : switched ? 'fallback' : 'primary'
  const reason = editable.editable ? undefined : (editable.reason ?? 'member is not eligible for fallback policy edits')
  return {
    memberId: member.id,
    name: member.name,
    status: member.status,
    primary,
    effective: { provider: route.provider, model: route.model, routeSource, fallbackActive: member.fallbackActive === true },
    fallbackChain: chain,
    editable: editable.editable,
    ...reason === undefined ? {} : { reason },
    revision: memberFallbackPolicyRevision(teamId, member),
  }
}

/** Mutate only policy fields. Primary, manual/active selection and fallback state are preserved. */
export function applyMemberFallbackPolicy(teamId: string, member: TeamMember, validated: readonly TeamModelFallback[]): string {
  const chain = normalizeMemberFallbackChain(validated)
  member.fallbackPolicyRevision = policyCounter(member) + 1
  if (chain.length === 0) {
    delete member.fallbackChain
    delete member.fallback
  } else {
    member.fallbackChain = chain.map(candidate => ({ provider: candidate.provider, model: candidate.model }))
    delete member.fallback
  }
  return memberFallbackPolicyRevision(teamId, member)
}

/** Only a selected host rejection is a route error; all other failures fail closed as unavailable. */
function invalidRouteReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  if (error.message.includes('duplicates the primary or an earlier fallback')) return redactAuditText(error.message, 240)
  const cause = (error as Error & { cause?: unknown }).cause
  if (cause !== null && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && INVALID_HOST_ROUTE_CODES.has(code)) return redactAuditText(error.message, 240)
  }
  return undefined
}

export interface MemberFallbackPolicyServiceDeps {
  readonly ctx: Context
  /** Filesystem state root for the resolved workspace, not the workspace itself. */
  readonly stateRoot: string
  readonly selections: Pick<MemberSelectionRuntime, 'canUpdateFallbackPolicy' | 'applyLiveFallbackPolicy'>
  readonly audit?: (event: MemberFallbackPolicyAuditEvent) => void
  readonly validationTimeoutMs?: number
}

export class MemberFallbackPolicyService {
  constructor(private readonly deps: MemberFallbackPolicyServiceDeps) {}

  private rememberFailure(error: unknown, context: string): void {
    const name = error instanceof Error ? error.name : typeof error
    try { this.deps.ctx.logger?.warn?.('agent-teams: fallback policy ' + context + ' failed (' + name + ')') } catch { /* logging is best effort */ }
  }

  private availability(stateRoot: string, team: TeamState, member: TeamMember): MemberFallbackPolicyAvailability {
    if (team.phase === 'staged') return { editable: false, reason: 'team is not running yet' }
    const structural = defaultAvailability(member)
    if (!structural.editable) return structural
    let resident: unknown
    try {
      if (typeof this.deps.ctx.agents?.get !== 'function') return { editable: false, reason: 'live runtime state is unavailable' }
      resident = this.deps.ctx.agents.get(member.id as SessionId)
    } catch {
      return { editable: false, reason: 'live runtime state is unavailable' }
    }
    if (resident !== undefined && this.deps.selections.canUpdateFallbackPolicy?.(stateRoot, team.id, member.id) !== true) {
      return { editable: false, reason: 'resident member is not managed by the live fallback runtime' }
    }
    return { editable: true }
  }

  async list(teamId: string): Promise<FallbackPolicySnapshot> {
    if (typeof teamId !== 'string' || teamId.trim() === '' || teamId.length > MAX_ID_LENGTH) {
      throw new FallbackPolicyError(400, 'invalid_request', 'teamId is required')
    }
    const stateRoot = this.deps.stateRoot
    return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
      const team = await readTeam(stateRoot, teamId)
      if (team === undefined) throw new FallbackPolicyError(404, 'team_not_found', 'team not found')
      return {
        teamId,
        members: team.members.filter(member => member.status !== 'removed')
          .map(member => memberFallbackPolicyView(teamId, member, this.availability(stateRoot, team, member))),
      }
    })
  }

  async update(input: UpdateMemberFallbackPolicyInput): Promise<MemberFallbackPolicyView> {
    const { teamId } = input
    if (typeof teamId !== 'string' || teamId.trim() === '' || teamId.length > MAX_ID_LENGTH) {
      throw new FallbackPolicyError(400, 'invalid_request', 'teamId is required')
    }
    const memberId = typeof input.memberId === 'string' ? input.memberId.trim() : ''
    if (memberId === '' || memberId.length > MAX_ID_LENGTH) throw new FallbackPolicyError(400, 'invalid_request', 'memberId is required')
    if (typeof input.revision !== 'string' || input.revision === '' || input.revision.length > MAX_ID_LENGTH) {
      throw new FallbackPolicyError(400, 'invalid_request', 'revision is required')
    }
    let requested: TeamModelFallback[]
    try { requested = normalizeMemberFallbackChain(input.fallbackChain) }
    catch (error: unknown) {
      throw new FallbackPolicyError(400, 'invalid_fallback_chain', 'invalid fallback chain: ' + redactAuditText(error instanceof Error ? error.message : error, 240))
    }
    const stateRoot = this.deps.stateRoot
    return withTeamLock(teamLockKey(stateRoot, teamId), async () => {
      const team = await readTeam(stateRoot, teamId)
      if (team === undefined) throw new FallbackPolicyError(404, 'team_not_found', 'team not found')
      const member = team.members.find(candidate => candidate.id === memberId)
      if (member === undefined) throw new FallbackPolicyError(404, 'member_not_found', 'member not found for this team')
      if (member.status === 'removed') throw new FallbackPolicyError(409, 'member_removed', 'the member was removed and its fallback policy cannot be edited')
      const availability = this.availability(stateRoot, team, member)
      if (!availability.editable) {
        throw new FallbackPolicyError(409, 'member_not_editable', 'fallback policy for this member cannot be edited safely: ' + (availability.reason ?? 'not editable'), { reason: availability.reason ?? 'not editable' })
      }
      const current = memberFallbackPolicyView(teamId, member, availability)
      if (input.revision !== current.revision) {
        throw new FallbackPolicyError(409, 'revision_conflict', 'fallback policy revision does not match the latest member policy', { currentRevision: current.revision })
      }
      const primary = { provider: current.primary.provider, model: current.primary.model }
      let validated: TeamModelFallback[] = []
      if (requested.length > 0) {
        try {
          if (typeof this.deps.ctx.llm?.resolveCallConfig !== 'function') throw new Error('host route validation is unavailable')
          validated = await resolveMemberFallbackChain(this.deps.ctx, requested, primary, AbortSignal.timeout(this.deps.validationTimeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS))
        } catch (error: unknown) {
          const invalid = invalidRouteReason(error)
          if (invalid !== undefined) throw new FallbackPolicyError(400, 'invalid_fallback_route', 'invalid fallback route: ' + invalid)
          this.rememberFailure(error, 'validation')
          throw new FallbackPolicyError(503, 'fallback_validation_unavailable', 'fallback routes could not be validated by the host; the policy was not changed')
        }
      }
      const previousRevision = current.revision
      applyMemberFallbackPolicy(teamId, member, validated)
      await writeTeam(stateRoot, team)
      const liveUpdated = this.deps.selections.applyLiveFallbackPolicy?.(stateRoot, teamId, member.id, validated) === true
      const view = memberFallbackPolicyView(teamId, member, { editable: true })
      try {
        this.deps.audit?.({
          teamId, memberId: member.id, memberName: member.name, outcome: 'updated',
          previousRevision, newRevision: view.revision, routeCount: validated.length, liveUpdated,
        })
      } catch (error: unknown) { this.rememberFailure(error, 'audit') }
      return view
    })
  }
}
