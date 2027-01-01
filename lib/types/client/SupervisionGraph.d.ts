import type { SupervisionSnapshot, SupervisionTask } from './supervision-api.ts';
import type { TaskGraphAnalysis } from './team-graph.ts';
import type { SupervisionTranslate } from './supervision-locales.ts';
export interface SupervisionGraphProps {
    readonly snapshot: SupervisionSnapshot;
    readonly tasks: readonly SupervisionTask[];
    readonly analysis: TaskGraphAnalysis;
    readonly locale: string;
    readonly tr: SupervisionTranslate;
    readonly selectedTaskId?: string;
    readonly onSelectTask: (taskId: string, trigger?: HTMLElement) => void;
    readonly onAddTask: (trigger: HTMLElement) => void;
    readonly actionsDisabled?: boolean;
}
export declare function SupervisionGraph({ snapshot, tasks, analysis, locale, tr, selectedTaskId, onSelectTask, onAddTask, actionsDisabled }: SupervisionGraphProps): import("react").JSX.Element;
