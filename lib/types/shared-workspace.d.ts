import { type LifecycleState } from './team-lifecycle.ts';
import { type TraceStoreDiagnostics } from './trace-store.ts';
export declare const SHARED_WORKSPACE_SCHEMA_VERSION: 1;
export declare const SHARED_WORKSPACE_DIR = "workspace";
export declare const SHARED_WORKSPACE_FILE = "workspace.json";
export declare const SHARED_ARTIFACTS_FILE = "artifacts.json";
export declare const SHARED_BLOB_DIR = "blobs";
export declare const SHARED_NOTE_ID_PATTERN: RegExp;
export declare const SHARED_DECISION_ID_PATTERN: RegExp;
export declare const SHARED_ARTIFACT_ID_PATTERN: RegExp;
export declare const SHARED_SHA256_PATTERN: RegExp;
export declare const SHARED_DECISION_STATUSES: readonly ["proposed", "accepted", "rejected", "superseded"];
export type SharedDecisionStatus = (typeof SHARED_DECISION_STATUSES)[number];
export declare const SHARED_ARTIFACT_KINDS: readonly ["doc", "diff", "report", "image", "commit"];
export type SharedArtifactKind = (typeof SHARED_ARTIFACT_KINDS)[number];
/** Media types accepted per artifact kind. SVG/HTML and other active content are intentionally absent. */
export declare const SHARED_ARTIFACT_MEDIA_TYPES: Readonly<Record<SharedArtifactKind, readonly string[]>>;
export declare const SHARED_REPLAY_EVENT_KINDS: readonly ["task", "attempt", "decision", "lifecycle", "message", "trace"];
export type SharedReplayEventKind = (typeof SHARED_REPLAY_EVENT_KINDS)[number];
export declare const SHARED_REPLAY_EXPORT_FORMATS: readonly ["json", "jsonl", "markdown"];
export type SharedReplayExportFormat = (typeof SHARED_REPLAY_EXPORT_FORMATS)[number];
export declare const SHARED_LIMITS: Readonly<{
    maxNoteTitleChars: 200;
    maxNoteBodyChars: 16000;
    maxNoteTags: 16;
    maxTagChars: 40;
    maxAuthorChars: 64;
    maxNotesPerTeam: 200;
    maxDecisionsPerTeam: 200;
    maxNoteHistory: 5;
    maxDecisionTitleChars: 200;
    maxDecisionBodyChars: 8000;
    maxArtifactsPerTeam: 200;
    maxArtifactTitleChars: 200;
    maxArtifactDescriptionChars: 1000;
    maxArtifactFileNameChars: 120;
    maxArtifactTextBytes: number;
    maxArtifactBinaryBytes: number;
    maxArtifactPreviewChars: 2000;
    maxImagePreviewBytes: number;
    maxWorkspaceJsonBytes: number;
    maxArtifactsJsonBytes: number;
    maxWorkspaceTotalBytes: number;
    maxSearchQueryChars: 200;
    maxSearchTokens: 12;
    maxSnippetChars: 200;
    maxHandoffExcerptChars: 400;
    maxReplayQueryChars: 200;
    maxReplayPageLimit: 500;
    defaultReplayPageLimit: 100;
    maxReplayTraceEvents: 3000;
    maxReplayMessages: 2000;
    maxReplayInboxFiles: 200;
    maxReplayInboxFileBytes: number;
    maxReplayExportEvents: 5000;
    maxReplayMessageExcerptChars: 240;
    maxReplayOutputExcerptChars: 300;
}>;
export type SharedWorkspaceErrorCode = 'invalid_request' | 'invalid_content' | 'unsupported_media_type' | 'unsafe_path' | 'team_not_found' | 'team_purged' | 'team_purging' | 'team_read_only' | 'not_found' | 'revision_conflict' | 'limit_exceeded' | 'storage_limit' | 'corrupt_store' | 'io_error';
/** Typed error for every shared-workspace failure. status is always derived from code. */
export declare class SharedWorkspaceError extends Error {
    readonly code: SharedWorkspaceErrorCode;
    readonly status: number;
    readonly details?: Record<string, unknown>;
    constructor(code: SharedWorkspaceErrorCode, message: string, details?: Record<string, unknown>);
}
export interface WorkspaceRedactionResult {
    text: string;
    redacted: boolean;
    redactions: number;
}
/**
 * Pattern-based redaction for shared-workspace text. Runs the trace-store
 * redactor (PEM keys, URL credentials, secret assignments, bearer/basic/token,
 * JWTs, well-known provider keys) and then a small extra named-secret pass.
 */
