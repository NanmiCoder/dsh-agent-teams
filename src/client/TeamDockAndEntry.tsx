/**
 * Native DSH 0.2.2+ & 0.2.3-alpha.4 extension surfaces:
 * - Above-composer quick control dock (`conversation.input.dock`)
 * - Composer left AgentTeams launcher with dismissible cost notice (`conversation.input.left`)
 * - Session Panel section + Session Island activity source (`ui-session-panel`, 0.2.3-alpha.4)
 * - Sidebar console active-count badge (`sidebar.panellist.trailing`, 0.2.3+)
 * - Sidebar captain session row badge + hover summary (`sidebar.session.row.*`, 0.2.2+)
 * @module dsh-agent-teams/client/dock-and-entry
 */

import { useRef, useState, useSyncExternalStore } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  getActivityLiveCoverage,
  getActivitySnapshotsSnapshot,
  subscribeActivitySnapshots,
  type ActivityLiveCoverage,
  type ActivitySnapshots,
  type ActivityTeam,
} from './activity-monitor.ts'
import { OPEN_PANEL_EVENT } from './AgentTeamsCard.tsx'
import { RuntimeControls } from './RuntimeControls.tsx'
import type { TeamConsoleStore } from './team-console-state.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import { effectiveControlStatus, isTeamPaused, isTeamRunning } from './team-running.ts'
import theme from './ThemeTokens.module.css'
import css from './TeamDockAndEntry.module.css'

export const COST_NOTICE_STORAGE_KEY = 'dsh-agent-teams:cost-notice-v1'

function isCostNoticeDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(COST_NOTICE_STORAGE_KEY) === 'dismissed'
  } catch {
    return false
  }
}

function dismissCostNotice(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(COST_NOTICE_STORAGE_KEY, 'dismissed')
  } catch { /* ignore restricted origins */ }
}

function openTeamSurface(team: ActivityTeam): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(OPEN_PANEL_EVENT, {
    detail: {
      teamId: team.teamId,
      teamName: team.name,
      captainSessionId: team.captainSessionId,
      members: [],
    },
  }))
}

