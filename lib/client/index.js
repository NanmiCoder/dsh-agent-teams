import { jsx as _jsx } from "react/jsx-runtime";
import { ActivitySurface, WorkspaceActivity, createWorkspaceBridge, TEAM_TAB_ID, TEAM_TAB_KIND } from "./WorkspaceActivity.js";
import { TeamChatEntry, TeamTurnCard } from "./TeamChatEntry.js";
import { createWorkspaceState } from "./workspace-state.js";
import { AgentTeamsCard } from "./AgentTeamsCard.js";
import { agentTeamsCardDefinition } from "./agent-teams-card-definition.js";
import { ConsoleReturnButton, TeamConsole, CONSOLE_PANEL_ID } from "./TeamConsole.js";
import { createTeamConsoleState } from "./team-console-state.js";
import { createConsoleReturnTarget, openMemberFromConsole } from "./session-navigation.js";
import { AgentTeamsComposerToggle, ConsoleNavBadge, createTeamSessionActivitySource, SessionPanelTeamActions, SessionPanelTeamSection, SessionRowTeamBadge, SessionRowTeamHover, TeamActivityIcon, TeamInputDock, } from "./TeamDockAndEntry.js";
import { IconTeamsConsole } from "./icons.js";
import { AGENT_TEAMS_LOCALE_NAMESPACE, en, zh, } from "./locales.js";
import { openAgentTeamMember } from "./session-navigation.js";
/** Required services: conversation nodes, slots, sessions navigation, and locale. */
export const inject = ['uiConversation', 'slots', 'sessions', 'locale', 'modelDirectories', 'layout'];
const useLegacyPanelInfo = select => select({ activePanelId: null });
/** The replayed user message is the canonical transcript entry. */
function HiddenAgentTeamsCommand() {
    return null;
}
/**
 * Register the activity monitor in the shell's additive overlay and the
 * in-conversation team card. The card's activity button re-opens a folded
 * monitor via a window event — the recovery path for an old session.
 */
