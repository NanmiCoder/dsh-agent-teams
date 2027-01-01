/** Global interactive AgentTeams console registered as a main panel. */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelDirectory, ModelDirectoryResolver } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConsoleReturnTarget, ConsoleReturnTargetStore } from './session-navigation.ts'
import type { ConsolePollingController, TeamConsoleStore } from './team-console-state.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import { subscribeActivityRefresh } from './activity-monitor.ts'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { currentSessionId } from './session-navigation.ts'
import { TeamSection } from './ActivityPanel.tsx'
import { TeamDashboard } from './TeamDashboard.tsx'
import { TeamList, WorkspaceFilter, consoleWorkspaceLabel } from './TeamList.tsx'
import { IconPanelLeftOutline16, IconTemplatesOutline16, IconWarningOutline16 } from './icons.tsx'
import { LEAD_ART } from './artwork.ts'
import { startConsolePolling } from './team-console-state.ts'
import { fillAgentTeamsComposer, scheduleComposerFill } from './composer-draft.ts'
import { TeamTemplateDialog } from './TeamTemplatePicker.tsx'
import theme from './ThemeTokens.module.css'
import css from './TeamConsole.module.css'

/** Main-panel key used by the workspace and member return action. */
export const CONSOLE_PANEL_ID = 'agent-teams-console'

export interface TeamConsoleInjected {
  readonly state: TeamConsoleStore
  readonly openMember: (parentId: SessionId, childId: SessionId, teamKey: string) => void
  readonly openMemberInSidebar?: (parentId: SessionId, childId: SessionId) => void
  readonly modelDirectories?: ModelDirectoryResolver
  readonly remote?: unknown
  readonly navigation: ConsoleReturnTargetStore
  /** Leave the console for the conversation; returns true when the layout accepted the switch. */
  readonly showConversation?: () => boolean
  /** Host session list used only to resolve the current session for global search. */
  readonly sessionsList?: ObservableSnapshot<SessionListState>
  /** Active host locale id (reactive). */
  readonly readLocale?: () => string
  /** Subscription to host locale changes. */
  readonly subscribeLocale?: (listener: () => void) => () => void
}

const NO_LOCALE_SUBSCRIBE = (): (() => void) => () => undefined
const DEFAULT_LOCALE = (): string => 'en'
const NO_SESSIONS_SUBSCRIBE = (): (() => void) => () => undefined
const EMPTY_SESSION_SNAPSHOT = { byId: {} }
const EMPTY_SESSIONS_GET = (): unknown => EMPTY_SESSION_SNAPSHOT

export type TeamConsoleProps = PropsRuntime<'main'> & PropsLocale<'agentTeams'> & TeamConsoleInjected

function ConsoleEmpty({ mark, title, body, action }: {
  readonly mark: string
  readonly title: string
  readonly body: string
  readonly action?: { readonly label: string; readonly run: () => void }
}) {
  return (
    <section className={css.empty} data-console-empty>
      <span className={css.emptyMark} aria-hidden>{mark}</span>
      <h2>{title}</h2>
      <p>{body}</p>
      {action !== undefined && <button type="button" onClick={action.run}>{action.label}</button>}
    </section>
  )
}

function ConsoleLoading({ t }: { readonly t: AgentTeamsTranslate }) {
  return (
    <div className={css.skeleton} role="status" aria-label={t('console.loading')}>
      <i /><i /><i />
    </div>
  )
}

/**
 * The console view. Polling is owned by this mounted panel only: it starts
 * while the main key is selected and the document is visible, and every
 * controller is stopped on cleanup, panel switch, or unmount.
 */
