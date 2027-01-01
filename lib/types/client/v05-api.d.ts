/** Compare two recorded runs as JSON, a server view, markdown or an export bundle. */
export declare function fetchReportComparisonRender(sessionId: string, baselineTeamId: string, candidateTeamId: string, format: ReportFormat, options?: {
    readonly baselineLabel?: string;
    readonly candidateLabel?: string;
    readonly asOf?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}): Promise<ReportRenderEnvelope>;
/** Workspace or cohort scorecards as JSON, a server view, markdown or an export bundle. */
export declare function fetchScorecardsRender(sessionId: string, format: ReportFormat, options?: {
    readonly teamIds?: readonly string[];
    readonly minSamples?: number;
    readonly asOf?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}): Promise<ReportRenderEnvelope>;
/**
 * Typed client for AgentTeams v0.5.0 shared workspace, replay exports, template v2,
 * reports, compare and scorecards. Same-origin authenticated host routes; pure module.
 */
import { DashboardApiError, type DashboardRequestOptions } from './dashboard-api.ts';
export type V05Fetch = typeof fetch;
export type SharedItemType = 'note' | 'decision';
export type SharedDecisionStatus = 'proposed' | 'accepted' | 'rejected' | 'superseded';
export interface SharedWorkspaceItem {
    readonly type: SharedItemType;
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly snippet: string;
    readonly revision: number;
    readonly author: string;
    readonly tags?: readonly string[];
    readonly status?: SharedDecisionStatus;
    readonly taskId?: string;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly redacted: boolean;
    readonly decidedBy?: string;
    readonly supersedes?: string;
    readonly supersededBy?: string;
}
export interface SharedWorkspaceResult {
    readonly schema: 'agent-teams-workspace-search';
    readonly version: 1;
    readonly teamId: string;
    readonly lifecycleState: string;
    readonly readOnly: boolean;
    readonly query: {
        readonly type?: string;
        readonly q?: string;
        readonly tag?: string;
        readonly taskId?: string;
        readonly author?: string;
        readonly status?: SharedDecisionStatus;
    };
    readonly total: number;
    readonly limit: number;
    readonly offset: number;
    readonly counts: {
        readonly notes: number;
        readonly decisions: number;
    };
    readonly items: readonly SharedWorkspaceItem[];
}
export interface SharedWorkspaceQuery {
    readonly type?: 'all' | SharedItemType;
    readonly q?: string;
    readonly tag?: string;
    readonly taskId?: string;
    readonly author?: string;
    readonly status?: SharedDecisionStatus;
    readonly limit?: number;
    readonly offset?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}
export type SharedArtifactKind = 'doc' | 'diff' | 'report' | 'image' | 'commit';
export interface SharedArtifactDownloadMeta {
    readonly fileName: string;
    readonly mediaType: string;
    readonly size: number;
    readonly sha256: string;
    readonly disposition: 'attachment';
    readonly nosniff: true;
    readonly contentSecurityPolicy: string;
}
export interface SharedArtifactCommit {
    readonly sha?: string;
    readonly message?: string;
    readonly repo?: string;
    readonly [key: string]: unknown;
}
export interface SharedArtifactSummary {
    readonly id: string;
    readonly kind: SharedArtifactKind;
    readonly title: string;
    readonly description?: string;
    readonly mediaType: string;
    readonly size: number;
    readonly sha256: string;
    readonly fileName: string;
    readonly author: string;
    readonly taskId?: string;
    readonly member?: string;
    readonly createdAt: number;
    readonly redacted: boolean;
    readonly redactions: number;
    readonly hasBlob: boolean;
    readonly commit?: SharedArtifactCommit;
    readonly download: SharedArtifactDownloadMeta;
}
export type SharedArtifactPreview = {
    readonly type: 'text';
    readonly mediaType: string;
    readonly text: string;
    readonly truncated: boolean;
    readonly totalChars: number;
} | {
    readonly type: 'image';
    readonly mediaType: string;
    readonly dataUrl: string;
    readonly truncated: false;
    readonly bytes: number;
} | {
    readonly type: 'image';
    readonly mediaType: string;
    readonly omitted: true;
    readonly reason: string;
    readonly bytes: number;
} | {
    readonly type: 'none';
    readonly mediaType: string;
    readonly reason: string;
    readonly bytes: number;
};
export interface SharedArtifactView extends SharedArtifactSummary {
    readonly preview: SharedArtifactPreview;
}
export interface SharedArtifactListResult {
    readonly schema: 'agent-teams-artifact-list';
    readonly version: 1;
    readonly teamId: string;
    readonly lifecycleState: string;
    readonly readOnly: boolean;
    readonly total: number;
    readonly limit: number;
    readonly offset: number;
    readonly items: readonly SharedArtifactSummary[];
}
export interface SharedArtifactQuery {
    readonly kind?: SharedArtifactKind;
    readonly taskId?: string;
    readonly member?: string;
    readonly q?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}
