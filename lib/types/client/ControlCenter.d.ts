import type { AgentTeamsTranslate } from './locales.ts';
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface ControlCenterPanelProps {
    readonly sessionId: string;
    readonly teamId: string;
    readonly active: boolean;
    readonly t: AgentTeamsTranslate;
    readonly fetchImpl?: FetchLike;
    readonly pollMs?: number;
    /** Injection seam used by deterministic intent-id tests. */
    readonly requestIdFactory?: () => string;
}
export declare function ControlCenterPanel({ sessionId, teamId, active, t, fetchImpl, pollMs, requestIdFactory }: ControlCenterPanelProps): import("react").JSX.Element | null;
export {};