export function apply(ctx) {
    const bridge = createWorkspaceBridge();
    const state = createWorkspaceState();
    const consoleState = createTeamConsoleState();
    const consoleNavigation = createConsoleReturnTarget();
    ctx.effect(() => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, { zh, en }), 'agent-teams: dictionaries');
    const openMemberRequest = (parentId, childId) => (openAgentTeamMember(ctx.sessions, parentId, childId, ctx.layout, ctx.get('uiWorkspace')).catch((error) => {
        console.warn(`agent-teams: failed to open member transcript ${childId}: ${String(error)}`);
        return 'failed';
    }));
    const openMember = (parentId, childId) => {
        void openMemberRequest(parentId, childId);
    };
    const openMemberInSidebar = (parentId, childId) => {
        const sidebar = bridge.getSnapshot();
        if (typeof sidebar?.openResource === 'function') {
            try {
                const address = `dsh-resource://subagentchat/session/${encodeURIComponent(childId)}?parent=${encodeURIComponent(parentId)}&mode=continuable`;
                sidebar.openResource(address, { kind: 'subagentchat', preferNewPane: true });
                return;
            }
            catch { /* fall through to main navigation */ }
        }
        openMember(parentId, childId);
    };
    const remoteClient = () => ctx.get('remote');
    const openConsole = (panelId) => {
        try {
            if (typeof ctx.layout.selectPanel !== 'function')
                return false;
            ctx.layout.selectPanel(panelId);
            return true;
        }
        catch (error) {
            console.warn(`agent-teams: failed to open console panel ${panelId}: ${String(error)}`);
            return false;
        }
    };
    const openConsoleMember = (parentId, childId, teamKey) => {
        // Remember the exact console page before navigation replaces the main panel.
        void openMemberFromConsole(consoleNavigation, { panelId: CONSOLE_PANEL_ID, teamKey, memberSessionId: childId }, () => openMemberRequest(parentId, childId));
    };
    const ConsolePanelIcon = ({ size, active }) => (_jsx(IconTeamsConsole, { size: size, active: active }));
    const Panel = ({ t, usePanelInfo }) => {
        // A host's standard hook set is fixed for this mounted plugin instance.
        const usePanel = usePanelInfo ?? useLegacyPanelInfo;
        const conversationVisible = usePanel(panel => panel.activePanelId === null);
        return (_jsx(ActivitySurface, { bridge: bridge, state: state, conversationVisible: conversationVisible, sessionsList: ctx.sessions.list, modelDirectories: ctx.modelDirectories, openMember: openMember, t: t }));
    };
    // Optional service scope keeps legacy hosts working and removes every native
    // contribution when the host provider disappears (including HMR).
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], (native) => {
        const t = native.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE);
        native.effect(() => native.sidebarRightTabs.register({
            id: TEAM_TAB_ID, kind: TEAM_TAB_KIND,
            title: () => t('workspace.title'),
        }));
        native.slots.inject('conversation.session.header.actions', () => native.slots.register({
            name: 'conversation.session.header.actions', id: 'agent-teams-entry', order: 50,
            locale: AGENT_TEAMS_LOCALE_NAMESPACE,
        }, TeamChatEntry));
        native.slots.inject('conversation.chat.turnTail', () => native.slots.register({
            name: 'conversation.chat.turnTail', id: 'agent-teams-summary', order: 50,
            locale: AGENT_TEAMS_LOCALE_NAMESPACE,
            inject: () => ({ openMember }),
        }, TeamTurnCard));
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
            }, WorkspaceActivity);
            bridge.set(native.sidebarRight);
            return () => { bridge.set(undefined); dispose(); };
        });
    });
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'agent-teams-activity',
        order: 80,
        label: 'AgentTeams activity',
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, Panel));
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
            inject: () => ({
                state: consoleState,
                openMember: openConsoleMember,
                openMemberInSidebar,
                modelDirectories: ctx.modelDirectories,
                remote: remoteClient(),
                navigation: consoleNavigation,
            }),
        }, TeamConsole);
        const disposeEntry = ctx.slots.inject('sidebar.panellist', () => {
            const disposeNav = ctx.slots.register({
                name: 'sidebar.panellist',
                id: CONSOLE_PANEL_ID,
                order: 20,
                label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('console.navLabel'),
            }, ConsolePanelIcon);
            const disposeReturn = ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
                name: 'conversation.session.header.actions',
                id: 'agent-teams-console-return',
                order: 51,
                locale: AGENT_TEAMS_LOCALE_NAMESPACE,
                inject: () => ({
                    navigation: consoleNavigation,
                    state: consoleState,
                    openConsole,
                }),
            }, ConsoleReturnButton));
            return [disposeNav, disposeReturn];
        });
        return [disposePanel, disposeEntry];
    });
    // The host command is only the slash-menu/admission surface. Its input is
    // replayed as the visible user message, so the generic result row would be
    // a duplicate placed before that message by command lifecycle ordering.
    ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
        name: 'conversation.chat.commandview',
        key: 'agent-teams',
    }, HiddenAgentTeamsCommand));
    ctx.uiConversation.events.register(agentTeamsCardDefinition);
    ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
        name: 'conversation.chat.node',
        key: 'agent-teams',
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
        inject: () => ({
            openMember, workspaceBridge: bridge,
        }),
    }, AgentTeamsCard));
    // Additive Harness 0.2.2+ & 0.2.3-alpha.4 surfaces: registered strictly
    // behind optional slot/service guards so 0.2.1-rc.2 and 0.2.2-rc.5 hosts
    // ignore any seam they do not declare.
    const dynamicSlots = ctx.slots;
    // Above-composer control dock (0.2.2+ & 0.2.3+): Pause / Switch Models / Resume / Staged review.
    dynamicSlots.inject('conversation.input.dock', () => dynamicSlots.register({
        name: 'conversation.input.dock',
        id: 'agent-teams-dock',
        order: 15,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, ({ sessionId, t }) => (_jsx(TeamInputDock, { sessionId: sessionId, remote: remoteClient(), t: t }))));
    // Composer toolbar AgentTeams launcher with dismissible cost notice (0.2.2+ & 0.2.3+).
    dynamicSlots.inject('conversation.input.left', () => dynamicSlots.register({
        name: 'conversation.input.left',
        id: 'agent-teams-toggle',
        order: 40,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, ({ t }) => (_jsx(AgentTeamsComposerToggle, { t: t }))));
    // Left sidebar Console active-team badge (0.2.3-alpha.1+).
    dynamicSlots.inject('sidebar.panellist.trailing', () => dynamicSlots.register({
        name: 'sidebar.panellist.trailing',
        id: CONSOLE_PANEL_ID,
    }, () => _jsx(ConsoleNavBadge, { state: consoleState })));
    // Captain session row team indicator & hover summary (0.2.2-rc.5+ & 0.2.3+).
    dynamicSlots.inject('sidebar.session.row.trailing', () => dynamicSlots.register({
        name: 'sidebar.session.row.trailing',
        id: 'agent-teams-row',
        order: 20,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, ({ sessionId, t }) => (_jsx(SessionRowTeamBadge, { sessionId: sessionId, consoleState: consoleState, t: t }))));
    dynamicSlots.inject('sidebar.session.row.hover', () => dynamicSlots.register({
        name: 'sidebar.session.row.hover',
        id: 'agent-teams-row-hover',
        order: 20,
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, ({ sessionId, t }) => (_jsx(SessionRowTeamHover, { sessionId: sessionId, consoleState: consoleState, t: t }))));
    // DSH 0.2.3-alpha.4 Session Panel & Session Island (PR #9408).
    const optionalInject = ctx.inject;
    optionalInject.call(ctx, ['sessionActivities'], (panelCtx) => {
        const tPanel = panelCtx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE);
        if (panelCtx.sessionActivities !== undefined) {
            panelCtx.effect(() => panelCtx.sessionActivities.registerSource(createTeamSessionActivitySource(() => tPanel('sessionPanel.title'))), 'agent-teams: session island activity source');
        }
    });
    dynamicSlots.inject('conversation.session.panel.activity.icon', () => dynamicSlots.register({
        name: 'conversation.session.panel.activity.icon',
        key: 'agent-teams',
    }, TeamActivityIcon));
    dynamicSlots.inject('conversation.session.panel.section', () => dynamicSlots.register({
        name: 'conversation.session.panel.section',
        id: 'agent-teams',
        order: 260,
        label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('sessionPanel.title'),
        locale: AGENT_TEAMS_LOCALE_NAMESPACE,
    }, ({ sessionId, dismissOverlay, t }) => (_jsx(SessionPanelTeamSection, { sessionId: sessionId, dismissOverlay: dismissOverlay, openWorkspace: () => { bridge.getSnapshot()?.openTab(TEAM_TAB_KIND); }, t: t }))));
    dynamicSlots.inject('conversation.session.panel.section.actions', () => dynamicSlots.register({
        name: 'conversation.session.panel.section.actions',
        key: 'agent-teams',
    }, ({ sessionId }) => (_jsx(SessionPanelTeamActions, { sessionId: sessionId }))));
}
