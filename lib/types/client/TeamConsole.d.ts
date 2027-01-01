/** Global interactive AgentTeams console registered as a main panel. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { ModelDirectoryResolver } from '@deepseek-ai/dsh-client-ui-model-selection/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ConsoleReturnTarget, ConsoleReturnTargetStore } from './session-navigation.ts';
import type { TeamConsoleStore } from './team-console-state.ts';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
/** Main-panel key used by the workspace and member return action. */
export declare const CONSOLE_PANEL_ID = "agent-teams-console";
export interface TeamConsoleInjected {
    readonly state: TeamConsoleStore;
    readonly openMember: (parentId: SessionId, childId: SessionId, teamKey: string) => void;
    readonly openMemberInSidebar?: (parentId: SessionId, childId: SessionId) => void;
    readonly modelDirectories?: ModelDirectoryResolver;
    readonly remote?: unknown;
    readonly navigation: ConsoleReturnTargetStore;
    /** Leave the console for the conversation; returns true when the layout accepted the switch. */
    readonly showConversation?: () => boolean;
    /** Host session list used only to resolve the current session for global search. */
    readonly sessionsList?: ObservableSnapshot<SessionListState>;
    /** Active host locale id (reactive). */
    readonly readLocale?: () => string;
    /** Subscription to host locale changes. */
    readonly subscribeLocale?: (listener: () => void) => () => void;
}
export type TeamConsoleProps = PropsRuntime<'main'> & PropsLocale<'agentTeams'> & TeamConsoleInjected;
/**
 * The console view. Polling is owned by this mounted panel only: it starts
 * while the main key is selected and the document is visible, and every
 * controller is stopped on cleanup, panel switch, or unmount.
 */
export declare function TeamConsole({ state, openMember, openMemberInSidebar, modelDirectories, remote, navigation, showConversation, usePanelInfo, t, sessionsList, readLocale, subscribeLocale }: TeamConsoleProps): import("react").JSX.Element;
export interface ConsoleReturnInjected {
    readonly navigation: ConsoleReturnTargetStore;
    /** Console store whose selected team is restored upon return. */
    readonly state: Pick<TeamConsoleStore, 'getSnapshot' | 'setWorkspaceFilter' | 'selectTeam'>;
    /** Returns true when the main panel accepted the selection. */
    readonly openConsole: (panelId: string) => boolean;
}
/** Execute a return-to-console action: switch panel, restore team selection, and clear memory. */
export declare function restoreConsoleTarget(target: ConsoleReturnTarget, deps: {
    readonly state: Pick<TeamConsoleStore, 'getSnapshot' | 'setWorkspaceFilter' | 'selectTeam'>;
    readonly openConsole: (panelId: string) => boolean;
    readonly clear: () => void;
}): boolean;
/** Header action shown only on the member transcript opened from the console. */
export declare function ConsoleReturnButton({ sessionId, navigation, state, openConsole, t }: PropsRuntime<'conversation.session.header.actions'> & PropsLocale<'agentTeams'> & ConsoleReturnInjected): import("react").JSX.Element | null;
