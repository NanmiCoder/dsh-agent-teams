import { jsx as _jsx } from "react/jsx-runtime";
import { ActivitySurface, WorkspaceActivity, createWorkspaceBridge, TEAM_TAB_ID, TEAM_TAB_KIND } from "./WorkspaceActivity.js";
import { TeamChatEntry, TeamTurnCard } from "./TeamChatEntry.js";
import { AgentTeamsComposerToggle } from "./TeamDockAndEntry.js";
import { AgentTeamsTemplateButton, bindTemplateHostLocale } from "./TeamTemplatePicker.js";
import { IconTeamsConsole } from "./icons.js";
import { createWorkspaceState } from "./workspace-state.js";
import { AgentTeamsCard } from "./AgentTeamsCard.js";
import { agentTeamsCardDefinition } from "./agent-teams-card-definition.js";
import { ConsoleReturnButton, TeamConsole, CONSOLE_PANEL_ID } from "./TeamConsole.js";
import { createTeamConsoleState } from "./team-console-state.js";
import { createConsoleReturnTarget, openMemberFromConsole } from "./session-navigation.js";
import { createTeamSessionActivitySource, SessionPanelTeamActions, SessionPanelTeamSection, TeamActivityIcon, } from "./TeamSessionPanel.js";
import { AGENT_TEAMS_LOCALE_NAMESPACE, en, zh, } from "./locales.js";
import { vi } from "./locale-vi.js";
import { openAgentTeamMember } from "./session-navigation.js";
/** Required services: conversation nodes, slots, sessions navigation, and locale. */
export const inject = ['uiConversation', 'slots', 'sessions', 'locale', 'modelDirectories', 'layout'];
const useLegacyPanelInfo = select => select({ activePanelId: null });
/** The replayed user message is the canonical transcript entry. */
function HiddenAgentTeamsCommand() {
    return null;
}
function installLegacyStyles(ctx) {
    if (typeof document === 'undefined' || typeof __agentTeamsStylesheets === 'undefined')
        return;
    const modules = ctx.get('modules');
    if (typeof modules?.activeRecords === 'function')
        return;
    ctx.effect(() => {
        const tags = Object.entries(__agentTeamsStylesheets).map(([path, sheet]) => {
            const tag = document.createElement('style');
            tag.dataset.plugin = '@nanmicoder/dsh-agent-teams';
            tag.dataset.pluginCss = path;
            tag.textContent = sheet.text();
            document.head.appendChild(tag);
            return tag;
        });
        return () => { for (const tag of tags)
            tag.remove(); };
    }, 'agent-teams: legacy client styles');
}
/** Register conversation cards, the team workspace and the legacy overlay. */
export function apply(ctx) {
    installLegacyStyles(ctx);
    const bridge = createWorkspaceBridge();
    const state = createWorkspaceState();
    const consoleState = createTeamConsoleState();
    const consoleNavigation = createConsoleReturnTarget();
    ctx.effect(() => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, { zh, en }), 'agent-teams: dictionaries');
    ctx.effect(() => ctx.locale.register(AGENT_TEAMS_LOCALE_NAMESPACE, 'vi', vi), 'agent-teams: vietnamese dictionary');
    ctx.effect(() => typeof ctx.locale.addLanguage === 'function'
        ? ctx.locale.addLanguage({ id: 'vi', label: 'Tiếng Việt', fallback: 'en' })
        : () => { }, 'agent-teams: vietnamese language');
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
    const showConversation = () => {
        try {
            if (typeof ctx.layout.selectPanel !== 'function')
                return false;
            // `null` is the layout's conversation selection (not a missing panel).
            ctx.layout.selectPanel(null);
            return true;
        }
        catch (error) {
            console.warn(`agent-teams: failed to return to conversation: ${String(error)}`);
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
                    openConsole: () => openConsole(CONSOLE_PANEL_ID),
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
    bindTemplateHostLocale(() => ctx.locale.getSnapshot().active, (listener) => ctx.locale.subscribe(listener));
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
            inject: () => ({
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
        }, TeamConsole);
        const disposeEntry = ctx.slots.inject('sidebar.panellist', () => {
            const disposeNav = ctx.slots.register({
                name: 'sidebar.panellist',
                id: CONSOLE_PANEL_ID,
                order: 20,
                label: () => ctx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE)('console.navLabel'),
            }, ConsolePanelIcon);
            const disposeToggle = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
                name: 'conversation.input.left',
                id: 'agent-teams-toggle',
                order: 40,
                locale: AGENT_TEAMS_LOCALE_NAMESPACE,
            }, ({ t }) => (_jsx(AgentTeamsComposerToggle, { t: t }))));
            const disposeTemplates = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
                name: 'conversation.input.left',
                id: 'agent-teams-templates',
                order: 41,
                locale: AGENT_TEAMS_LOCALE_NAMESPACE,
            }, ({ t, inputActions }) => (_jsx(AgentTeamsTemplateButton, { t: t, inputActions: inputActions }))));
            return [disposeNav, disposeToggle, disposeTemplates];
        });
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
        return [disposePanel, disposeEntry, disposeReturn];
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
    // Session panel slots and activity service are optional on older clients.
    const dynamicSlots = ctx.slots;
    const optionalInject = ctx.inject;
    optionalInject.call(ctx, ['sessionPanelActivities'], (panelCtx) => {
        const t = panelCtx.locale.bind(AGENT_TEAMS_LOCALE_NAMESPACE);
        panelCtx.effect(() => panelCtx.sessionPanelActivities.register(createTeamSessionActivitySource(() => t('sessionPanel.title'))), 'agent-teams: session island activity source');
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
