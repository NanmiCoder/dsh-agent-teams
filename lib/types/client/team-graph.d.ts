/**
 * Pure dependency graph analysis for the activity surface.
 *
 * The DAG itself is rendered elsewhere; this module supplies a deterministic
 * critical path and the blocker chains behind every task so the same facts can
 * be read as a table or with a screen reader.
 */
export interface TaskGraphInput {
    id: string;
    subject: string;
    state: string;
    status?: string;
    dependencies?: readonly string[];
    assignee?: string;
    model?: string;
}
export interface TaskGraphNode {
    id: string;
    subject: string;
    state: string;
    assignee: string | null;
    model: string | null;
    dependencies: string[];
    /** For unfinished tasks only: direct dependencies that have not completed, are unknown, or failed. */
    blockers: string[];
    /** For unfinished tasks only: leaf causes of the blockers above (failed/unknown/running with no deeper cause). */
    rootBlockers: string[];
    /** Tasks that directly wait on this task. */
    unblocks: string[];
    onCriticalPath: boolean;
    criticalOrder: number | null;
    inCycle: boolean;
}
export interface TaskGraphAnalysis {
    nodes: TaskGraphNode[];
    byId: Record<string, TaskGraphNode>;
    criticalPath: string[];
    criticalEdges: {
        from: string;
        to: string;
    }[];
    missingDependencies: string[];
    cycleIds: string[];
}
export declare function isTerminalTaskState(state: string): boolean;
export declare function analyzeTaskGraph(input: readonly TaskGraphInput[]): TaskGraphAnalysis;
/** Human-readable "A → B → C" using task subjects; falls back to the id. */
export declare function criticalPathLabel(analysis: TaskGraphAnalysis, separator?: string): string;
/** Flatten one task row for an equivalent accessible list/table. */
export interface TaskGraphTableRow {
    id: string;
    subject: string;
    state: string;
    assignee: string;
    blockers: string;
    rootBlockers: string;
    unblocks: string;
    criticalOrder: number | null;
    inCycle: boolean;
}
export declare function taskGraphTableRows(analysis: TaskGraphAnalysis): TaskGraphTableRow[];