export function TeamConsole({ state, openMember, openMemberInSidebar, modelDirectories, remote, navigation, showConversation, usePanelInfo, t, sessionsList, readLocale, subscribeLocale }: TeamConsoleProps) {
  const active = usePanelInfo((info) => info.activePanelId === CONSOLE_PANEL_ID)
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
  const locale = useSyncExternalStore(subscribeLocale ?? NO_LOCALE_SUBSCRIBE, readLocale ?? DEFAULT_LOCALE, readLocale ?? DEFAULT_LOCALE)
  const sessionsSnapshot = useSyncExternalStore(sessionsList?.subscribe ?? NO_SESSIONS_SUBSCRIBE, sessionsList?.getSnapshot ?? EMPTY_SESSIONS_GET, sessionsList?.getSnapshot ?? EMPTY_SESSIONS_GET)
  const activeSessionId = currentSessionId(sessionsSnapshot as Parameters<typeof currentSessionId>[0])
  const [retry, setRetry] = useState(0)
  const [templateOpen, setTemplateOpen] = useState(false)
  const controllerRef = useRef<ConsolePollingController | null>(null)
  const pendingDraftFillRef = useRef<(() => void) | null>(null)
  const [pageVisible, setPageVisible] = useState(() => (
    typeof document === 'undefined' || document.visibilityState !== 'hidden'
  ))

  useEffect(() => () => { pendingDraftFillRef.current?.(); pendingDraftFillRef.current = null }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onChange = (): void => { setPageVisible(document.visibilityState !== 'hidden') }
    document.addEventListener('visibilitychange', onChange)
    return () => { document.removeEventListener('visibilitychange', onChange) }
  }, [])

  useEffect(() => {
    if (!active || !pageVisible) return
    state.begin()
    const controller = startConsolePolling({
      onStatus: (status) => { state.status(status) },
      publish: (update) => { state.apply(update) },
      getRows: state.getRows,
    })
    controllerRef.current = controller
    const stopRefresh = subscribeActivityRefresh(() => { void controller.requestNow() })
    return () => {
      stopRefresh()
      if (controllerRef.current === controller) controllerRef.current = null
      controller.stop()
    }
  }, [active, pageVisible, retry, state])

  // Selecting the console is itself a completed return; do not keep a stale
  // "back" button on an unrelated member transcript later.
  useEffect(() => {
    if (active) navigation.clear()
  }, [active, navigation])

  const counts = new Map<string, number>()
  for (const row of snapshot.rows) {
    counts.set(row.team.workspace, (counts.get(row.team.workspace) ?? 0) + 1)
  }
  const visibleRows = snapshot.workspaceFilter === null
    ? snapshot.rows
    : snapshot.rows.filter((row) => row.team.workspace === snapshot.workspaceFilter)
  const selected = visibleRows.find((row) => row.key === snapshot.selectedKey)
  const statusLabel = snapshot.status === 'loading'
    ? t('console.loading')
    : snapshot.status === 'error'
      ? t('console.offline')
      : t('console.live')

  // The template only fills the editable composer. It never sends the draft,
  // approves a staged plan, or calls a backend tool.
  const handleTemplateInsert = (text: string): Promise<boolean> => {
    // Replaces only after the real composer is verified; never submits the draft.
    if (fillAgentTeamsComposer(text)) {
      showConversation?.()
      return Promise.resolve(true)
    }
    if (showConversation === undefined || !showConversation()) return Promise.resolve(false)
    pendingDraftFillRef.current?.()
    // The composer and its official host writer may mount on a later frame.
    // The dialog stays open and pending until verification succeeds or times out.
    return new Promise<boolean>((resolve) => {
      let settled = false
      const answer = (filled: boolean): void => { if (!settled) { settled = true; resolve(filled) } }
      const cancel = scheduleComposerFill(text, undefined, { onResult: (filled) => { pendingDraftFillRef.current = null; answer(filled) } })
      pendingDraftFillRef.current = () => { cancel(); answer(false) }
    })
  }

  return (
    <div
      className={`${css.root} ${theme.porcelainScope}`}
      data-agent-teams-console
      data-console-status={snapshot.status}
      data-console-active={active || undefined}
    >
      <header className={css.head}>
        <div className={css.heading}>
          <img src={LEAD_ART} width="40" height="40" alt="" aria-hidden />
          <div>
            <span className={css.eyebrow}>{t('console.eyebrow')}</span>
            <h1>{t('console.title')}</h1>
            <p>{t('console.subtitle')}</p>
          </div>
        </div>
        <div className={css.headActions}>
          <button
            type="button"
            className={css.templateButton}
            data-console-template-open
            onClick={() => { setTemplateOpen(true) }}
          >
            <IconTemplatesOutline16 />
            {t('template.cta')}
          </button>
          <span className={css.connection} data-status={snapshot.status}>
            <i aria-hidden />
            {statusLabel}
          </span>
        </div>
      </header>

      {snapshot.status === 'error' && (
        <div className={css.error} role="alert" data-console-error>
          <IconWarningOutline16 />
          <span>{t('console.error')}</span>
          <button type="button" onClick={() => { setRetry((value) => value + 1) }}>{t('console.retry')}</button>
        </div>
      )}

      <div className={css.body}>
        <aside className={css.rail}>
          <WorkspaceFilter
            workspaces={snapshot.workspaces}
            counts={counts}
            total={snapshot.rows.length}
            value={snapshot.workspaceFilter}
            onChange={(workspace) => { state.setWorkspaceFilter(workspace) }}
            t={t}
          />
          {visibleRows.length > 0 && (
            <TeamList
              rows={visibleRows}
              selectedKey={snapshot.selectedKey}
              onSelect={(key) => { state.selectTeam(key) }}
              t={t}
            />
          )}
        </aside>

        <main className={css.detail}>
          {snapshot.rows.length === 0 && snapshot.status === 'loading' && <ConsoleLoading t={t} />}

          {snapshot.rows.length === 0 && snapshot.status === 'error' && (
            <ConsoleEmpty
              mark="!"
              title={t('console.errorTitle')}
              body={t('console.errorBody')}
              action={{ label: t('console.retry'), run: () => { setRetry((value) => value + 1) } }}
            />
          )}

          {snapshot.rows.length === 0 && snapshot.status === 'ready' && (
            <ConsoleEmpty
              mark="↳"
              title={t('console.emptyTitle')}
              body={t('console.emptyBody')}
              action={{ label: t('template.cta'), run: () => { setTemplateOpen(true) } }}
            />
          )}

          {snapshot.rows.length > 0 && visibleRows.length === 0 && (
            <ConsoleEmpty
              mark="⌕"
              title={t('console.emptyWorkspaceTitle')}
              body={t('console.emptyWorkspaceBody')}
              action={{ label: t('console.showAll'), run: () => { state.setWorkspaceFilter(null) } }}
            />
          )}

          {selected !== undefined && (() => {
            let stagedDirectory: ModelDirectory | undefined
            if (!selected.historic && selected.team.phase === 'staged' && modelDirectories !== undefined) {
              try {
                stagedDirectory = modelDirectories.directoryFor(selected.team.captainSessionId as SessionId)
              } catch {
                stagedDirectory = undefined
              }
            }
            const refreshConsole = (): void => { void controllerRef.current?.requestNow() }
            return (
              <section className={css.detailSection} data-console-detail>
                <header className={css.detailHead}>
                  <span>{consoleWorkspaceLabel(selected.team.workspace, t)}</span>
                  <span>{selected.historic ? t('console.readOnly') : t('console.interactive')}</span>
                </header>
                <TeamDashboard
                  key={selected.key}
                  team={selected.team}
                  rowKey={selected.key}
                  rows={visibleRows}
                  historic={selected.historic}
                  readOnly={selected.historic}
                  workspaceSessionId={selected.team.captainSessionId}
                  searchSessionId={activeSessionId ?? selected.team.captainSessionId}
                  t={t}
                  locale={locale}
                  onSelectRow={(row) => { state.selectTeam(row.key) }}
                  onRefresh={refreshConsole}
                  onOpenMember={(memberSessionId) => { openMember(selected.team.captainSessionId as SessionId, memberSessionId as SessionId, selected.key) }}
                  advanced={(
                    <TeamSection
                      team={selected.team}
                      workspace
                      historic={selected.historic}
                      readOnly={selected.historic}
                      modelDirectory={stagedDirectory}
                      remote={remote}
                      onRefresh={refreshConsole}
                      onContinuePlanning={refreshConsole}
                      onDiscarded={refreshConsole}
                      onOpenSidePane={openMemberInSidebar}
                      onNavigate={(parentId, childId) => { openMember(parentId, childId, selected.key) }}
                      t={t}
                    />
                  )}
                />
              </section>
            )
          })()}
        </main>
      </div>
      <TeamTemplateDialog
        open={templateOpen}
        onClose={() => { setTemplateOpen(false) }}
        onInsert={handleTemplateInsert}
        t={t}
      />
    </div>
  )
}

