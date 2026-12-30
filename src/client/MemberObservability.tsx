/**
 * Compact per-member observability strip for the delegation list.
 * Shows host-reported live state, effective route, recorded execution timing
 * and the first recorded error, without inventing wall-clock metrics.
 * @module dsh-agent-teams/client/member-observability-view
 */

import type { ActivityMember, ActivityTeam } from './activity-monitor.ts'
import { memberRouteLabel } from './activity-model.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import {
  memberLatestError,
  memberLiveStatus,
  memberRuntimeTiming,
  redactSensitiveText,
} from './member-observability.ts'
import { formatDurationMs } from './team-running.ts'
import css from './MemberInspector.module.css'

export function MemberObservabilityLine({
  team,
  member,
  historic = false,
  t,
}: {
  readonly team: ActivityTeam
  readonly member: ActivityMember
  readonly historic?: boolean
  readonly t: AgentTeamsTranslate
}) {
  const live = memberLiveStatus(team, member, historic)
  const timing = memberRuntimeTiming(member)
  const error = memberLatestError(team, member)
  const route = memberRouteLabel(member)
  const effort = member.reasoningEffort?.trim() ?? ''
  const routeLabel = route === '' ? '' : effort === '' ? route : `${route} · ${effort}`
  const shortError = error === undefined ? '' : redactSensitiveText(error.message, 72)
  return (
    <span className={css.observation} data-member-observability={member.name}>
      <span className={css.obsItem} data-obs-live data-live-kind={live.kind} data-tone={live.tone} title={t(live.labelKey)}>
        <i className={css.liveDot} data-tone={live.tone} aria-hidden />
        <span className={css.obsLabel}>{t('member.obs.live')}</span>
        <span className={css.obsValue}>{t(live.labelKey)}</span>
      </span>
      {routeLabel !== '' && (
        <span className={css.obsItem} data-obs-route={route} title={routeLabel}>
          <span className={css.obsLabel}>{t('member.obs.model')}</span>
          <span className={css.obsValue}>{routeLabel}</span>
        </span>
      )}
      {timing !== undefined && (
        <span
          className={css.obsItem}
          data-obs-runtime={timing.totalMs}
          title={t('member.obs.runtimeTitle', {
            llm: formatDurationMs(timing.llmMs),
            tool: formatDurationMs(timing.toolMs),
          })}
        >
          <span className={css.obsLabel}>{t('member.obs.runtime')}</span>
          <span className={css.obsValue}>{formatDurationMs(timing.totalMs)}</span>
        </span>
      )}
      {error !== undefined && (
        <span
          className={css.obsItem}
          data-obs-error
          data-error-source={error.source}
          data-tone="error"
          title={t('member.obs.errorTitle', { message: error.message })}
        >
          <span className={css.obsLabel}>{t('member.obs.error')}</span>
          <span className={css.obsValue}>{shortError}</span>
        </span>
      )}
    </span>
  )
}
