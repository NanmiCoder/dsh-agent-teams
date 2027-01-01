import { type ReportDocument, type ReportRunInput, type RunReport, type RunReportComparison, type TeamScorecardsReport } from './team-reports.ts';
import type { UsageReport } from './usage-budget-ledger.ts';
import type { TeamState } from './types.ts';
export type ReportFormat = 'json' | 'view' | 'markdown' | 'export';
export declare const REPORT_FORMATS: readonly ReportFormat[];
export interface ReportDigest {
    algorithm: 'sha256';
    value: string;
}
export declare class ReportRuntimeError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, status: number, message: string);
}
export interface RecordedReportOptions {
    now?: number | (() => number);
    usageReport?: UsageReport;
    branch?: string;
}
export interface RecordedReportResult {
    report: RunReport;
    serialized: string;
    digest: ReportDigest;
    lifecycleState: 'live' | 'archived' | 'trash';
}
export declare function sha256Hex(text: string): string;
/** Map one recorded TeamState to engine input without leaking unrecorded fields. */
export declare function recordedReportInput(team: TeamState, options?: RecordedReportOptions): ReportRunInput;
/** Adapt one durable workspace usage report to the engine's per-team request ledger. */
export declare function recordedUsageInput(usage: UsageReport | undefined, teamId: string): NonNullable<ReportRunInput['usage']> | undefined;
/** Build a read-only report from live, archived or trashed recorded state. */
export declare function buildRecordedRunReport(stateRoot: string, teamId: string, options?: RecordedReportOptions): Promise<RecordedReportResult>;
export declare function buildRecordedComparison(stateRoot: string, baselineTeamId: string, candidateTeamId: string, options?: RecordedReportOptions & {
    baselineLabel?: string;
    candidateLabel?: string;
}): Promise<{
    comparison: RunReportComparison;
    serialized: string;
    digest: ReportDigest;
    baseline: RecordedReportResult;
    candidate: RecordedReportResult;
}>;
export declare function buildRecordedScorecards(stateRoot: string, teamIds: readonly string[], options?: RecordedReportOptions & {
    minSamples?: number;
}): Promise<{
    scorecards: TeamScorecardsReport;
    serialized: string;
    digest: ReportDigest;
    reports: RecordedReportResult[];
}>;
export interface RenderedReportPayload {
    format: ReportFormat;
    kind: ReportDocument['schema'];
    digest: ReportDigest;
    generatedAtMs: number;
    report?: unknown;
    view?: unknown;
    markdown?: string;
    exports?: {
        json: string;
        markdown: string;
        pdf: {
            producedByEngine: false;
            note: string;
        };
        digest: ReportDigest;
    };
    pdf: {
        producedByEngine: false;
        note: string;
    };
}
/** Deterministic renderings of an already-built report document. PDF is only a descriptor: no PDF exporter exists in the engine. */
export declare function renderReport(document: ReportDocument, format?: ReportFormat): RenderedReportPayload;