export type SharedActionName = 'note_add' | 'note_edit' | 'decision_add' | 'decision_edit' | 'artifact_add';
export interface SharedMutationResult {
    readonly teamId: string;
    readonly lifecycleState?: string;
    readonly workspaceRevision?: number;
    readonly artifactsRevision?: number;
    readonly note?: Record<string, unknown>;
    readonly decision?: Record<string, unknown>;
    readonly artifact?: SharedArtifactSummary;
    readonly duplicate?: boolean;
    readonly [key: string]: unknown;
}
export declare function sharedWorkspaceUrl(sessionId: string, teamId: string, query?: SharedWorkspaceQuery): string;
export declare function fetchSharedWorkspace(sessionId: string, teamId: string, query?: SharedWorkspaceQuery): Promise<SharedWorkspaceResult>;
export declare function sharedArtifactsUrl(sessionId: string, teamId: string, query?: SharedArtifactQuery): string;
export declare function fetchSharedArtifacts(sessionId: string, teamId: string, query?: SharedArtifactQuery): Promise<SharedArtifactListResult>;
export declare function sharedArtifactUrl(sessionId: string, teamId: string, artifactId: string, download?: boolean): string;
export declare function fetchSharedArtifact(sessionId: string, teamId: string, artifactId: string, opts?: DashboardRequestOptions): Promise<SharedArtifactView>;
/** Raw verified artifact bytes as a same-origin attachment. Caller creates and revokes an object URL. */
export declare function fetchSharedArtifactDownload(sessionId: string, teamId: string, artifactId: string, fetchImpl?: V05Fetch): Promise<{
    readonly blob: Blob;
    readonly fileName: string;
    readonly contentType: string;
}>;
export declare function runSharedAction<T = SharedMutationResult>(sessionId: string, teamId: string, action: SharedActionName, fields?: Record<string, unknown>, opts?: DashboardRequestOptions): Promise<T>;
export type ReplayKind = 'task' | 'attempt' | 'decision' | 'lifecycle' | 'message' | 'trace';
export interface ReplayEventV05 {
    readonly id: string;
    readonly at: number;
    readonly kind: ReplayKind;
    readonly action: string;
    readonly summary: string;
    readonly member?: string;
    readonly taskId?: string;
    readonly attempt?: number;
    readonly data: Record<string, unknown>;
}
export interface ReplayResultV05 {
    readonly schema: 'agent-teams-replay';
    readonly version: 1;
    readonly teamId: string;
    readonly teamName: string;
    readonly lifecycleState: string;
    readonly readOnly: boolean;
    readonly generatedAt: number;
    readonly filters: {
        readonly kinds: readonly ReplayKind[] | null;
        readonly from: number | null;
        readonly to: number | null;
        readonly taskId: string | null;
        readonly member: string | null;
        readonly q: string | null;
    };
    readonly total: number;
    readonly offset: number;
    readonly limit: number;
    readonly hasMore: boolean;
    readonly events: readonly ReplayEventV05[];
    readonly counts: Readonly<Record<string, number>>;
    readonly diagnostics: {
        readonly trace?: {
            readonly available?: boolean;
            readonly truncated?: boolean;
            readonly [key: string]: unknown;
        };
        readonly messages?: Record<string, unknown>;
        readonly workspace?: Record<string, unknown>;
        readonly lifecycleAudit?: Record<string, unknown>;
        readonly warnings?: readonly string[];
        readonly [key: string]: unknown;
    };
}
export interface ReplayQueryV05 {
    readonly kinds?: readonly ReplayKind[];
    readonly q?: string;
    readonly from?: number;
    readonly to?: number;
    readonly taskId?: string;
    readonly member?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}
