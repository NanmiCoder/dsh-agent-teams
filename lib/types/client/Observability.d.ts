import type { ReactElement } from 'react';
import type { AgentTeamsTranslate } from './locales.ts';
export interface ObservabilityPanelProps {
    readonly teamId: string;
    readonly sessionId: string;
    /** True only while the team view is live (not historic/read-only); drives all polling. */
    readonly active: boolean;
    readonly memberOptions?: readonly string[];
    readonly taskOptions?: readonly string[];
    readonly t: AgentTeamsTranslate;
    /** Poll cadence override (tests). */
    readonly pollMs?: number;
    /** Fetch seam (tests / harness). Defaults to global fetch. */
    readonly fetchImpl?: typeof fetch;
}
export declare function ObservabilityPanel(props: ObservabilityPanelProps): ReactElement | null;
