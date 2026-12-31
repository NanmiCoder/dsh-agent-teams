/**
 * Member inspector drawer: active vs initial model, native DSH telemetry
 * (tokens, context pressure, timing, live retries), manual compaction,
 * task reassignment, directional messages, and idempotent selected-agent
 * messaging, stop and retry controls with honest delivery state.
 * @module dsh-agent-teams/client/member-inspector
 */

import { useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  ACTIVITY_COMPACT_URL,
  ACTIVITY_REASSIGN_URL,
  requestActivityRefresh,
  type ActivityMember,
  type ActivityTeam,
} from './activity-monitor.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import {
  contextPressurePercent,
  formatDurationMs,
  formatTokenCount,
  hasSwitchedMemberRoute,
  totalTokensOf,
} from './team-running.ts'
import { memberArtUrl } from './artwork.ts'
import { MemberControls } from './MemberControls.tsx'
import { AgentControls, useAgentControls } from './AgentControls.tsx'
import { MemberOperations, type RuntimeOperationsController } from './RuntimeOperations.tsx'
import { agentDeliveryLocaleKey } from './agent-controls.ts'
import {
  memberLatestError,
  memberLiveStatus,
  memberRuntimeTiming,
  redactSensitiveText,
} from './member-observability.ts'
import { FallbackPolicyEditor } from './FallbackPolicyEditor.tsx'
import type { FetchLike } from './fallback-policy-view.ts'
import theme from './ThemeTokens.module.css'
import css from './MemberInspector.module.css'

async function postMemberAction(url: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    throw new Error(typeof body['error'] === 'string' && body['error'].trim() !== '' ? body['error'] : `HTTP ${response.status}`)
  }
  return body
}

