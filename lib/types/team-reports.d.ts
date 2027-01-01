export declare const RUN_REPORT_SCHEMA: "agent-teams-run-report";
export declare const RUN_COMPARISON_SCHEMA: "agent-teams-run-comparison";
export declare const TEAM_SCORECARDS_SCHEMA: "agent-teams-scorecards";
export declare const TEAM_REPORT_VIEW_SCHEMA: "agent-teams-report-view";
export declare const TEAM_REPORTS_VERSION: 1;
export declare const TEAM_REPORT_NOTICE = "Factual digest of recorded team state. Derived risks and next steps are suggestions only; the engine never changes a run.";
export declare const TEAM_REPORT_COMPARISON_NOTICE = "Observational comparison of two report snapshots. Differences are correlations, not causal attribution; inspect the underlying tasks and evidence before acting.";
export declare const TEAM_REPORT_COST_NOTICE = "Token counts are recorded accounting. USD amounts are rate-card estimates from explicit per-model rates supplied at report time, never billed amounts. Actual usage without adapter provenance is unverified manual accounting.";
export declare const TEAM_SCORECARD_NOTICE = "Advisory scorecards from recorded terminal task outcomes only. Small samples produce no recommendation. Recommendations are observational, not causal, never auto-applied and require human review.";
export declare const TEAM_SCORECARD_MIN_SAMPLES = 5;
export declare const TEAM_SCORECARD_THRESHOLDS: Readonly<{
    lowCompletionRate: 0.75;
    highRetryRate: 0.25;
}>;
export declare const TEAM_REPORT_LIMITS: Readonly<{
    maxMembers: 100;
    maxTasks: 200;
    maxArtifacts: 100;
    maxCommits: 100;
    maxChangedPaths: 100;
    maxRisks: 100;
    maxNextSteps: 100;
    maxDependenciesShown: 16;
    maxScorecardRuns: 500;
    maxCohortsPerDimension: 100;
    rawTextHardLimit: 16384;
    maxTaskSubject: 160;
    maxObjective: 500;
    maxLabel: 120;
    maxId: 80;
    maxModel: 120;
    maxPath: 240;
    maxRateScale: 100;
}>;
export type TeamReportErrorCode = 'invalid_input' | 'limit';
export declare class TeamReportError extends Error {
    readonly code: TeamReportErrorCode;
    readonly path?: string;
    constructor(code: TeamReportErrorCode, message: string, path?: string);
}
/** Redact recognizable secrets, collapse whitespace/control characters and bound length. */
export declare function sanitizeReportText(value: string, maxChars: number): string;
export type ReportTaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
export type ReportMemberStatus = 'idle' | 'working' | 'removed';
export type ReportTaskKind = 'requirements' | 'implementation' | 'verification' | 'review' | 'repair' | 'integration' | 'work';
export type ReportVerdict = 'pass' | 'needs_revision' | 'reject';
export type ReportRunStatus = 'staged' | 'halted' | 'active' | 'blocked' | 'ready' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'empty';
export type ReportSeverity = 'high' | 'medium' | 'low' | 'info';
export interface ReportTaskRef {
    readonly id: string;
    readonly subject: string;
    readonly status: ReportTaskStatus;
    readonly kind: ReportTaskKind | null;
    readonly assignee: string | null;
    readonly blocked: boolean;
    readonly blockingDependencies: readonly string[];
    readonly blockingDependencyCount: number;
    readonly attempts: number;
    readonly retryCount: number;
    readonly retryScheduled: boolean;
    readonly retried: boolean;
    readonly verdict: ReportVerdict | null;
    readonly unresolvedFindings: number;
    readonly changedFileCount: number;
    readonly createdAtMs: number;
    readonly updatedAtMs: number;
    readonly durationMs: number;
}
export interface ReportMemberFact {
    readonly name: string;
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly status: ReportMemberStatus;
    readonly joinedAtMs: number;
    readonly fallbackActive: boolean;
    readonly hasRecordedError: boolean;
    readonly stopping: boolean;
}
export interface ReportRisk {
    readonly code: string;
    readonly severity: ReportSeverity;
    readonly target: {
        readonly type: 'run' | 'task' | 'member';
        readonly id: string | null;
    };
    readonly message: string;
}
export interface ReportNextStep {
    readonly action: string;
    readonly priority: 'high' | 'normal' | 'low';
    readonly target: {
        readonly type: 'run' | 'task' | 'member' | 'usage';
        readonly id: string | null;
    };
    readonly message: string;
}
export interface ReportRetrySummary {
    readonly automaticScheduled: number;
    readonly extraAttempts: number;
    readonly tasksWithRetrySignals: number;
    readonly pendingScheduled: number;
}
export interface ReportCounts {
    readonly total: number;
    readonly pending: number;
    readonly claimed: number;
    readonly in_progress: number;
    readonly completed: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly blocked: number;
    readonly ready: number;
    readonly open: number;
}
export interface ReportTeamInput {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly createdAt: number;
    readonly phase?: 'staged' | 'running';
    readonly halted?: boolean;
    readonly haltedAt?: number;
    readonly escalated?: boolean;
    readonly profile?: {
        readonly name?: string;
    };
    readonly members?: readonly ReportMemberInput[];
    readonly tasks?: readonly ReportTaskInput[];
}
export interface ReportMemberInput {
    readonly name: string;
    readonly role?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly activeProvider?: string;
    readonly activeModel?: string;
    readonly status: 'idle' | 'working' | 'removed';
    readonly joinedAt: number;
    readonly fallbackActive?: boolean;
    readonly lastError?: string;
    readonly spawnError?: string;
    readonly stopping?: boolean;
}
export interface ReportFindingInput {
    readonly severity?: string;
    readonly resolved?: boolean;
}
export interface ReportTaskInput {
    readonly id: string;
    readonly subject: string;
    readonly status: ReportTaskStatus;
    readonly kind?: ReportTaskKind;
    readonly assignee?: string;
    readonly dependencies?: readonly string[];
    readonly attempt?: number;
    readonly retryCount?: number;
    readonly retryAfter?: number;
    readonly verdict?: ReportVerdict;
    readonly findings?: readonly ReportFindingInput[];
    readonly changedPaths?: readonly string[];
    readonly createdAt: number;
    readonly updatedAt: number;
}
export interface ReportTemplateInput {
    readonly id?: string;
    readonly name: string;
    readonly version?: string;
}
export interface ReportCommitInput {
    readonly sha: string;
    readonly repo?: string;
    readonly message?: string;
    readonly summary?: string;
    readonly at?: number;
}
export interface ReportArtifactInput {
    readonly kind?: string;
    readonly title: string;
    readonly sha256?: string;
    readonly taskId?: string;
    readonly member?: string;
    readonly createdAt?: number;
    readonly commit?: ReportCommitInput;
}
export interface ReportModelRate {
    readonly inputUsdPerMillion: number;
    readonly outputUsdPerMillion: number;
    readonly cacheReadUsdPerMillion?: number;
    readonly cacheWriteUsdPerMillion?: number;
}
export interface ReportUsageProvenanceInput {
    readonly authority: 'host' | 'provider';
    readonly event: string;
    readonly schemaVersion: 1;
}
export interface ReportUsageRequestInput {
    readonly requestId: string;
    readonly teamId: string;
    readonly model: string;
    readonly source: 'estimate' | 'actual';
    readonly atMs: number;
    readonly updatedAtMs?: number;
    readonly totalTokens?: number;
    readonly memberId?: string | null;
    readonly tokens: {
        readonly input: number;
        readonly output: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
    };
    readonly provenance?: ReportUsageProvenanceInput;
}
export interface ReportUsageInput {
    readonly requests: readonly ReportUsageRequestInput[];
    readonly rates?: Readonly<Record<string, ReportModelRate>>;
}
export interface ReportRunInput {
    readonly team: ReportTeamInput;
    readonly runId?: string;
    readonly branch?: string;
    readonly asOf?: number;
    readonly endedAt?: number;
    readonly template?: ReportTemplateInput;
    readonly artifacts?: readonly ReportArtifactInput[];
    readonly commits?: readonly ReportCommitInput[];
    readonly usage?: ReportUsageInput;
}
export interface ReportTokenCounts {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}
export interface ReportCostEstimate {
    readonly kind: 'rate_card_estimate';
    readonly isBilled: false;
    readonly currency: 'USD';
    readonly ratesConfigured: boolean;
    readonly usdExact: string | null;
    readonly usdValue: number | null;
    readonly complete: boolean;
    readonly lowerBound: boolean;
}
export interface ReportCostBreakdown {
    readonly requestCount: number;
    readonly tokens: ReportTokenCounts;
    readonly totalTokens: number;
    readonly pricedTokens: number;
    readonly unpricedTokens: number;
    readonly cost: ReportCostEstimate;
}
export interface ReportUsageSummary {
    readonly requestCount: number;
    readonly estimated: ReportCostBreakdown;
    readonly actual: {
        readonly total: ReportCostBreakdown;
        readonly host: ReportCostBreakdown;
        readonly provider: ReportCostBreakdown;
        readonly unverified: ReportCostBreakdown;
    };
    readonly ratesConfigured: boolean;
    readonly costNotice: string;
    readonly caveats: readonly {
        readonly code: string;
        readonly message: string;
    }[];
}
export interface ReportArtifactFact {
    readonly kind: string;
    readonly title: string;
    readonly sha256: string | null;
    readonly taskId: string | null;
    readonly member: string | null;
    readonly createdAtMs: number | null;
}
export interface ReportCommitFact {
    readonly sha: string;
    readonly repo: string | null;
    readonly summary: string | null;
    readonly atMs: number | null;
}
export interface ReportArtifactsSummary {
    readonly items: readonly ReportArtifactFact[];
    readonly total: number;
    readonly truncated: boolean;
    readonly commits: {
        readonly items: readonly ReportCommitFact[];
        readonly total: number;
        readonly truncated: boolean;
    };
    readonly changedPaths: {
        readonly items: readonly string[];
        readonly total: number;
        readonly truncated: boolean;
    };
}
export interface RunReport {
    readonly schema: typeof RUN_REPORT_SCHEMA;
    readonly version: typeof TEAM_REPORTS_VERSION;
    readonly notice: string;
    readonly run: {
        readonly id: string;
        readonly name: string;
        readonly branch: string | null;
        readonly template: {
            readonly id: string | null;
            readonly name: string;
            readonly version: string | null;
        };
        readonly objective: string;
    };
    readonly status: ReportRunStatus;
    readonly timeline: {
        readonly generatedAtMs: number;
        readonly startedAtMs: number;
        readonly endedAtMs: number;
        readonly endedAtSource: 'explicit' | 'last_activity' | 'as_of' | 'created_at';
        readonly durationMs: number;
        readonly latestActivityAtMs: number;
        readonly clockSkewDetected: boolean;
    };
    readonly team: {
        readonly halted: boolean;
        readonly escalated: boolean;
    };
    readonly members: {
        readonly counts: {
            readonly total: number;
            readonly idle: number;
            readonly working: number;
            readonly removed: number;
            readonly withRecordedErrors: number;
        };
        readonly items: readonly ReportMemberFact[];
        readonly total: number;
        readonly truncated: boolean;
    };
    readonly tasks: {
        readonly counts: ReportCounts;
        readonly items: readonly ReportTaskRef[];
        readonly total: number;
        readonly truncated: boolean;
    };
    readonly retries: ReportRetrySummary;
    readonly usage: ReportUsageSummary;
    readonly artifacts: ReportArtifactsSummary;
    readonly openRisks: {
        readonly items: readonly ReportRisk[];
        readonly total: number;
        readonly truncated: boolean;
    };
    readonly nextSteps: {
        readonly items: readonly ReportNextStep[];
        readonly total: number;
        readonly truncated: boolean;
    };
    readonly limitations: readonly string[];
}
/** Build a deterministic factual run report from caller-supplied recorded state. Performs no I/O and reads no clock. */
export declare function buildRunReport(rawInput: ReportRunInput): RunReport;
export type ReportMetricDirection = 'higher_is_better' | 'lower_is_better' | 'neutral';
export type ReportMetricAssessment = 'improved' | 'regressed' | 'unchanged' | 'not_assessed' | 'not_comparable';
export interface ReportMetricComparison {
    readonly key: string;
    readonly label: string;
    readonly unit: 'count' | 'ms' | 'tokens' | 'usd';
    readonly direction: ReportMetricDirection;
    readonly baseline: number | null;
    readonly candidate: number | null;
    readonly delta: number | null;
    readonly assessment: ReportMetricAssessment;
}
export interface ReportTaskStatusChange {
    readonly taskId: string;
    readonly subject: string;
    readonly before: ReportTaskStatus;
    readonly after: ReportTaskStatus;
    readonly assessment: 'improved' | 'regressed' | 'changed';
}
export interface RunReportComparison {
    readonly schema: typeof RUN_COMPARISON_SCHEMA;
    readonly version: typeof TEAM_REPORTS_VERSION;
    readonly notice: string;
    readonly generatedAtMs: number;
    readonly baseline: {
        readonly label: string;
        readonly report: RunReport;
    };
    readonly candidate: {
        readonly label: string;
        readonly report: RunReport;
    };
    readonly outcome: 'improved' | 'regressed' | 'mixed' | 'unchanged' | 'incomparable';
    readonly taskComparability: {
        readonly comparable: boolean;
        readonly reason: string | null;
        readonly matched: number;
        readonly onlyBaseline: readonly string[];
        readonly onlyCandidate: readonly string[];
        readonly statusChanges: readonly ReportTaskStatusChange[];
    };
    readonly metrics: readonly ReportMetricComparison[];
    readonly caveats: readonly string[];
}
export interface RunComparisonOptions {
    readonly baselineLabel?: string;
    readonly candidateLabel?: string;
}
/** Compare two already-built run reports. Never mutates either report. */
export declare function compareRunReports(baselineReport: RunReport, candidateReport: RunReport, options?: RunComparisonOptions): RunReportComparison;
export type ScorecardDimension = 'role' | 'model' | 'template';
export interface ScorecardCohort {
    readonly target: string;
    readonly samples: number;
    readonly completed: number;
    readonly failed: number;
    readonly completionRate: number;
    readonly retriedTasks: number;
    readonly retryRate: number;
    readonly totalTaskDurationMs: number;
    readonly meanTaskDurationMs: number;
    readonly sufficientSamples: boolean;
}
export interface ScorecardRecommendation {
    readonly id: string;
    readonly scope: ScorecardDimension;
    readonly target: string;
    readonly kind: 'review_low_completion' | 'review_retries';
    readonly advisory: true;
    readonly requiresReview: true;
    readonly autoApply: false;
    readonly samples: number;
    readonly reason: string;
    readonly suggestedAction: string;
}
export interface TeamScorecardsReport {
    readonly schema: typeof TEAM_SCORECARDS_SCHEMA;
    readonly version: typeof TEAM_REPORTS_VERSION;
    readonly notice: string;
    readonly generatedAtMs: number;
    readonly runCount: number;
    readonly terminalTaskCount: number;
    readonly minSamples: number;
    readonly thresholds: {
        readonly lowCompletionRate: number;
        readonly highRetryRate: number;
    };
    readonly cohorts: {
        readonly role: readonly ScorecardCohort[];
        readonly model: readonly ScorecardCohort[];
        readonly template: readonly ScorecardCohort[];
    };
    readonly recommendations: readonly ScorecardRecommendation[];
    readonly limitations: readonly string[];
}
export interface ScorecardOptions {
    readonly minSamples?: number;
}
/** Build role/model/template scorecards from terminal task outcomes in one or more reports. Advisory only: no template, configuration or run is changed. */
export declare function buildTeamScorecards(reports: readonly RunReport[], options?: ScorecardOptions): TeamScorecardsReport;
export type ReportDocumentKind = 'run' | 'comparison' | 'scorecards';
export interface ReportViewMetadataEntry {
    readonly key: string;
    readonly label: string;
    readonly value: string;
}
export interface ReportViewColumn {
    readonly key: string;
    readonly label: string;
    readonly align: 'left' | 'right';
}
export interface ReportViewTable {
    readonly columns: readonly ReportViewColumn[];
    readonly rows: readonly (readonly (string | number | null)[])[];
}
export interface ReportViewSection {
    readonly id: string;
    readonly heading: string;
    readonly paragraphs: readonly string[];
    readonly bullets: readonly string[];
    readonly table: ReportViewTable | null;
}
export interface ReportViewDocument {
    readonly schema: typeof TEAM_REPORT_VIEW_SCHEMA;
    readonly version: typeof TEAM_REPORTS_VERSION;
    readonly kind: ReportDocumentKind;
    readonly title: string;
    readonly subtitle: string;
    readonly notice: string;
    readonly generatedAtMs: number;
    readonly metadata: readonly ReportViewMetadataEntry[];
    readonly sections: readonly ReportViewSection[];
    readonly exports: {
        readonly markdown: {
            readonly mediaType: 'text/markdown';
            readonly deterministic: true;
        };
        readonly json: {
            readonly mediaType: 'application/json';
            readonly deterministic: true;
        };
        readonly pdf: {
            readonly mediaType: 'application/pdf';
            readonly producedByEngine: false;
            readonly note: string;
        };
    };
}
export type ReportDocument = RunReport | RunReportComparison | TeamScorecardsReport;
/** Build a redacted, bounded, frontend-oriented render model. PDF export is deliberately a client rendering concern; this engine never produces PDF bytes. */
export declare function buildReportView(document: ReportDocument): ReportViewDocument;
/** Render a previously built view model as deterministic GitHub-flavored Markdown. All report text is escaped so recorded prompts or paths cannot inject Markdown or HTML. */
export declare function renderReportViewMarkdown(view: ReportViewDocument): string;
/** Deterministic pretty JSON export for a run report, comparison or scorecard. Pure: no clock, no filesystem, no network. */
export declare function renderReportJson(document: ReportDocument): string;
/** Deterministic Markdown export for a run report, comparison or scorecard. */
export declare function renderReportMarkdown(document: ReportDocument): string;
