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
import { AgentTeamsComposerToggle } from './TeamDockAndEntry.tsx'
import { AgentTeamsTemplateButton, bindTemplateHostLocale } from './TeamTemplatePicker.tsx'
import type { ComposerDraftActions } from './composer-draft.ts'
import { IconTeamsConsole } from './icons.tsx'
import { createWorkspaceState } from './workspace-state.ts'
import { AgentTeamsCard, type AgentTeamsCardInjected } from './AgentTeamsCard.tsx'
import { agentTeamsCardDefinition } from './agent-teams-card-definition.ts'
import { ConsoleReturnButton, TeamConsole, CONSOLE_PANEL_ID, type ConsoleReturnInjected, type TeamConsoleInjected } from './TeamConsole.tsx'
import { createTeamConsoleState } from './team-console-state.ts'
import { createConsoleReturnTarget, openMemberFromConsole } from './session-navigation.ts'
import {
  createTeamSessionActivitySource,
  SessionPanelTeamActions,
  SessionPanelTeamSection,
  TeamActivityIcon,
} from './TeamSessionPanel.tsx'
import {
  AGENT_TEAMS_LOCALE_NAMESPACE, en, zh, type AgentTeamsLocaleKey,
} from './locales.ts'
import { vi } from './locale-vi.ts'
import { openAgentTeamMember, type AgentTeamsLayoutNavigator, type AgentTeamsWorkspaceNavigator } from './session-navigation.ts'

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

// Bound once by the client bundle. Harness 0.2.3-alpha.1+ installs these descriptors
// into the presentation document and owns their disposal and replacement.
declare const __agentTeamsStylesheets: Record<string, { text(): string }>

function installLegacyStyles(ctx: ClientContext): void {
  if (typeof document === 'undefined' || typeof __agentTeamsStylesheets === 'undefined') return
  const modules = ctx.get('modules' as never) as { activeRecords?: unknown } | undefined
  if (typeof modules?.activeRecords === 'function') return
  ctx.effect(() => {
    const tags = Object.entries(__agentTeamsStylesheets).map(([path, sheet]) => {
      const tag = document.createElement('style')
      tag.dataset.plugin = '@nanmicoder/dsh-agent-teams'
      tag.dataset.pluginCss = path
      tag.textContent = sheet.text()
      document.head.appendChild(tag)
      return tag
    })
    return () => { for (const tag of tags) tag.remove() }
  }, 'agent-teams: legacy client styles')
}

/** Register conversation cards, the team workspace and the legacy overlay. */
export function apply(ctx: ClientContext): void {
  installLegacyStyles(ctx)
  const bridge = createWorkspaceBridge()
  const state = createWorkspaceState()
  const consoleState = createTeamConsoleState()
  const consoleNavigation = createConsoleReturnTarget()
  ctx.effect(
    () => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, { zh, en }),
    'agent-teams: dictionaries',
  )
  ctx.effect(
    () => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, 'vi', vi),
    'agent-teams: vietnamese dictionary',
  )
  ctx.effect(
    () => typeof ctx.locale.addLanguage === 'function'
      ? ctx.locale.addLanguage({ id: 'vi', label: 'Tiếng Việt', fallback: 'en' })
      : () => {},
    'agent-teams: vietnamese language',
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
  const showConversation = (): boolean => {
    try {
      if (typeof ctx.layout.selectPanel !== 'function') return false
      // `null` is the layout's conversation selection (not a missing panel).
      ctx.layout.selectPanel(null)
      return true
    } catch (error: unknown) {
      console.warn(`agent-teams: failed to return to conversation: ${String(error)}`)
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
          openConsole: () => openConsole(CONSOLE_PANEL_ID),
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

  bindTemplateHostLocale(() => ctx.locale.getSnapshot().active, (listener) => ctx.locale.subscribe(listener))

  // Global console. Register the main panel before exposing the sidebar entry,
  // composer launcher and return button so a control can never target an
  // unregistered key. The fixed sidebar entry keeps the console reachable
  // even when the current session has no team yet (restores upstream #400,
  // #398 after 0.1.34 removed the only discoverable launchers).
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
        showConversation,
        sessionsList: ctx.sessions.list,
        readLocale: () => ctx.locale.getSnapshot().active,
        subscribeLocale: (listener) => ctx.locale.subscribe(listener),
      }),
    }, TeamConsole)
    const disposeEntry = ctx.slots.inject('sidebar.panellist', () => {
      const disposeNav = ctx.slots.register({
        name: 'sidebar.panellist',
        id: CONSOLE_PANEL_ID,
        order: 20,
        label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('console.navLabel'),
      }, ConsolePanelIcon)
      const disposeToggle = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'agent-teams-toggle',
        order: 40,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
      }, ({ t }: PropsLocale<'agentTeams'>) => (
        <AgentTeamsComposerToggle t={t} />
      )))
      const disposeTemplates = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'agent-teams-templates',
        order: 41,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
      }, ({ t, inputActions }: PropsLocale<'agentTeams'> & { readonly inputActions?: ComposerDraftActions }) => (
        <AgentTeamsTemplateButton t={t} inputActions={inputActions} />
      )))
      return [disposeNav, disposeToggle, disposeTemplates]
    })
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
    return [disposePanel, disposeEntry, disposeReturn]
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

  // Session panel slots and activity service are optional on older clients.
  const dynamicSlots = ctx.slots as unknown as {
    inject(name: string, setup: () => unknown): () => void
    register(spec: Record<string, unknown>, component: unknown): () => void
  }

  const optionalInject = ctx.inject as unknown as (
    deps: readonly string[],
    setup: (scope: ClientContext & {
      sessionPanelActivities: { register(source: ReturnType<typeof createTeamSessionActivitySource>): () => void }
    }) => void,
  ) => void
  optionalInject.call(ctx, ['sessionPanelActivities'], (panelCtx) => {
    const t = panelCtx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)
    panelCtx.effect(
      () => panelCtx.sessionPanelActivities.register(createTeamSessionActivitySource(() => t('sessionPanel.title'))),
      'agent-teams: session island activity source',
    )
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
}