export declare function redactWorkspaceText(value: string): WorkspaceRedactionResult;
export interface WorkspaceNoteHistoryEntry {
    revision: number;
    title: string;
    body: string;
    tags: string[];
    editedAt: number;
    editedBy: string;
}
export interface WorkspaceNote {
    id: string;
    title: string;
    body: string;
    tags: string[];
    author: string;
    taskId?: string;
    createdAt: number;
    updatedAt: number;
    revision: number;
    lastEditedBy?: string;
    history: WorkspaceNoteHistoryEntry[];
    redacted: boolean;
    redactions: number;
}
export interface WorkspaceDecision {
    id: string;
    title: string;
    body: string;
    status: SharedDecisionStatus;
    author: string;
    taskId?: string;
    createdAt: number;
    updatedAt: number;
    revision: number;
    decidedBy?: string;
    lastEditedBy?: string;
    supersedes?: string;
    supersededBy?: string;
    redacted: boolean;
    redactions: number;
}
export interface SharedArtifactCommit {
    sha: string;
    repo?: string;
    message?: string;
}
export interface SharedArtifactRecord {
    id: string;
    kind: SharedArtifactKind;
    title: string;
    description?: string;
    mediaType: string;
    size: number;
    sha256: string;
    fileName: string;
    author: string;
    taskId?: string;
    member?: string;
    createdAt: number;
    redacted: boolean;
    redactions: number;
    hasBlob: boolean;
    commit?: SharedArtifactCommit;
}
export interface SharedWorkspaceOptions {
    now?: number | (() => number);
    actor?: string;
}
export interface NoteView {
    id: string;
    title: string;
    body: string;
    tags: string[];
    author: string;
    taskId?: string;
    createdAt: number;
    updatedAt: number;
    revision: number;
    lastEditedBy?: string;
    history: WorkspaceNoteHistoryEntry[];
    redacted: boolean;
    redactions: number;
}
export interface DecisionView {
    id: string;
    title: string;
    body: string;
    status: SharedDecisionStatus;
    author: string;
    taskId?: string;
    createdAt: number;
    updatedAt: number;
    revision: number;
    decidedBy?: string;
    lastEditedBy?: string;
    supersedes?: string;
    supersededBy?: string;
    redacted: boolean;
    redactions: number;
}
export interface NoteMutationResult {
    teamId: string;
    lifecycleState: 'live';
    readOnly: false;
    workspaceRevision: number;
    note: NoteView;
}
export interface DecisionMutationResult {
    teamId: string;
    lifecycleState: 'live';
    readOnly: false;
    workspaceRevision: number;
    decision: DecisionView;
}
export interface AddNoteInput {
    title: string;
    body: string;
    tags?: string[];
    author?: string;
    taskId?: string;
}
export interface EditNoteInput {
    expectedRevision: number;
    title?: string;
    body?: string;
    tags?: string[];
    taskId?: string | null;
    author?: string;
}
export declare function addNote(stateRoot: string, teamId: string, input: AddNoteInput, options?: SharedWorkspaceOptions): Promise<NoteMutationResult>;
export declare function editNote(stateRoot: string, teamId: string, noteId: string, input: EditNoteInput, options?: SharedWorkspaceOptions): Promise<NoteMutationResult>;
export interface AddDecisionInput {
    title: string;
    body: string;
    status?: SharedDecisionStatus;
    author?: string;
    taskId?: string;
    supersedes?: string;
}
export interface EditDecisionInput {
    expectedRevision: number;
    title?: string;
    body?: string;
    status?: SharedDecisionStatus;
    taskId?: string | null;
    author?: string;
}
export declare function addDecision(stateRoot: string, teamId: string, input: AddDecisionInput, options?: SharedWorkspaceOptions): Promise<DecisionMutationResult>;
export declare function editDecision(stateRoot: string, teamId: string, decisionId: string, input: EditDecisionInput, options?: SharedWorkspaceOptions): Promise<DecisionMutationResult>;
export type WorkspaceSearchType = 'all' | 'note' | 'decision';
export interface WorkspaceSearchQuery {
    type?: WorkspaceSearchType;
    q?: string;
    tag?: string;
    taskId?: string;
    author?: string;
    status?: SharedDecisionStatus;
    limit?: number;
    offset?: number;
}
export interface WorkspaceSearchItem {
    type: 'note' | 'decision';
    id: string;
    title: string;
    body: string;
    snippet: string;
    revision: number;
    author: string;
    tags?: string[];
    status?: SharedDecisionStatus;
    taskId?: string;
    createdAt: number;
    updatedAt: number;
    redacted: boolean;
    decidedBy?: string;
    supersedes?: string;
    supersededBy?: string;
}
export interface WorkspaceSearchResult {
    schema: 'agent-teams-workspace-search';
    version: 1;
    teamId: string;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    query: {
        type: WorkspaceSearchType;
        q?: string;
        tag?: string;
        taskId?: string;
        author?: string;
        status?: SharedDecisionStatus;
    };
    total: number;
    limit: number;
    offset: number;
    counts: {
        notes: number;
        decisions: number;
    };
    items: WorkspaceSearchItem[];
}
export declare function searchWorkspace(stateRoot: string, teamId: string, query?: WorkspaceSearchQuery, options?: SharedWorkspaceOptions): Promise<WorkspaceSearchResult>;
export interface SharedWorkspaceStats {
    schema: 'agent-teams-workspace-stats';
    version: 1;
    teamId: string;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    workspaceAvailable: boolean;
    workspaceRevision: number;
    artifactsRevision: number;
    counts: {
        notes: number;
        decisions: number;
        artifacts: number;
    };
    bytes: {
        workspaceJson: number;
        artifactsJson: number;
        blobs: number;
        total: number;
    };
    limits: {
        maxNotesPerTeam: number;
        maxDecisionsPerTeam: number;
        maxArtifactsPerTeam: number;
        maxWorkspaceJsonBytes: number;
        maxArtifactsJsonBytes: number;
        maxWorkspaceTotalBytes: number;
        maxArtifactTextBytes: number;
        maxArtifactBinaryBytes: number;
    };
}
export declare function getSharedWorkspaceStats(stateRoot: string, teamId: string, options?: SharedWorkspaceOptions): Promise<SharedWorkspaceStats>;
export type SharedArtifactPreview = {
    type: 'text';
    mediaType: string;
    text: string;
    truncated: boolean;
    totalChars: number;
} | {
    type: 'image';
    mediaType: string;
    dataUrl: string;
    truncated: false;
    bytes: number;
} | {
    type: 'image';
    mediaType: string;
    omitted: true;
    reason: string;
    bytes: number;
} | {
    type: 'none';
    mediaType: string;
    reason: string;
    bytes: number;
};
export interface ArtifactDownloadMeta {
    fileName: string;
    mediaType: string;
    size: number;
    sha256: string;
    disposition: 'attachment';
    nosniff: true;
    contentSecurityPolicy: string;
}
export interface ArtifactSummary {
    id: string;
    kind: SharedArtifactKind;
    title: string;
    description?: string;
    mediaType: string;
    size: number;
    sha256: string;
    fileName: string;
    author: string;
    taskId?: string;
    member?: string;
    createdAt: number;
    redacted: boolean;
    redactions: number;
    hasBlob: boolean;
    commit?: SharedArtifactCommit;
    download: ArtifactDownloadMeta;
}
export interface ArtifactView extends ArtifactSummary {
    preview: SharedArtifactPreview;
}
export interface AddArtifactInput {
    title: string;
    kind: SharedArtifactKind;
    mediaType?: string;
    content?: string;
    contentBase64?: string;
    commit?: {
        sha: string;
        message?: string;
        repo?: string;
    };
    fileName?: string;
    description?: string;
    author?: string;
    taskId?: string;
    member?: string;
}
export interface ArtifactAddResult {
    teamId: string;
    lifecycleState: 'live';
    readOnly: false;
    artifactsRevision: number;
    duplicate: boolean;
    artifact: ArtifactSummary;
}
export interface ArtifactListQuery {
    kind?: SharedArtifactKind;
    taskId?: string;
    member?: string;
    q?: string;
    limit?: number;
    offset?: number;
}
export interface ArtifactListResult {
    schema: 'agent-teams-artifact-list';
    version: 1;
    teamId: string;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    query: {
        kind?: SharedArtifactKind;
        taskId?: string;
        member?: string;
        q?: string;
    };
    total: number;
    limit: number;
    offset: number;
    items: ArtifactSummary[];
}
export interface ArtifactPreviewResult {
    teamId: string;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    artifact: ArtifactSummary;
    preview: SharedArtifactPreview;
}
export interface ArtifactContentResult {
    artifact: ArtifactSummary;
    bytes: Buffer;
    fileName: string;
    mediaType: string;
    download: ArtifactDownloadMeta;
}
export declare function addArtifact(stateRoot: string, teamId: string, input: AddArtifactInput, options?: SharedWorkspaceOptions): Promise<ArtifactAddResult>;
export declare function listArtifacts(stateRoot: string, teamId: string, query?: ArtifactListQuery, options?: SharedWorkspaceOptions): Promise<ArtifactListResult>;
export declare function getArtifact(stateRoot: string, teamId: string, artifactId: string, options?: SharedWorkspaceOptions): Promise<ArtifactView>;
export declare function getArtifactPreview(stateRoot: string, teamId: string, artifactId: string, options?: SharedWorkspaceOptions): Promise<ArtifactPreviewResult>;
export declare function readArtifactContent(stateRoot: string, teamId: string, artifactId: string, options?: SharedWorkspaceOptions): Promise<ArtifactContentResult>;
export interface HandoffTaskEntry {
    id: string;
    subject: string;
    status: string;
    assignee?: string;
    attempt?: number;
    verdict?: string;
    updatedAt: number;
    blockers?: string[];
    ready?: boolean;
    excerpt?: string;
}
export interface HandoffRisk {
    kind: 'failed_task' | 'cancelled_task' | 'review_changes_requested' | 'auto_retry_pending' | 'team_escalated' | 'team_halted' | 'member_error';
    taskId?: string;
    memberId?: string;
    summary: string;
}
export interface HandoffNextStep {
    action: 'resume_team' | 'owner_decision' | 'claim' | 'wait' | 'await_completion' | 'review_failure' | 'address_review' | 'plan_tasks' | 'close_out';
    target?: string;
    reason: string;
    blockers?: string[];
}
export interface HandoffCounts {
    tasksTotal: number;
    pending: number;
    claimed: number;
    inProgress: number;
    completed: number;
    failed: number;
    cancelled: number;
    blocked: number;
    ready: number;
    members: number;
    activeMembers: number;
    notes: number;
    decisions: number;
    artifacts: number;
}
export interface HandoffSummary {
    schema: 'agent-teams-handoff';
    version: 1;
    teamId: string;
    teamName: string;
    generatedAt: number;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    done: HandoffTaskEntry[];
    open: HandoffTaskEntry[];
    risks: HandoffRisk[];
    next: HandoffNextStep[];
    counts: HandoffCounts;
    workspace: {
        available: boolean;
        notes: number;
        decisions: number;
        artifacts: number;
        workspaceRevision: number;
        artifactsRevision: number;
    };
}
export declare function buildHandoffSummary(stateRoot: string, teamId: string, options?: SharedWorkspaceOptions): Promise<HandoffSummary>;
export interface ReplayQueryOptions extends SharedWorkspaceOptions {
    kinds?: SharedReplayEventKind[];
    from?: number;
    to?: number;
    taskId?: string;
    member?: string;
    q?: string;
    limit?: number;
    offset?: number;
    /** Overrides the default <canonicalRoot>/traces directory (mainly for tests). */
    tracesDir?: string;
}
export interface ReplayEvent {
    id: string;
    at: number;
    kind: SharedReplayEventKind;
    action: string;
    summary: string;
    member?: string;
    taskId?: string;
    attempt?: number;
    data: Record<string, unknown>;
}
export interface ReplayFilters {
    kinds: SharedReplayEventKind[] | null;
    from: number | null;
    to: number | null;
    taskId: string | null;
    member: string | null;
    q: string | null;
}
export interface ReplayTraceDiagnostics {
    available: boolean;
    recordsRead: number;
    truncated: boolean;
    corruptLines?: number;
    diagnostics?: TraceStoreDiagnostics;
    reason?: string;
}
export interface ReplayMessageDiagnostics {
    available: boolean;
    filesRead: number;
    malformed: number;
    truncated: boolean;
    skippedFiles: number;
}
export interface ReplayDiagnostics {
    trace: ReplayTraceDiagnostics;
    messages: ReplayMessageDiagnostics;
    workspace: {
        available: boolean;
    };
    lifecycleAudit: {
        available: boolean;
        events: number;
    };
    warnings: string[];
}
export type ReplayCounts = Record<SharedReplayEventKind, number>;
export interface ReplayResult {
    schema: 'agent-teams-replay';
    version: 1;
    teamId: string;
    teamName: string;
    lifecycleState: LifecycleState;
    readOnly: boolean;
    generatedAt: number;
    filters: ReplayFilters;
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
    events: ReplayEvent[];
    counts: ReplayCounts;
    diagnostics: ReplayDiagnostics;
}
export interface ReplayExportResult {
    format: SharedReplayExportFormat;
    fileName: string;
    mediaType: string;
    content: string;
    eventCount: number;
    totalMatched: number;
    truncated: boolean;
    generatedAt: number;
    teamId: string;
    lifecycleState: LifecycleState;
    filters: ReplayFilters;
}
export declare function buildReplay(stateRoot: string, teamId: string, options?: ReplayQueryOptions): Promise<ReplayResult>;
export declare function exportReplay(stateRoot: string, teamId: string, format?: SharedReplayExportFormat, options?: ReplayQueryOptions): Promise<ReplayExportResult>;