export interface ConsoleReturnInjected {
  readonly navigation: ConsoleReturnTargetStore
  /** Console store whose selected team is restored upon return. */
  readonly state: Pick<TeamConsoleStore, 'getSnapshot' | 'setWorkspaceFilter' | 'selectTeam'>
  /** Returns true when the main panel accepted the selection. */
  readonly openConsole: (panelId: string) => boolean
}

/** Execute a return-to-console action: switch panel, restore team selection, and clear memory. */
export function restoreConsoleTarget(
  target: ConsoleReturnTarget,
  deps: {
    readonly state: Pick<TeamConsoleStore, 'getSnapshot' | 'setWorkspaceFilter' | 'selectTeam'>
    readonly openConsole: (panelId: string) => boolean
    readonly clear: () => void
  },
): boolean {
  if (!deps.openConsole(target.panelId)) return false
  if (target.teamKey !== '') {
    const snapshot = deps.state.getSnapshot()
    const targetRow = snapshot.rows.find((row) => row.key === target.teamKey)
    if (
      targetRow !== undefined
      && snapshot.workspaceFilter !== null
      && snapshot.workspaceFilter !== targetRow.team.workspace
    ) {
      deps.state.setWorkspaceFilter(null)
    }
    deps.state.selectTeam(target.teamKey)
  }
  deps.clear()
  return true
}

/** Header action shown only on the member transcript opened from the console. */
export function ConsoleReturnButton({ sessionId, navigation, state, openConsole, t }: PropsRuntime<'conversation.session.header.actions'> & PropsLocale<'agentTeams'> & ConsoleReturnInjected) {
  const target = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot)
  if (target === undefined || target.memberSessionId !== sessionId) return null
  return (
    <button
      type="button"
      className={`${css.returnButton} ${theme.porcelainScope}`}
      data-console-return
      title={t('console.returnHint')}
      onClick={() => {
        restoreConsoleTarget(target, { state, openConsole, clear: navigation.clear })
      }}
    >
      <IconPanelLeftOutline16 />
      {t('console.return')}
    </button>
  )
}