export type ReplayExportFormat = 'json' | 'jsonl' | 'markdown';
export interface TextDownload {
    readonly text: string;
    readonly fileName: string;
    readonly contentType: string;
    readonly events?: number;
    readonly truncated?: boolean;
}
export declare function replayQueryUrl(sessionId: string, teamId: string, query?: ReplayQueryV05 & {
    readonly format?: 'page' | ReplayExportFormat;
}): string;
export declare function fetchReplayPage(sessionId: string, teamId: string, query?: ReplayQueryV05): Promise<ReplayResultV05>;
export declare function fetchReplayExport(sessionId: string, teamId: string, format: ReplayExportFormat, query?: Omit<ReplayQueryV05, 'limit' | 'offset'>): Promise<TextDownload>;
export type ReportFormat = 'json' | 'view' | 'markdown' | 'export';
export interface ReportDigest {
    readonly algorithm: 'sha256';
    readonly value: string;
}
export interface ReportPdfDescriptor {
    readonly mediaType?: 'application/pdf';
    readonly producedByEngine: false;
    readonly note: string;
}
export interface ReportRenderEnvelope {
    readonly ok: true;
    readonly format: ReportFormat;
    readonly kind: string;
    readonly digest: ReportDigest;
    readonly generatedAtMs: number;
    readonly pdf: ReportPdfDescriptor;
    readonly report?: unknown;
    readonly view?: ReportViewDocument;
    readonly markdown?: string;
    readonly exports?: {
        readonly json: string;
        readonly markdown: string;
        readonly pdf: ReportPdfDescriptor;
        readonly digest?: ReportDigest;
    };
}
export interface ReportMetadataEntry {
    readonly key: string;
    readonly label: string;
    readonly value: string;
}
export interface ReportTableColumn {
    readonly key: string;
    readonly label: string;
    readonly align: 'left' | 'right';
}
export interface ReportViewTable {
    readonly columns: readonly ReportTableColumn[];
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
    readonly schema: 'agent-teams-report-view';
    readonly version: number;
    readonly kind: 'run' | 'comparison' | 'scorecards';
    readonly title: string;
    readonly subtitle: string;
    readonly notice: string;
    readonly generatedAtMs: number;
    readonly metadata: readonly ReportMetadataEntry[];
    readonly sections: readonly ReportViewSection[];
    readonly exports: {
        readonly markdown?: {
            readonly mediaType: string;
        };
        readonly json?: {
            readonly mediaType: string;
        };
        readonly pdf?: ReportPdfDescriptor;
    };
}
export interface ReportMetricV05 {
    readonly key: string;
    readonly label: string;
    readonly unit: string;
    readonly direction: string;
    readonly baseline: number | null;
    readonly candidate: number | null;
    readonly delta: number | null;
    readonly assessment: string;
}
export interface ReportTaskChangeV05 {
    readonly taskId: string;
    readonly subject: string;
    readonly before: string;
    readonly after: string;
    readonly assessment: string;
}
export interface RunComparisonV05 {
    readonly schema: 'agent-teams-run-comparison';
    readonly version: number;
    readonly notice: string;
    readonly generatedAtMs: number;
    readonly baseline: {
        readonly label: string;
        readonly report: unknown;
    };
    readonly candidate: {
        readonly label: string;
        readonly report: unknown;
    };
    readonly outcome: string;
    readonly taskComparability: {
        readonly comparable: boolean;
        readonly reason: string | null;
        readonly matched: number;
        readonly onlyBaseline: readonly string[];
        readonly onlyCandidate: readonly string[];
        readonly statusChanges: readonly ReportTaskChangeV05[];
    };
    readonly metrics: readonly ReportMetricV05[];
    readonly caveats: readonly string[];
}
export interface ScorecardCohortV05 {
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
export interface ScorecardRecommendationV05 {
    readonly id: string;
    readonly scope: string;
    readonly target: string;
    readonly kind: string;
    readonly advisory: true;
    readonly requiresReview: true;
    readonly autoApply: false;
    readonly samples: number;
    readonly reason: string;
    readonly suggestedAction: string;
}
export interface ScorecardsV05 {
    readonly schema: 'agent-teams-scorecards';
    readonly version: number;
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
        readonly role: readonly ScorecardCohortV05[];
        readonly model: readonly ScorecardCohortV05[];
        readonly template: readonly ScorecardCohortV05[];
    };
    readonly recommendations: readonly ScorecardRecommendationV05[];
    readonly limitations: readonly string[];
}
export interface ReportRunEnvelope extends ReportRenderEnvelope {
    readonly teamId: string;
    readonly lifecycleState: string;
    readonly report: unknown;
}
export interface ReportCompareEnvelope extends ReportRenderEnvelope {
    readonly baselineTeamId: string;
    readonly candidateTeamId: string;
    readonly baselineLifecycleState: string;
    readonly candidateLifecycleState: string;
    readonly baselineDigest: ReportDigest;
    readonly candidateDigest: ReportDigest;
    readonly report: RunComparisonV05;
}
export interface ReportScorecardsEnvelope extends ReportRenderEnvelope {
    readonly teamIds: readonly string[];
    readonly selectedByWorkspace: boolean;
    readonly discoveryTruncated: boolean;
    readonly lifecycleStates: Readonly<Record<string, string>>;
    readonly report: ScorecardsV05;
}
export declare function reportFormatUrl(sessionId: string, teamId: string, format: ReportFormat, options?: {
    readonly asOf?: number;
    readonly branch?: string;
}): string;
export declare function fetchReportView(sessionId: string, teamId: string, options?: {
    readonly asOf?: number;
    readonly branch?: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}): Promise<ReportRenderEnvelope & {
    readonly view: ReportViewDocument;
}>;
export declare function reportCompareUrl(sessionId: string, baselineTeamId: string, candidateTeamId: string, options?: {
    readonly baselineLabel?: string;
    readonly candidateLabel?: string;
    readonly asOf?: number;
}): string;
export declare function fetchReportComparison(sessionId: string, baselineTeamId: string, candidateTeamId: string, options?: {
    readonly baselineLabel?: string;
    readonly candidateLabel?: string;
    readonly asOf?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}): Promise<ReportCompareEnvelope>;
