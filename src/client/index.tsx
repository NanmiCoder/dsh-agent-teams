/** Browser plugin for the AgentTeams activity floater and conversation card. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the official browser locale service into ClientContext.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Conversation folding is target-neutral; keyed Chat rendering is owned by
// ui-chat, whose declaration is loaded above.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// The frame-level overlay is declared by ui-layout. This import is type-only;
// ctx.slots.inject below owns the runtime wait for the declaration.
import type { MainPanelId, UsePanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
// Official model catalog/directory service. The staged roster reads its
// provider/model/effort metadata without mutating the captain's own selection.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { ActivitySurface, WorkspaceActivity, createWorkspaceBridge, TEAM_TAB_ID, TEAM_TAB_KIND } from './WorkspaceActivity.tsx'
import { TeamChatEntry, TeamTurnCard } from './TeamChatEntry.tsx'
import { createWorkspaceState } from './workspace-state.ts'
import { AgentTeamsCard, type AgentTeamsCardInjected } from './AgentTeamsCard.tsx'
import { agentTeamsCardDefinition } from './agent-teams-card-definition.ts'
import { ConsoleReturnButton, TeamConsole, CONSOLE_PANEL_ID, type ConsoleReturnInjected, type TeamConsoleInjected } from './TeamConsole.tsx'
import { createTeamConsoleState } from './team-console-state.ts'
import { createConsoleReturnTarget, openMemberFromConsole } from './session-navigation.ts'
import {
  AgentTeamsComposerToggle,
  ConsoleNavBadge,
  createTeamSessionActivitySource,
  SessionPanelTeamActions,
  SessionPanelTeamSection,
  SessionRowTeamBadge,
  SessionRowTeamHover,
  TeamActivityIcon,
  TeamInputDock,
} from './TeamDockAndEntry.tsx'
import { IconTeamsConsole } from './icons.tsx'
import {
  AGENT_TEAMS_LOCALE_NAMESPACE, en, zh, type AgentTeamsLocaleKey,
} from './locales.ts'
import { openAgentTeamMember, type AgentTeamsLayoutNavigator, type AgentTeamsWorkspaceNavigator } from './session-navigation.ts'
// Type-only: pulls the Plugins page SlotMap merge so `plugins.row.config` is a
// known seat, and the settings domain contract so `settings.section` and
// `ctx.configForms` are typed. Erased at bundle time (the client bundle purity
// gate never sees them); the runtime declarations come from the host client
// plugins listed in package.json `dsh.client.inject`.
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { ModelAutoAssignSettings, AutoAssignSettingsSection, type ConfigFormLike } from './ModelAutoAssignSettings.tsx'

/** Package name this client half registers under (the module-loader id). */
const AGENT_TEAMS_PACKAGE = '@nanmicoder/dsh-agent-teams'
/** Patch row id that carries this plugin's config (cordis.patch.yml). */
const AGENT_TEAMS_ROW_ID = 'agent-teams'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** AgentTeams conversation card and activity monitor copy. */
    agentTeams: AgentTeamsLocaleKey
  }
}

/** Required services: conversation nodes, slots, sessions navigation, and locale. */
export const inject = ['uiConversation', 'slots', 'sessions', 'locale', 'modelDirectories', 'layout']

/** The host supplies this hook for the lifetime of a 0.1.5 root slot. */
interface PanelNavigationProps {
  usePanelInfo?: UsePanelInfo
}
const useLegacyPanelInfo: UsePanelInfo = select => select({ activePanelId: null })

/** The replayed user message is the canonical transcript entry. */
function HiddenAgentTeamsCommand(): null {
  return null
}

/**
 * Register the activity monitor in the shell's additive overlay and the
 * in-conversation team card. The card's activity button re-opens a folded
 * monitor via a window event — the recovery path for an old session.
 */
