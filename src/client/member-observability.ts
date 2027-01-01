/**
 * Host-reported member observability helpers.
 *
 * Every value shown by the console is read from the host snapshot: live
 * activity/control state, effective provider/model route, telemetry timing
 * (LLM + tool milliseconds) and recorded error fields. There is deliberately
 * no wall-clock uptime calculation because the snapshot carries no member
 * start timestamp.
 * @module dsh-agent-teams/client/member-observability
 */

import type { ActivityMember, ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey } from './locales.ts'
import { effectiveControlStatus } from './team-running.ts'

export type MemberLiveKind =
  | 'working' | 'retrying' | 'resuming' | 'idle' | 'unknown'
  | 'paused' | 'halted' | 'staged' | 'removed' | 'historic' | 'discarded'

export type MemberLiveTone = 'active' | 'warn' | 'neutral' | 'error'

export interface MemberLiveStatus {
  readonly kind: MemberLiveKind
  readonly tone: MemberLiveTone
  readonly labelKey: AgentTeamsLocaleKey
}

export interface MemberRuntimeTiming {
  readonly totalMs: number
  readonly llmMs: number
  readonly toolMs: number
  readonly turns: number
}

export type MemberErrorSource = 'last-error' | 'spawn-error' | 'control-error'

export interface MemberErrorInfo {
  readonly source: MemberErrorSource
  readonly message: string
}

/**
 * Resolve the live state a member row should show, using only host facts.
 * Team-level overlays (paused/stopped/resuming) take precedence because the
 * host keeps member.activity independent of runtimeControl.
 */
export function memberLiveStatus(
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>,
  member: Pick<ActivityMember, 'status' | 'activity' | 'telemetry'>,
  historic = false,
): MemberLiveStatus {
  if (historic) {
    return team.phase === 'staged'
      ? { kind: 'discarded', tone: 'neutral', labelKey: 'member.live.discarded' }
      : { kind: 'historic', tone: 'neutral', labelKey: 'member.live.historic' }
  }
  if (team.phase === 'staged') return { kind: 'staged', tone: 'neutral', labelKey: 'member.live.staged' }
  if (member.status === 'removed') return { kind: 'removed', tone: 'neutral', labelKey: 'member.live.removed' }
  if (team.halted === true) return { kind: 'halted', tone: 'error', labelKey: 'member.live.halted' }
  const status = effectiveControlStatus(team)
  if (status === 'paused' || status === 'pausing') {
    return { kind: 'paused', tone: 'warn', labelKey: 'member.live.paused' }
  }
  if (member.telemetry?.retry?.active === true) {
    return { kind: 'retrying', tone: 'warn', labelKey: 'member.live.retrying' }
  }
  if (status === 'resuming') return { kind: 'resuming', tone: 'active', labelKey: 'member.live.resuming' }
  if (member.activity === 'working') return { kind: 'working', tone: 'active', labelKey: 'member.live.working' }
  if (member.activity === 'idle') return { kind: 'idle', tone: 'neutral', labelKey: 'member.live.idle' }
  return { kind: 'unknown', tone: 'neutral', labelKey: 'member.live.unknown' }
}

/**
 * Host telemetry execution timing: LLM plus tool milliseconds, not uptime.
 * Returns undefined when the host has not reported usable stats.
 */
export function memberRuntimeTiming(
  member: Pick<ActivityMember, 'telemetry'>,
): MemberRuntimeTiming | undefined {
  const stats = member.telemetry?.stats
  if (stats === undefined) return undefined
  if (!Number.isFinite(stats.llmMs) || !Number.isFinite(stats.toolMs)) return undefined
  const llmMs = Math.max(0, stats.llmMs)
  const toolMs = Math.max(0, stats.toolMs)
  const turns = Number.isFinite(stats.turns) ? Math.max(0, stats.turns) : 0
  return { llmMs, toolMs, totalMs: llmMs + toolMs, turns }
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[redacted-key]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [redacted]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/gu, '[redacted-key]'],
  [/\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{10,}\b/gu, '[redacted-key]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[redacted-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[redacted-token]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/gu, '[redacted-key]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[redacted-key]'],
  [/(\bhttps?:\/\/)[^\s/:@]+:[^\s/@]+@/giu, '$1[redacted]@'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|authorization|token)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1$2[redacted]'],
]

/**
 * Remove common credential shapes from error text before it reaches the DOM.
 * The console only needs a short readable diagnostic, so whitespace is
 * collapsed and the result is bounded.
 */
export function redactSensitiveText(input: string, maxLength = 280): string {
  if (typeof input !== 'string' || input === '') return ''
  let text = input
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement)
  // Overlapping credential rules can redact the same run twice (for example 'authorization: Bearer …'
  // first matches Bearer then the authorization value). Collapse only adjacent duplicate markers.
  text = text.replace(/(\[redacted(?:-[a-z]+)?\])(?:\s+\1)+/gu, '$1')
  const normalized = text.replace(/\s+/gu, ' ').trim()
  const limit = Math.max(1, Math.floor(maxLength))
  if (normalized.length <= limit) return normalized
  return `${normalized.slice(0, limit - 1)}…`
}

/** First non-empty, redacted error reported for this member by the host. */
export function memberLatestError(
  team: Pick<ActivityTeam, 'runtimeControl'>,
  member: Pick<ActivityMember, 'name' | 'lastError' | 'spawnError'>,
): MemberErrorInfo | undefined {
  const candidates: ReadonlyArray<readonly [MemberErrorSource, string | undefined]> = [
    ['last-error', member.lastError],
    ['spawn-error', member.spawnError],
    ['control-error', team.runtimeControl?.memberErrors?.[member.name]],
  ]
  for (const [source, raw] of candidates) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const message = redactSensitiveText(raw, 280)
    if (message !== '') return { source, message }
  }
  return undefined
}