export declare function scorecardsUrl(sessionId: string, options?: {
    readonly teamIds?: readonly string[];
    readonly minSamples?: number;
    readonly asOf?: number;
}): string;
export declare function fetchScorecards(sessionId: string, options?: {
    readonly teamIds?: readonly string[];
    readonly minSamples?: number;
    readonly asOf?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}): Promise<ReportScorecardsEnvelope>;
/** Fetch a deterministic report rendering or export bundle as JSON. */
export declare function fetchReportRender(sessionId: string, teamId: string, format: ReportFormat, opts?: DashboardRequestOptions): Promise<ReportRenderEnvelope>;
export type TemplateVariableTypeV2 = 'string' | 'number' | 'integer' | 'boolean' | 'enum';
export declare const VARIABLE_NAME_PATTERN: RegExp;
export interface TemplateVariableV2 {
    name: string;
    type: TemplateVariableTypeV2;
    description?: string;
    required: boolean;
    default?: string;
    options?: string[];
    pattern?: string;
    minLength?: number;
    maxLength?: number;
    min?: number;
    max?: number;
}
export interface TemplateMemberV2 {
    name: string;
    role?: string;
    provider?: string;
    model?: string;
    reasoning_effort?: string;
    executionPrompt?: string;
    fallback?: {
        provider: string;
        model: string;
    };
    tool_policy?: string;
    [key: string]: unknown;
}
export interface TemplateTaskV2 {
    id: string;
    subject: string;
    description?: string;
    assignee: string;
    dependencies: string[];
    kind?: string;
    round?: number;
    objective?: string;
    inScope?: string[];
    outOfScope?: string[];
    acceptance?: string[];
    verify?: string[];
    deliverables?: string[];
    nonGoals?: string[];
    [key: string]: unknown;
}
export interface TemplateDefinitionV2 {
    goal: string;
    description?: string;
    protocol?: string;
    executionPrompt?: string;
    fallback?: {
        provider: string;
        model: string;
    };
    taskPlanning: 'captain' | 'seed';
    reviewPolicy?: Record<string, unknown>;
    members: TemplateMemberV2[];
    tasks: TemplateTaskV2[];
    variables?: TemplateVariableV2[];
}
export interface StoredTemplateV2 {
    id: string;
    name: string;
    builtin: boolean;
    readOnly: boolean;
    schemaVersion: number;
    version: number;
    createdAt?: string;
    updatedAt?: string;
    source?: string;
    definition: TemplateDefinitionV2;
}
export interface TemplateVariableStateV2 {
    name: string;
    type: string;
    required: boolean;
    description?: string;
    provided: boolean;
    resolved: boolean;
    source: 'value' | 'default' | 'empty' | 'missing' | 'invalid';
    value?: string;
    error?: string;
}
export interface TemplateRenderIssueV2 {
    code: string;
    variable?: string;
    path?: string;
    message?: string;
}
export interface TemplatePreviewV2 {
    definition: TemplateDefinitionV2;
    variables: TemplateVariableStateV2[];
    unresolved: string[];
    issues: TemplateRenderIssueV2[];
    warnings?: unknown[];
    ready: boolean;
    templateId?: string;
    name?: string;
    builtin?: boolean;
    readOnly?: boolean;
    version?: number;
}
export interface TemplateModelRateV2 {
    inputUsdPerMillion: number;
    outputUsdPerMillion: number;
    cacheReadUsdPerMillion?: number;
    cacheWriteUsdPerMillion?: number;
}
export interface TemplateAssumptionsV2 {
    inputTokensPerTaskLow: number;
    inputTokensPerTaskHigh: number;
    outputTokensPerTaskLow: number;
    outputTokensPerTaskHigh: number;
    minutesPerTaskLow: number;
    minutesPerTaskHigh: number;
}
export interface TemplateWaveV2 {
    index: number;
    taskIds: string[];
    assignees: string[];
    lowMinutes: number;
    highMinutes: number;
}
export interface TemplateEstimateV2 extends TemplatePreviewV2 {
    estimate: true;
    label: 'estimate';
    basis: string;
    agents: {
        count: number;
        members: {
            name: string;
            role: string | null;
            model: string | null;
            provider: string | null;
        }[];
    };
    roles: {
        name: string;
        role: string | null;
        model: string | null;
        provider: string | null;
    }[];
    models: {
        model: string | null;
        provider: string | null;
        count: number;
    }[];
    tasks: {
        count: number;
        exact: boolean;
        byAssignee: Record<string, number>;
        byKind: Record<string, number>;
        reason?: string;
    };
    waves: TemplateWaveV2[];
    time: {
        lowMinutes: number | null;
        highMinutes: number | null;
        byWave: TemplateWaveV2[];
        note?: string;
        reason?: string;
    };
    cost: {
        currency: 'USD';
        complete: boolean;
        lowUsd: number | null;
        highUsd: number | null;
        pricedSubtotalUsd: {
            lowUsd: number;
            highUsd: number;
        } | null;
        byModel: {
            model: string | null;
            provider: string | null;
            rateKey: string | null;
            tasks: number;
            priced: boolean;
            inputUsdPerMillion: number | null;
            outputUsdPerMillion: number | null;
            lowUsd: number | null;
            highUsd: number | null;
        }[];
        unpricedModels: string[];
        note: string;
        reason?: string;
    };
    assumptions: TemplateAssumptionsV2;
}
export interface TemplateRevisionV2 {
    version: number;
    createdAt?: string;
    action: string;
    name: string;
    definition: TemplateDefinitionV2;
    digest: string;
    rollbackOf?: number;
    clonedFrom?: {
        templateId: string;
        version: number;
    };
    note?: string;
    builtin?: boolean;
}
export interface TemplateRevisionDiffV2 {
    templateId: string;
    fromVersion: number;
    toVersion: number;
    identical: boolean;
    changes: {
        path: string;
        kind: 'added' | 'removed' | 'changed';
        before?: unknown;
        after?: unknown;
    }[];
    summary: {
        total: number;
        added: number;
        removed: number;
        changed: number;
    };
    from: TemplateRevisionV2;
    to: TemplateRevisionV2;
}
export interface TemplatePackageV2 {
    kind: 'agent-teams-template';
    packageVersion: 1;
    exportedAt: string;
    template: {
        schemaVersion: number;
        id: string;
        name: string;
        version: number;
        definition: TemplateDefinitionV2;
    };
    redaction: {
        applied: boolean;
        fields: string[];
        warning: string | null;
    };
    warnings: {
        code: string;
        message: string;
    }[];
}
export type TemplateCollisionMode = 'error' | 'rename' | 'overwrite' | 'skip';
export interface TemplateImportResultV2 {
    action: 'created' | 'updated' | 'renamed' | 'skipped';
    collision: boolean;
    template: StoredTemplateV2;
    renamedFrom?: {
        name: string;
        id: string;
    };
    warnings: string[];
}
export declare const TEMPLATE_V2_BASE: string;
export declare function templateV2Url(id: string, suffix: string): string;
export declare function listTemplatesV2(opts?: DashboardRequestOptions): Promise<{
    readonly templates: readonly StoredTemplateV2[];
}>;
export declare function getTemplateV2(id: string, opts?: DashboardRequestOptions): Promise<StoredTemplateV2>;
export declare function previewTemplateV2(id: string, variables: Record<string, unknown>, opts?: DashboardRequestOptions): Promise<TemplatePreviewV2>;
export interface DryRunOptionsV2 {
    readonly variables?: Record<string, unknown>;
    readonly modelRates?: Record<string, TemplateModelRateV2>;
    readonly assumptions?: Partial<TemplateAssumptionsV2>;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: V05Fetch;
}
export declare function dryRunTemplateV2(id: string, options?: DryRunOptionsV2, opts?: DashboardRequestOptions): Promise<TemplateEstimateV2>;
export declare function listTemplateRevisionsV2(id: string, opts?: DashboardRequestOptions): Promise<readonly TemplateRevisionV2[]>;
export declare function getTemplateRevisionV2(id: string, version: number, opts?: DashboardRequestOptions): Promise<TemplateRevisionV2>;
export declare function diffTemplateRevisionsV2(id: string, from: number, to: number, opts?: DashboardRequestOptions): Promise<TemplateRevisionDiffV2>;
export declare function exportTemplatePackageV2(id: string, opts?: DashboardRequestOptions): Promise<TemplatePackageV2>;
export declare function importTemplatePackageV2(pkg: unknown, options?: {
    readonly onCollision?: TemplateCollisionMode;
    readonly name?: string;
    readonly id?: string;
}, opts?: DashboardRequestOptions): Promise<TemplateImportResultV2>;
export declare function rollbackTemplateV2(id: string, version: number, note?: string, opts?: DashboardRequestOptions): Promise<StoredTemplateV2>;
/** Create a new custom template from an immutable historical revision (engine create; no history is copied). */
export declare function cloneTemplateRevisionV2(id: string, version: number, options: {
    readonly name: string;
    readonly id?: string;
}, opts?: DashboardRequestOptions): Promise<StoredTemplateV2>;
/** Full replacement of a custom template (server validates the schema, graph and checkpoints). */
export declare function saveTemplateV2(id: string | undefined, name: string, definition: TemplateDefinitionV2, opts?: DashboardRequestOptions): Promise<StoredTemplateV2>;
export { DashboardApiError };