export function apply(ctx: ClientContext): void {
  const bridge = createWorkspaceBridge()
  const state = createWorkspaceState()
  const consoleState = createTeamConsoleState()
  const consoleNavigation = createConsoleReturnTarget()
  // Filled by the `configForms` injection below; the console header's settings
  // button reads it lazily when the dialog opens.
  const autoAssignForm: { current?: ConfigFormLike } = {}
  ctx.effect(
    () => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, { zh, en }),
    'agent-teams: dictionaries',
  )
  const openMemberRequest = (parentId: SessionId, childId: SessionId): Promise<'subagent' | 'session' | 'cancelled' | 'failed'> => (
    openAgentTeamMember(ctx.sessions, parentId, childId, ctx.layout as AgentTeamsLayoutNavigator, ctx.get('uiWorkspace') as AgentTeamsWorkspaceNavigator | undefined).catch((error: unknown) => {
      console.warn(`agent-teams: failed to open member transcript ${childId}: ${String(error)}`)
      return 'failed' as const
    })
  )
  const openMember = (parentId: SessionId, childId: SessionId): void => {
    void openMemberRequest(parentId, childId)
  }
  const openMemberInSidebar = (parentId: SessionId, childId: SessionId): void => {
    const sidebar = bridge.getSnapshot() as unknown as {
      openResource?: (address: string, options?: Record<string, unknown>) => void
    } | undefined
    if (typeof sidebar?.openResource === 'function') {
      try {
        const address = `dsh-resource://subagentchat/session/${encodeURIComponent(childId)}?parent=${encodeURIComponent(parentId)}&mode=continuable`
        sidebar.openResource(address, { kind: 'subagentchat', preferNewPane: true })
        return
      } catch { /* fall through to main navigation */ }
    }
    openMember(parentId, childId)
  }
  const remoteClient = (): unknown => ctx.get('remote' as never)
  const openConsole = (panelId: string): boolean => {
    try {
      if (typeof ctx.layout.selectPanel !== 'function') return false
      ctx.layout.selectPanel(panelId as MainPanelId)
      return true
    } catch (error: unknown) {
      console.warn(`agent-teams: failed to open console panel ${panelId}: ${String(error)}`)
      return false
    }
  }
  const openConsoleMember = (parentId: SessionId, childId: SessionId, teamKey: string): void => {
    // Remember the exact console page before navigation replaces the main panel.
    void openMemberFromConsole(
      consoleNavigation,
      { panelId: CONSOLE_PANEL_ID, teamKey, memberSessionId: childId },
      () => openMemberRequest(parentId, childId),
    )
  }
  const ConsolePanelIcon = ({ size, active }: PropsRuntime<'sidebar.panellist'>) => (
    <IconTeamsConsole size={size} active={active} />
  )
  const Panel = ({ t, usePanelInfo }: PropsLocale<'agentTeams'> & PanelNavigationProps) => {
    // A host's standard hook set is fixed for this mounted plugin instance.
    const usePanel = usePanelInfo ?? useLegacyPanelInfo
    const conversationVisible = usePanel(panel => panel.activePanelId === null)
    return (
    <ActivitySurface
      bridge={bridge}
      state={state}
      conversationVisible={conversationVisible}
      sessionsList={ctx.sessions.list}
      modelDirectories={ctx.modelDirectories}
      openMember={openMember}
      t={t}
    />
    )
  }
  // Optional service scope keeps legacy hosts working and removes every native
  // contribution when the host provider disappears (including HMR).
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (native) => {
    const t = native.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)
    native.effect(() => native.sidebarRightTabs.register({
      id: TEAM_TAB_ID, kind: TEAM_TAB_KIND,
      title: () => t('workspace.title'),
    }))
    native.slots.inject('conversation.session.header.actions', () => native.slots.register({
      name: 'conversation.session.header.actions', id: 'agent-teams-entry', order: 50,
      locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, TeamChatEntry))
    native.slots.inject('conversation.chat.turnTail', () => native.slots.register({
      name: 'conversation.chat.turnTail', id: 'agent-teams-summary', order: 50,
      locale: AGENT_TEAMS_LOCALE_NAMESPACE,
      inject: () => ({ openMember }),
    }, TeamTurnCard))
    native.slots.inject('sidebar.right.pane.tab', () => {
      const dispose = native.slots.register({
        name: 'sidebar.right.pane.tab', key: TEAM_TAB_ID,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
        inject: () => ({
          state,
          modelDirectories: native.modelDirectories,
          openMember,
          openMemberInSidebar,
          remote: remoteClient(),
        }),
      }, WorkspaceActivity)
      bridge.set(native.sidebarRight)
      return () => { bridge.set(undefined); dispose() }
    })
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'agent-teams-activity',
    order: 80,
    label: 'AgentTeams activity',
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, Panel))

  // Global console. Register the main panel before exposing the sidebar entry
  // and return button so clicking either control can never target an
  // unregistered main key; reverse-order disposal also tears down navigation
  // before removing the panel. Older hosts without sidebar.panellist keep the
  // existing card, floater, and right-tab behavior with no sidebar entry.
  ctx.slots.inject('main', () => {
    const disposePanel = ctx.slots.register({
      name: 'main',
      key: CONSOLE_PANEL_ID,
      locale: AGENT_TEAMS_LOCALE_NAMESPACE,
      inject: (): TeamConsoleInjected => ({
        state: consoleState,
        openMember: openConsoleMember,
        openMemberInSidebar,
        modelDirectories: ctx.modelDirectories,
        remote: remoteClient(),
        navigation: consoleNavigation,
        settingsForm: () => autoAssignForm.current,
      }),
    }, TeamConsole)
    const disposeEntry = ctx.slots.inject('sidebar.panellist', () => {
      const disposeNav = ctx.slots.register({
        name: 'sidebar.panellist',
        id: CONSOLE_PANEL_ID,
        order: 20,
        label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('console.navLabel'),
      }, ConsolePanelIcon)
      const disposeReturn = ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'agent-teams-console-return',
        order: 51,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
        inject: (): ConsoleReturnInjected => ({
          navigation: consoleNavigation,
          state: consoleState,
          openConsole,
        }),
      }, ConsoleReturnButton))
      return [disposeNav, disposeReturn]
    })
    return [disposePanel, disposeEntry]
  })

  // The host command is only the slash-menu/admission surface. Its input is
  // replayed as the visible user message, so the generic result row would be
  // a duplicate placed before that message by command lifecycle ordering.
  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
    name: 'conversation.chat.commandview',
    key: 'agent-teams',
  }, HiddenAgentTeamsCommand))

  ctx.uiConversation.events.register(agentTeamsCardDefinition)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'agent-teams',
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    inject: (): AgentTeamsCardInjected => ({
      openMember, workspaceBridge: bridge,
    }),
  }, AgentTeamsCard))

  // Additive Harness 0.2.2+ & 0.2.3-alpha.4 surfaces: registered strictly
  // behind optional slot/service guards so 0.2.1-rc.2 and 0.2.2-rc.5 hosts
  // ignore any seam they do not declare.
  const dynamicSlots = ctx.slots as unknown as {
    inject(name: string, setup: () => unknown): () => void
    register(spec: Record<string, unknown>, component: unknown): () => void
  }

  // Above-composer control dock (0.2.2+ & 0.2.3+): Pause / Switch Models / Resume / Staged review.
  dynamicSlots.inject('conversation.input.dock', () => dynamicSlots.register({
    name: 'conversation.input.dock',
    id: 'agent-teams-dock',
    order: 15,
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ({ sessionId, t }: { sessionId: string; t: PropsLocale<'agentTeams'>['t'] }) => (
    <TeamInputDock sessionId={sessionId} remote={remoteClient()} t={t} />
  )))

  // Composer toolbar AgentTeams launcher with dismissible cost notice (0.2.2+ & 0.2.3+).
  dynamicSlots.inject('conversation.input.left', () => dynamicSlots.register({
    name: 'conversation.input.left',
    id: 'agent-teams-toggle',
    order: 40,
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ({ t }: PropsLocale<'agentTeams'>) => (
    <AgentTeamsComposerToggle t={t} />
  )))

  // Left sidebar Console active-team badge (0.2.3-alpha.1+).
  dynamicSlots.inject('sidebar.panellist.trailing', () => dynamicSlots.register({
    name: 'sidebar.panellist.trailing',
    id: CONSOLE_PANEL_ID,
  }, () => <ConsoleNavBadge state={consoleState} />))

  // Captain session row team indicator & hover summary (0.2.2-rc.5+ & 0.2.3+).
  dynamicSlots.inject('sidebar.session.row.trailing', () => dynamicSlots.register({
    name: 'sidebar.session.row.trailing',
    id: 'agent-teams-row',
    order: 20,
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ({ sessionId, t }: { sessionId: string; t: PropsLocale<'agentTeams'>['t'] }) => (
    <SessionRowTeamBadge sessionId={sessionId} consoleState={consoleState} t={t} />
  )))
  dynamicSlots.inject('sidebar.session.row.hover', () => dynamicSlots.register({
    name: 'sidebar.session.row.hover',
    id: 'agent-teams-row-hover',
    order: 20,
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ({ sessionId, t }: { sessionId: string; t: PropsLocale<'agentTeams'>['t'] }) => (
    <SessionRowTeamHover sessionId={sessionId} consoleState={consoleState} t={t} />
  )))

  // DSH 0.2.3-alpha.4 Session Panel & Session Island (PR #9408).
  const optionalInject = ctx.inject as unknown as (
    deps: readonly string[],
    setup: (scope: ClientContext & {
      sessionActivities?: { registerSource(source: ReturnType<typeof createTeamSessionActivitySource>): () => void }
    }) => void,
  ) => void
  optionalInject.call(ctx, ['sessionActivities'], (panelCtx) => {
    const tPanel = panelCtx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)
    if (panelCtx.sessionActivities !== undefined) {
      panelCtx.effect(
        () => panelCtx.sessionActivities!.registerSource(createTeamSessionActivitySource(() => tPanel('sessionPanel.title'))),
        'agent-teams: session island activity source',
      )
    }
  })
  dynamicSlots.inject('conversation.session.panel.activity.icon', () => dynamicSlots.register({
    name: 'conversation.session.panel.activity.icon',
    key: 'agent-teams',
  }, TeamActivityIcon))
  dynamicSlots.inject('conversation.session.panel.section', () => dynamicSlots.register({
    name: 'conversation.session.panel.section',
    id: 'agent-teams',
    order: 260,
    label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('sessionPanel.title'),
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ({ sessionId, dismissOverlay, t }: { sessionId: string; dismissOverlay?: () => void; t: PropsLocale<'agentTeams'>['t'] }) => (
    <SessionPanelTeamSection
      sessionId={sessionId}
      dismissOverlay={dismissOverlay}
      openWorkspace={() => { bridge.getSnapshot()?.openTab(TEAM_TAB_KIND) }}
      t={t}
    />
  )))
  dynamicSlots.inject('conversation.session.panel.section.actions', () => dynamicSlots.register({
    name: 'conversation.session.panel.section.actions',
    key: 'agent-teams',
  }, ({ sessionId }: { sessionId: string }) => (
    <SessionPanelTeamActions sessionId={sessionId} />
  )))

  // Model-pool auto-assignment settings live on the Plugins page's per-row
  // configuration seat for this bundle's `agent-teams` row. The owner passes the
  // Host config form for that entry; the page edits the volatile
  // `modelAutoAssign` block and writes it back live (no remount).
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config',
    key: `${AGENT_TEAMS_PACKAGE}#${AGENT_TEAMS_ROW_ID}`,
    locale: AGENT_TEAMS_LOCALE_NAMESPACE,
  }, ModelAutoAssignSettings))

  // A dedicated Settings section so the page is one click from Settings, not
  // buried behind Plugins → bundle → row. It reads the same Host config form
  // through the shared `configForms` service (the settings domain base); the
  // optional service scope keeps a composition without the settings plugin
  // free of this seat.
  ctx.inject(['configForms'], (settingsCtx) => {
    const form = settingsCtx.configForms.get<Record<string, unknown>>(AGENT_TEAMS_ROW_ID)
    autoAssignForm.current = form
    settingsCtx.slots.inject('settings.section', () => settingsCtx.slots.register({
      name: 'settings.section',
      id: 'agent-teams-auto-assign',
      order: 60,
      locale: AGENT_TEAMS_LOCALE_NAMESPACE,
      label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('settings.autoAssign.navLabel'),
      inject: () => ({ form }),
    }, AutoAssignSettingsSection))
  })
}