/** Compact above-composer control dock for active/paused/partial running teams. */
export function TeamInputDock({
  sessionId,
  remote,
  t,
}: {
  readonly sessionId: string
  readonly remote?: unknown
  readonly t: AgentTeamsTranslate
}) {
  const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const team = snapshots.teams.find((candidate) => candidate.captainSessionId === sessionId)
  if (team === undefined || team.phase !== 'running' || team.halted === true) return null

  const status = effectiveControlStatus(team)
  const allTasksTerminal = team.tasks.length > 0 && team.tasks.every((task) => (
    task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
  ))
  if (allTasksTerminal && status === 'running') return null

  const completed = team.tasks.filter((task) => task.status === 'completed').length
  const total = team.tasks.length
  const tone = status === 'paused' || status === 'pausing'
    ? 'paused'
    : status === 'partial'
      ? 'partial'
      : 'running'
  const pillKey = tone === 'paused'
    ? 'dock.paused'
    : tone === 'partial'
      ? 'dock.partial'
      : 'dock.running'

  return (
    <div className={`${css.dock} ${theme.porcelainScope}`} data-agent-teams-input-dock data-team-id={team.teamId} data-tone={tone}>
      <div className={css.dockHead}>
        <div className={css.dockInfo}>
          <span className={css.dockTitle} title={team.name}>{team.name}</span>
          <span className={css.dockPill} data-tone={tone}>{t(pillKey)}</span>
          <span className={css.dockMeta}>{completed}/{total}</span>
        </div>
        <div className={css.dockControls}>
          <RuntimeControls team={team} remote={remote} compact t={t} />
          <button
            type="button"
            className={css.dockBtn}
            onClick={() => { openTeamSurface(team) }}
          >
            {t('dock.openPanel')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Insert `/agent-teams ` into the active DSH composer input cleanly. */
function insertAgentTeamsTrigger(composerCard?: HTMLElement | null): void {
  if (typeof document === 'undefined') return
  const scope: ParentNode = composerCard ?? document
  const editor = scope.querySelector<HTMLElement>('textarea, [contenteditable="true"][role="textbox"]')
    ?? document.querySelector<HTMLElement>('[data-composer-card] textarea, [data-composer-card] [contenteditable="true"][role="textbox"]')
  if (editor === null) return
  editor.focus()
  if (editor instanceof HTMLTextAreaElement) {
    if (!editor.value.trimStart().startsWith('/agent-teams')) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      const nextValue = `/agent-teams ${editor.value}`
      if (setter) setter.call(editor, nextValue)
      else editor.value = nextValue
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return
  }
  const existing = editor.textContent ?? ''
  if (!existing.trimStart().startsWith('/agent-teams')) {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null
    if (selection !== null && typeof document.createRange === 'function') {
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    document.execCommand?.('insertText', false, '/agent-teams ')
  }
}

/** Composer toolbar button with first-time cost notice modal. */
export function AgentTeamsComposerToggle({ t }: { readonly t: AgentTeamsTranslate }) {
  const [costOpen, setCostOpen] = useState(false)
  const [dontRemind, setDontRemind] = useState(false)
  const composerCardRef = useRef<HTMLElement | null>(null)

  const handleClick = (card: HTMLElement | null): void => {
    composerCardRef.current = card
    if (isCostNoticeDismissed()) {
      insertAgentTeamsTrigger(card)
      return
    }
    setDontRemind(false)
    setCostOpen(true)
  }

  const handleConfirm = (): void => {
    if (dontRemind) dismissCostNotice()
    setCostOpen(false)
    insertAgentTeamsTrigger(composerCardRef.current)
  }

  return (
    <>
      <button
        type="button"
        className={css.toggleBtn}
        data-agent-teams-composer-toggle
        title={t('entry.toggleTitle')}
        onClick={(event) => { handleClick(event.currentTarget.closest<HTMLElement>('[data-composer-card]')) }}
      >
        <TeamActivityIcon />
        <span>{t('entry.toggleLabel')}</span>
      </button>
      <Modal
        open={costOpen}
        onClose={() => { setCostOpen(false) }}
        title={t('entry.costTitle')}
        closeLabel={t('entry.costCancel')}
        description={t('entry.costBody')}
        className={theme.porcelainScope}
        footer={(
          <span className={`${css.costActions} ${theme.porcelainScope}`}>
            <button type="button" className={css.dockBtn} onClick={() => { setCostOpen(false) }}>
              {t('entry.costCancel')}
            </button>
            <button type="button" className={`${css.dockBtn} ${css.dockBtnPrimary}`} data-agent-teams-cost-confirm onClick={handleConfirm}>
              {t('entry.costConfirm')}
            </button>
          </span>
        )}
      >
        <label className={`${css.costCheck} ${theme.porcelainScope}`}>
          <input
            type="checkbox"
            checked={dontRemind}
            onChange={(event) => { setDontRemind(event.target.checked) }}
          />
          <span>{t('entry.costDontRemind')}</span>
        </label>
      </Modal>
    </>
  )
}

/** 16px vector icon for Session Island (`conversation.session.panel.activity.icon`) & composer toggle. */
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

/** Compact Session Panel section (DSH 0.2.3-alpha.4 `conversation.session.panel.section`). */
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
            <span data-row-part="trailing" className={css.dockPill} data-tone={tone}>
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

/**
 * Create an official DSH 0.2.3-alpha.4 `SessionActivitySource` reporting
 * active teams (not individual members, avoiding double-counting with `ui-subagent`).
 */
export function createTeamSessionActivitySource(title: () => string) {
  return {
    id: 'agent-teams',
    title,
    uncounted: true,
    observe(sessionId: string) {
      let cachedTeams: readonly ActivityTeam[] | undefined
      let cachedResult: readonly { readonly id: string; readonly status: 'running' | 'inactive' }[] = []
      const compute = (): readonly { readonly id: string; readonly status: 'running' | 'inactive' }[] => {
        const current = getActivitySnapshotsSnapshot().teams
        if (current === cachedTeams) return cachedResult
        cachedTeams = current
        cachedResult = current
          .filter((team) => team.captainSessionId === sessionId)
          .map((team) => ({
            id: team.teamId,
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

/**
 * Merge live teams from the active conversation monitor and the console store
 * for sidebar badges/hovers.
 *
 * The active conversation monitor (`activitySnap`) always takes precedence over
 * potentially frozen console snapshots when `TeamConsole` is unmounted:
 * - Any team present in `activitySnap.teams` overrides a stale console row.
 * - Any captain session scope freshly polled by `activitySnap` (or globally
 *   polled) suppresses stale console rows that disappeared (e.g. archived).
 * - Any team known to be in `activitySnap.archivedTeams` is never shown live.
 */
export function mergeSidebarTeams(
  activitySnap: ActivitySnapshots,
  consoleLive: readonly ActivityTeam[],
  coverage?: ActivityLiveCoverage,
): readonly ActivityTeam[] {
  const merged: ActivityTeam[] = []
  const seen = new Set<string>()
  const archivedKeys = new Set(activitySnap.archivedTeams.map((team) => `${team.captainSessionId}:${team.teamId}`))
  for (const team of activitySnap.teams) {
    const key = `${team.captainSessionId}:${team.teamId}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(team)
  }
  for (const team of consoleLive) {
    const key = `${team.captainSessionId}:${team.teamId}`
    if (seen.has(key) || archivedKeys.has(key)) continue
    if (coverage?.global === true || coverage?.scopes.has(team.captainSessionId) === true) continue
    seen.add(key)
    merged.push(team)
  }
  return merged
}

/** Live active-team count badge for `sidebar.panellist.trailing` (DSH 0.2.3+). */
export function ConsoleNavBadge({ state }: { readonly state: TeamConsoleStore }) {
  const consoleSnap = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
  const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const teams = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage())
  let count = 0
  for (const team of teams) {
    if (isTeamRunning(team) || team.phase === 'staged') count += 1
  }
  if (count === 0) return null
  return <span className={css.navBadge} data-console-nav-badge>{count}</span>
}

/** Subtle non-interactive badge on captain session rows (`sidebar.session.row.trailing`, 0.2.2+). */
export function SessionRowTeamBadge({
  sessionId,
  consoleState,
  t,
}: {
  readonly sessionId: string
  readonly consoleState: TeamConsoleStore
  readonly t: AgentTeamsTranslate
}) {
  const consoleSnap = useSyncExternalStore(consoleState.subscribe, consoleState.getSnapshot, consoleState.getSnapshot)
  const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const team = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage())
    .find((item) => item.captainSessionId === sessionId)
  if (team === undefined) return null
  const completed = team.tasks.filter((task) => task.status === 'completed').length
  return (
    <span
      className={css.rowBadge}
      data-session-row-team-badge
      title={t('sidebar.teamBadgeTitle', { name: team.name, completed, total: team.tasks.length })}
    >
      <TeamActivityIcon />
    </span>
  )
}

/** Hover card detail for captain session rows (`sidebar.session.row.hover`, 0.2.2+). */
export function SessionRowTeamHover({
  sessionId,
  consoleState,
  t,
}: {
  readonly sessionId: string
  readonly consoleState: TeamConsoleStore
  readonly t: AgentTeamsTranslate
}) {
  const consoleSnap = useSyncExternalStore(consoleState.subscribe, consoleState.getSnapshot, consoleState.getSnapshot)
  const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot)
  const team = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage())
    .find((item) => item.captainSessionId === sessionId)
  if (team === undefined) return null
  const completed = team.tasks.filter((task) => task.status === 'completed').length
  return (
    <div className={css.hoverCard} data-session-row-team-hover>
      {t('sidebar.teamBadgeTitle', { name: team.name, completed, total: team.tasks.length })}
    </div>
  )
}
