import type { AgentTeamsTranslate } from './locales.ts';
export interface TaskGraphInsightsProps {
    readonly tasks: readonly {
        readonly id: string;
        readonly subject: string;
        readonly state: string;
        readonly status?: string;
        readonly assignee: string;
        readonly model?: string;
        readonly dependencies: readonly string[];
    }[];
    readonly t: AgentTeamsTranslate;
}
export declare function TaskGraphInsights({ tasks, t }: TaskGraphInsightsProps): import("react").JSX.Element | null;
