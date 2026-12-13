/** Activity and navigation for the native Harness session panel. */
import { useSyncExternalStore } from 'react'
import { getActivitySnapshotsSnapshot, subscribeActivitySnapshots, type ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import { isTeamPaused, isTeamRunning } from './team-running.ts'
import theme from './ThemeTokens.module.css'
import css from './TeamSessionPanel.module.css'

export function TeamActivityIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="4" r="2.1" />
      <circle cx="3.5" cy="11.5" r="1.8" />
      <circle cx="12.5" cy="11.5" r="1.8" />
      <path d="M6.8 5.8 4.4 9.9M9.2 5.8l2.4 4.1M5.3 11.5h5.4" />
    </svg>
  )
}

/** Compact session panel section. */
export function SessionPanelTeamSection({
  sessionId,
  dismissOverlay,
  openWorkspace,
  t,
}: {
  readonly sessionId: string
  readonly dismissOverlay?: () => void
  readonly openWorkspace: () => void
  readonly t: AgentTeamsTranslate
}) {
  const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const teams = snapshots.teams.filter((candidate) => candidate.captainSessionId === sessionId)
  if (teams.length === 0) return null

  return (
    <div className={theme.porcelainScope} data-agent-teams-session-panel>
      {teams.map((team) => {
        const done = team.tasks.filter((task) => task.status === 'completed').length
        const tone = team.phase === 'staged'
          ? 'staged'
          : team.halted === true
            ? 'halted'
            : isTeamPaused(team)
              ? 'paused'
              : 'running'
        return (
          <button
            key={team.teamId}
            type="button"
            className={css.panelRow}
            data-session-panel-row
            onClick={() => {
              dismissOverlay?.()
              openWorkspace()
            }}
          >
            <span data-row-part="content">
              <strong>{team.name}</strong>
              {' · '}
              {done}/{team.tasks.length}
            </span>
            <span data-row-part="trailing" className={css.status} data-tone={tone}>
              {tone === 'staged'
                ? t('dock.staged')
                : tone === 'paused'
                  ? t('dock.paused')
                  : tone === 'halted'
                    ? t('dock.halted')
                    : t('dock.running')}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** Read-only trailing readout for the Session Panel section title. */
export function SessionPanelTeamActions({ sessionId }: { readonly sessionId: string }) {
  const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const team = snapshots.teams.find((candidate) => candidate.captainSessionId === sessionId)
  if (team === undefined) return null
  const done = team.tasks.filter((task) => task.status === 'completed').length
  return <span>{done}/{team.tasks.length}</span>
}

/** Report teams once. The host already tracks each member as a subagent. */
export function createTeamSessionActivitySource(title: () => string) {
  return {
    id: 'agent-teams',
    title,
    uncounted: true,
    observe(sessionId: string) {
      let cachedTeams: readonly ActivityTeam[] | undefined
      let cachedResult: readonly { readonly id: string; readonly text: string; readonly status: 'running' | 'inactive' }[] = []
      const compute = (): typeof cachedResult => {
        const current = getActivitySnapshotsSnapshot().teams
        if (current === cachedTeams) return cachedResult
        cachedTeams = current
        cachedResult = current
          .filter((team) => team.captainSessionId === sessionId)
          .map((team) => ({
            id: team.teamId,
            text: team.name,
            status: isTeamRunning(team) ? 'running' as const : 'inactive' as const,
          }))
        return cachedResult
      }
      return {
        subscribe: subscribeActivitySnapshots,
        getSnapshot: compute,
      }
    },
  }
}
