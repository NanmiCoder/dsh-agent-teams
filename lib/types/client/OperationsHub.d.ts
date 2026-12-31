import type { ReactNode } from 'react';
import type { AgentTeamsTranslate } from './locales.ts';
import type { HubFetch } from './operations-hub-view.ts';
type TFn = AgentTeamsTranslate;
export interface OperationsHubPanelProps {
    readonly sessionId: string;
    readonly teamId: string;
    readonly active: boolean;
    readonly t: TFn;
    readonly fetchImpl?: HubFetch;
    readonly pollMs?: number;
}
export declare function OperationsHubPanel({ sessionId, teamId, active, t, fetchImpl, pollMs }: OperationsHubPanelProps): ReactNode;
export {};