export function MemberInspector({
  team,
  member,
  readOnly,
  historic,
  onClose,
  onNavigate,
  onOpenSidePane,
  onRefresh,
  operations,
  fetchImpl,
  t,
}: {
  readonly team: ActivityTeam
  readonly member: ActivityMember
  readonly readOnly?: boolean
  readonly historic?: boolean
  readonly onClose: () => void
  readonly onNavigate: (parentId: SessionId, childId: SessionId) => void
  readonly onOpenSidePane?: (parentId: SessionId, childId: SessionId) => void
  readonly onRefresh?: () => void
  /** Shared team-scoped operations poller; omitted in read-only embeds. */
  readonly operations?: RuntimeOperationsController
  /** Optional authenticated fetch seam for the live fallback policy editor. */
  readonly fetchImpl?: FetchLike
  readonly t: AgentTeamsTranslate
}) {
  const [compacting, setCompacting] = useState(false)
  const [reassigningTaskId, setReassigningTaskId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')

  const editable = !readOnly && !historic && team.phase === 'running' && team.halted !== true
  // Read-only/historic snapshots never query or mutate live agent controls.
  const agentControlsActive = readOnly !== true && historic !== true
  const agentControls = useAgentControls(team, member.name, agentControlsActive, onRefresh)
  const activeRoute = member.provider && member.model
    ? `${member.provider}/${member.model}`
    : (member.model ?? '')
  const initialRoute = member.initialProvider && member.initialModel
    ? `${member.initialProvider}/${member.initialModel}`
    : (member.initialModel ?? '')
  const switched = hasSwitchedMemberRoute(member)
  const totalTokens = totalTokensOf(member.telemetry)
  const pressurePct = contextPressurePercent(member.telemetry)
  const pressure = member.telemetry?.contextPressure
  const retry = member.telemetry?.retry
  const live = memberLiveStatus(team, member, historic === true)
  const timing = memberRuntimeTiming(member)
  const latestError = memberLatestError(team, member)
  const retryReason = retry?.reason ? redactSensitiveText(retry.reason, 180) : ''
  const ownedTasks = team.tasks.filter((task) => task.assignee === member.name)
  const otherMembers = team.members.filter((candidate) => candidate.status !== 'removed' && candidate.name !== member.name)
  const memberMessages = (team.messages ?? []).filter(
    (msg) => msg.from === member.name || msg.to === member.name,
  )

  const notifyRefresh = (): void => {
    requestActivityRefresh()
    onRefresh?.()
  }

  const handleCompact = async (): Promise<void> => {
    setCompacting(true)
    setError('')
    setFeedback('')
    try {
      await postMemberAction(ACTIVITY_COMPACT_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        memberName: member.name,
      })
      setFeedback(t('inspector.compacted'))
      notifyRefresh()
    } catch (err: unknown) {
      setError(redactSensitiveText(err instanceof Error ? err.message : String(err)))
    } finally {
      setCompacting(false)
    }
  }

  const handleReassign = async (taskId: string, nextAssignee: string): Promise<void> => {
    if (nextAssignee === '' || nextAssignee === member.name) return
    setReassigningTaskId(taskId)
    setError('')
    setFeedback('')
    try {
      await postMemberAction(ACTIVITY_REASSIGN_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        taskId,
        assignee: nextAssignee,
      })
      notifyRefresh()
    } catch (err: unknown) {
      setError(redactSensitiveText(err instanceof Error ? err.message : String(err)))
    } finally {
      setReassigningTaskId(null)
    }
  }

  const artUrl = memberArtUrl(member.name, member.role)

  return (
    <section className={`${css.inspector} ${theme.porcelainScope}`} data-member-inspector={member.name} aria-label={t('inspector.title')}>
      <header className={css.header}>
        <div className={css.identity}>
          {artUrl !== null && <img className={css.avatar} width="30" height="30" src={artUrl} alt="" aria-hidden />}
          <span className={css.name}>{member.name}</span>
          {member.role !== '' && <span className={css.role}>{member.role}</span>}
        </div>
        <div className={css.headerActions}>
          {member.id !== '' && (
            <button
              type="button"
              className={css.btn}
              onClick={() => { onNavigate(team.captainSessionId as SessionId, member.id as SessionId) }}
            >
              {t('inspector.openMain')}
            </button>
          )}
          {member.id !== '' && onOpenSidePane !== undefined && (
            <button
              type="button"
              className={css.btn}
              onClick={() => { onOpenSidePane(team.captainSessionId as SessionId, member.id as SessionId) }}
            >
              {t('inspector.openSide')}
            </button>
          )}
          {editable && member.id !== '' && (
            <button
              type="button"
              className={css.btn}
              data-inspector-compact
              disabled={compacting || member.activity === 'working'}
              onClick={() => { void handleCompact() }}
            >
              {compacting ? t('inspector.compacting') : t('inspector.compact')}
            </button>
          )}
          <button type="button" className={css.btn} onClick={onClose}>
            {t('inspector.close')}
          </button>
        </div>
      </header>

      <div className={css.metaGrid}>
        <div className={css.metaCard} data-inspector-live={live.kind} data-live-tone={live.tone} aria-live="polite">
          <span className={css.metaLabel}>{t('inspector.live')}</span>
          <span className={`${css.metaValue} ${css.liveValue}`}>
            <i className={css.liveDot} data-tone={live.tone} aria-hidden />
            {t(live.labelKey)}
          </span>
        </div>

        <div className={css.metaCard}>
          <span className={css.metaLabel}>{t('inspector.model')}</span>
          <span className={css.metaValue}>
            {activeRoute || '—'}
            {member.reasoningEffort ? ` · ${member.reasoningEffort}` : ''}
            {member.routeSource === 'manual' && <span className={css.badge}>{t('inspector.routeManual')}</span>}
            {member.fallbackActive === true && <span className={`${css.badge} ${css.badgeWarn}`}>{t('inspector.routeFallback')}</span>}
          </span>
          {switched && initialRoute !== '' && (
            <span className={css.metaLabel}>{t('inspector.initialModel', { route: initialRoute })}</span>
          )}
        </div>

        {totalTokens > 0 && member.telemetry?.tokenUsage !== undefined && (
          <div className={css.metaCard} data-inspector-tokens>
            <span className={css.metaLabel}>{t('inspector.tokens')}</span>
            <span className={css.metaValue}>
              {t('inspector.tokensDetail', {
                total: formatTokenCount(totalTokens),
                in: formatTokenCount(member.telemetry.tokenUsage.uncachedInputTokens),
                out: formatTokenCount(member.telemetry.tokenUsage.outputTokens),
                cache: formatTokenCount(member.telemetry.tokenUsage.cacheReadTokens),
              })}
            </span>
          </div>
        )}

        {pressurePct !== undefined && pressure?.contextWindow !== undefined && (
          <div className={css.metaCard} data-inspector-context>
            <span className={css.metaLabel}>{t('inspector.context')}</span>
            <span className={css.metaValue}>
              {t('inspector.contextDetail', {
                pct: pressurePct,
                used: formatTokenCount(pressure.projectedTokens ?? pressure.pressureTokens ?? 0),
                window: formatTokenCount(pressure.contextWindow),
              })}
            </span>
            <div className={css.progressTrack}>
              <div className={css.progressFill} data-high={pressurePct >= 80} style={{ width: `${pressurePct}%` }} />
            </div>
          </div>
        )}

        {timing !== undefined && (
          <div className={css.metaCard} data-inspector-timing>
            <span className={css.metaLabel}>{t('inspector.timing')}</span>
            <span className={css.metaValue}>
              {t(timing.turns === 1 ? 'inspector.timingDetail.one' : 'inspector.timingDetail', {
                turns: timing.turns,
                llm: formatDurationMs(timing.llmMs),
                tool: formatDurationMs(timing.toolMs),
              })}
            </span>
            <span className={css.metaHint}>{t('inspector.timingNote')}</span>
          </div>
        )}
      </div>

      {retry?.active === true && live.kind === 'retrying' && (
        <div className={css.retryBanner} role="status" data-inspector-retry>
          {t('inspector.retrying', { attempt: retry.attempt ?? 1 })}
          {retryReason !== '' ? ` (${retryReason})` : ''}
        </div>
      )}

      {latestError !== undefined && (
        <div className={css.errorBanner} role="alert" data-inspector-error data-error-source={latestError.source}>
          {t('inspector.lastError', { message: latestError.message })}
        </div>
      )}

      {error !== '' && <div className={css.errorBanner} role="alert" data-inspector-action-error>{error}</div>}
      {feedback !== '' && <div className={css.statusNote} role="status">{feedback}</div>}

      <FallbackPolicyEditor team={team} member={member} active={agentControlsActive} t={t} {...(fetchImpl === undefined ? {} : { fetchImpl })} />

      {agentControlsActive && <AgentControls team={team} memberName={member.name} controller={agentControls} t={t} onRefresh={onRefresh} />}

      {operations !== undefined && (
        <MemberOperations
          member={member}
          sessionId={team.captainSessionId}
          teamId={team.teamId}
          controller={operations}
          onRefresh={onRefresh}
          t={t}
        />
      )}

      <MemberControls team={team} historic={historic === true} readOnly={readOnly === true} onRefresh={onRefresh} t={t} />

      {ownedTasks.length > 0 && (
        <div>
          <h4 className={css.sectionTitle}>{t('inspector.tasks')}</h4>
          <div className={css.taskList}>
            {ownedTasks.map((task) => (
              <div key={task.id} className={css.taskRow}>
                <span><strong>{task.id}</strong> · {task.subject} ({task.status})</span>
                {editable && task.status !== 'completed' && otherMembers.length > 0 && (
                  <label>
                    {t('inspector.reassign')}{' '}
                    <select
                      aria-label={`${t('inspector.reassign')} ${task.id}`}
                      disabled={reassigningTaskId === task.id}
                      value={member.name}
                      onChange={(event) => { void handleReassign(task.id, event.target.value) }}
                    >
                      <option value={member.name}>{member.name}</option>
                      {otherMembers.map((candidate) => (
                        <option key={candidate.name} value={candidate.name}>{candidate.name}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <h4 className={css.sectionTitle}>{t('inspector.messages')}</h4>
        {memberMessages.length === 0 ? (
          <p className={css.statusNote}>{t('inspector.messagesEmpty')}</p>
        ) : (
          <div className={css.msgList}>
            {memberMessages.slice().reverse().slice(0, 20).map((msg) => {
              const sent = msg.from === member.name
              const deliveryState = sent ? agentControls.deliveryFor(msg.id) : undefined
              return (
                <div key={msg.id} className={css.msgItem} data-dir={sent ? 'sent' : 'received'}>
                  <div className={css.msgMeta}>
                    <span>{sent ? `→ ${msg.to}` : `← ${msg.from}`}</span>
                    <span className={css.msgMetaRight}>
                      {deliveryState !== undefined && (
                        <span className={css.msgDelivery} data-msg-delivery={deliveryState}>{t(agentDeliveryLocaleKey(deliveryState))}</span>
                      )}
                      <span>{new Date(msg.ts).toLocaleTimeString()}</span>
                    </span>
                  </div>
                  <div className={css.msgBody}>{msg.content}</div>
                </div>
              )
            })}
          </div>
        )}
      </div>

    </section>
  )
}
