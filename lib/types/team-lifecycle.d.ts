import type { TeamState } from './types.ts';
export declare const LIFECYCLE_DIR = ".lifecycle";
export declare const LIFECYCLE_ARCHIVE_DIR = "archive";
export declare const LIFECYCLE_TRASH_DIR = "trash";
export declare const LIFECYCLE_PURGING_DIR = "purging";
export declare const LIFECYCLE_INDEX_FILE = "records.json";
export declare const LIFECYCLE_AUDIT_FILE = "audit.jsonl";
export declare const LIFECYCLE_INDEX_VERSION = 1;
export declare const RETENTION_PRESETS: readonly [7, 30, 90];
export declare const RETENTION_DEFAULT_DAYS = 30;
export declare const RETENTION_MIN_DAYS = 1;
export declare const RETENTION_MAX_DAYS = 3650;
export declare const DAY_MS = 86400000;
export declare const PURGE_PREVIEW_TTL_MS: number;
export declare const MAX_TEAM_ID_LENGTH = 64;
export declare const MAX_TEAM_NAME_LENGTH = 120;
export declare const MAX_TRASH_REASON_LENGTH = 200;
export declare const DEFAULT_MAX_SCAN_ENTRIES = 100000;
export declare const DEFAULT_MAX_PREVIEW_ENTRIES = 500;
export declare const MAX_TOMBSTONES = 500;
export type LifecycleState = 'live' | 'archived' | 'trash';
export type RecordedLifecycleState = LifecycleState | 'purging';
export type AuditPolicy = 'retain' | 'purge';
export type PurgeReason = 'explicit' | 'retention';
export interface PurgePolicy {
    /** Keep the template reference (never the team data) in the tombstone. Default true. */
    keepTemplate: boolean;
    /** Keep a redacted tombstone receipt. Default true. */
    keepTombstone: boolean;
    /** Keep lifecycle audit events for this team, or remove them as part of the purge. Default retain. */
    auditPolicy: AuditPolicy;
}
export type PurgePolicyInput = Partial<PurgePolicy>;
export type LifecycleErrorCode = 'invalid_request' | 'invalid_team_id' | 'invalid_name' | 'invalid_retention_days' | 'invalid_options' | 'team_not_found' | 'conflict' | 'team_active' | 'in_use_or_locked' | 'illegal_state' | 'confirmation_required' | 'invalid_confirmation' | 'preview_required' | 'preview_expired' | 'stale_preview' | 'unsafe_path' | 'too_large' | 'index_corrupt' | 'team_state_invalid' | 'purge_incomplete' | 'partial_failure' | 'io_error';
/** Typed lifecycle failure carrying an HTTP-ready status and safe structured details. */
export declare class LifecycleError extends Error {
    readonly code: LifecycleErrorCode;
    readonly status: number;
    readonly details?: Record<string, unknown>;
    constructor(code: LifecycleErrorCode, message: string, details?: Record<string, unknown>);
}
export interface LifecycleAuditEvent {
    id: string;
    at: number;
    action: string;
    teamId: string;
    actor?: string;
    from?: RecordedLifecycleState;
    to?: RecordedLifecycleState;
    generation?: number;
    details?: Record<string, string | number | boolean>;
}
export interface PurgePreviewState {
    tokenHash: string;
    expiresAt: number;
    fingerprint: string;
    policy: PurgePolicy;
    createdAt: number;
    /** Actor that requested the preview; carried into the purge journal if this preview authorises a purge. */
    actor?: string;
}
export interface PurgeContentCounts {
    files: number;
    directories: number;
    bytes: number;
    inboxFiles: number;
    tasks: {
        total: number;
        pending: number;
        claimed: number;
        in_progress: number;
        completed: number;
        failed: number;
        cancelled: number;
    };
    members: {
        total: number;
        active: number;
        removed: number;
    };
}
export interface PendingPurgeState {
    tokenHash: string;
    stagingName: string;
    generation: number;
    startedAt: number;
    bytes: number;
    files: number;
    directories: number;
    counts: PurgeContentCounts;
    policy: PurgePolicy;
    templateId?: string;
    reason: PurgeReason;
    /** Actor that started the purge; carried in the durable journal so recovery attributes it correctly. */
    actor?: string;
}
export interface LifecycleRecord {
    teamId: string;
    state: RecordedLifecycleState;
    pinned: boolean;
    pinnedAt?: number;
    renamedAt?: number;
    originalName?: string;
    archivedAt?: number;
    trashedAt?: number;
    trashReason?: string;
    trashOrigin?: 'live' | 'archived';
    purgePreview?: PurgePreviewState;
    purge?: PendingPurgeState;
    generation: number;
    updatedAt: number;
}
/** Redacted receipt of a permanent purge: never contains names, messages, tasks or member data. */
export interface LifecycleTombstone {
    teamId: string;
    generation: number;
    purgedAt: number;
    reason: PurgeReason;
    bytes: number;
    files: number;
    directories: number;
    /** Only present when keepTemplate was true and the team came from a template. */
    templateId?: string;
    /** Hash of the confirmation token that authorized this purge (idempotent replay only). */
    receiptHash?: string;
}
export interface RetentionSetting {
    retentionDays: number;
    updatedAt: number;
}
export interface LifecycleIndex {
    version: number;
    teams: Record<string, LifecycleRecord>;
    generations: Record<string, number>;
    tombstones: LifecycleTombstone[];
    retention: RetentionSetting | null;
    updatedAt: number;
}
export interface LifecycleIo {
    rename(from: string, to: string): Promise<void>;
    removeTree(path: string): Promise<void>;
}
export interface LifecycleOptions {
    now?: number | (() => number);
    actor?: string;
    /** Host runtime hook: return true while any live session/turn for this team is running. */
    isTeamActive?: (teamId: string, stateRoot: string) => boolean | Promise<boolean>;
    io?: Partial<LifecycleIo>;
    maxScanEntries?: number;
    maxPreviewEntries?: number;
}
export interface TeamLocation {
    canonicalRoot: string;
    state: LifecycleState;
    dir: string;
    team: TeamState;
}
export interface ActivityReport {
    active: boolean;
    reasons: string[];
}
export interface TeamLifecycleView {
    teamId: string;
    name: string;
    state: RecordedLifecycleState;
    location: string;
    pinned: boolean;
    active: boolean;
    activeReasons: string[];
    generation: number;
    templateId?: string;
    createdAt?: number;
    archivedAt?: number;
    trashedAt?: number;
    trashReason?: string;
    trashOrigin?: 'live' | 'archived';
    purgeAfterAt?: number;
    retentionDays: number;
    bytes: number;
    files: number;
    directories: number;
    purging?: {
        stagingPath: string;
        startedAt: number;
        generation: number;
    };
    tombstones: LifecycleTombstone[];
}
export interface LifecycleMutationResult {
    ok: true;
    action: 'rename' | 'pin' | 'unpin' | 'archive' | 'trash' | 'restore';
    changed: boolean;
    teamId: string;
    team: TeamLifecycleView;
}
export interface PurgePreviewPath {
    path: string;
    relativePath: string;
    kind: 'file' | 'directory';
    bytes: number;
}
export interface PurgeRefusal {
    code: 'not_in_trash' | 'team_active' | 'purge_in_progress';
    message: string;
    reasons?: string[];
}
export interface PurgeEffects {
    hidingOnly: false;
    removesHistory: true;
    deletesData: true;
    templateKept: boolean;
    tombstoneKept: boolean;
    auditRemoved: boolean;
    note: string;
}
export interface PurgePreview {
    ok: true;
    teamId: string;
    state: RecordedLifecycleState;
    eligible: boolean;
    refusal?: PurgeRefusal;
    token?: string;
    expiresAt?: number;
    rootPath: string;
    counts: PurgeContentCounts;
    paths: PurgePreviewPath[];
    pathsTruncated: boolean;
    /** Total files + directories + links in the tree before the preview path list was bounded. */
    pathsTotalEntries: number;
    teamName: string;
    pinned: boolean;
    active: boolean;
    activeReasons: string[];
    templateId?: string;
    createdAt?: number;
    archivedAt?: number;
    trashedAt?: number;
    trashReason?: string;
    policy: PurgePolicy;
    effects: PurgeEffects;
}
export interface PurgeResult {
    ok: true;
    action: 'purge';
    teamId: string;
    alreadyPurged: boolean;
    resumed: boolean;
    purgedAt: number;
    generation: number;
    bytesFreed: number;
    files: number;
    directories: number;
    reason: PurgeReason;
    templateId?: string;
    tombstone?: LifecycleTombstone;
    auditPurged: boolean;
}
export interface RetentionCandidate {
    teamId: string;
    name: string;
    trashedAt: number;
    trashedAtSource: 'record' | 'mtime';
    ageMs: number;
    ageDays: number;
    bytes: number;
    files: number;
    directories: number;
    templateId?: string;
    /** True when the directory scan stopped at its entry cap; counts are lower bounds. */
    truncated: boolean;
}
export interface RetentionSelection {
    retentionDays: number;
    retentionMs: number;
    now: number;
    cutoff: number;
    configured: boolean;
    candidates: RetentionCandidate[];
    skipped: {
        pinned: string[];
        active: string[];
        notExpired: number;
    };
    trashTeams: number;
    totalBytes: number;
    totalFiles: number;
}
export interface RetentionRunItem {
    teamId: string;
    status: 'purged' | 'skipped' | 'failed';
    bytesFreed?: number;
    generation?: number;
    code?: string;
    error?: string;
}
export interface RetentionRunResult {
    ok: boolean;
    dryRun: boolean;
    retentionDays: number;
    now: number;
    purged: number;
    failed: number;
    skipped: number;
    bytesFreed: number;
    results: RetentionRunItem[];
    selection?: RetentionSelection;
    policy?: PurgePolicy;
}
export interface RecoveryRunItem {
    teamId: string;
    status: 'completed' | 'failed' | 'skipped';
    bytesFreed?: number;
    generation?: number;
    code?: string;
    error?: string;
}
export interface RecoveryRunResult {
    ok: boolean;
    completed: number;
    failed: number;
    results: RecoveryRunItem[];
}
export interface StorageUsage {
    bytes: number;
    files: number;
    directories: number;
    truncated: boolean;
}
export interface StorageTeamEntry extends StorageUsage {
    teamId: string;
    name: string;
    state: RecordedLifecycleState;
    location: string;
    relativePath: string;
    pinned: boolean;
    active: boolean;
    activeReasons: string[];
    generation: number;
    templateId?: string;
    archivedAt?: number;
    trashedAt?: number;
    purgeAfterAt?: number;
    renameable: boolean;
}
export interface StorageOrphan extends StorageUsage {
    kind: 'orphan_directory' | 'orphan_file' | 'unsafe_symlink' | 'unreferenced_purge_residue' | 'dangling_record';
    relativePath: string;
    reason: string;
    teamId?: string;
}
export interface StorageSharedEntry extends StorageUsage {
    name: string;
    relativePath: string;
}
export interface StorageDashboard {
    workspace?: string;
    stateRoot: string;
    exists: boolean;
    generatedAt: number;
    retention: {
        retentionDays: number;
        configured: boolean;
        updatedAt?: number;
    };
    totals: {
        bytes: number;
        files: number;
        directories: number;
        teams: number;
        liveTeams: number;
        archivedTeams: number;
        trashTeams: number;
        purgingTeams: number;
        pinnedTeams: number;
        orphans: number;
        truncated: boolean;
        /** Size of the lifecycle journal and audit files (records.json + audit.jsonl). */
        metadataBytes: number;
    };
    teams: StorageTeamEntry[];
    orphans: StorageOrphan[];
    shared: StorageSharedEntry[];
}
/** Validate a team id as a canonical single path segment produced by sanitizeKey. */
export declare function assertValidTeamId(teamId: unknown): asserts teamId is string;
/** Validate and normalize a display name. Renames never change the team id. */
export declare function normalizeTeamName(name: unknown): string;
/** Validate retention days: 7, 30, 90 presets or any custom integer of 1..3650 days. */
export declare function validateRetentionDays(value: unknown): number;
/** Normalize purge policy; defaults keep the template reference, keep a redacted tombstone and retain audit. */
export declare function normalizePurgePolicy(input?: unknown): PurgePolicy;
export declare function samePurgePolicy(a: PurgePolicy, b: PurgePolicy): boolean;
/** Read the lifecycle audit log for a workspace (oldest first). */
export declare function readLifecycleAudit(stateRoot: string): Promise<LifecycleAuditEvent[]>;
/** Locate a live, archived or trashed team by id. Live takes precedence on id reuse. */
export declare function locateLifecycleTeam(stateRoot: string, teamId: string): Promise<TeamLocation | undefined>;
/** On-disk quiescence heuristic. A live host check can be supplied through options.isTeamActive. */
export declare function inspectTeamActivity(team: TeamState, stateRoot?: string, options?: LifecycleOptions): Promise<ActivityReport>;
/** Lifecycle view of one team (also reports a pending purge journal entry). */
export declare function getTeamLifecycle(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<TeamLifecycleView>;
/**
 * Rename a team's display name. The team id, directory and history stay put.
 * Allowed for live and archived teams; a trashed team must be restored first.
 */
export declare function renameTeam(stateRoot: string, teamId: string, name: string, options?: LifecycleOptions): Promise<LifecycleMutationResult>;
/** Pin or unpin a team: metadata only, never touches team.json or history. Pinned teams are skipped by retention. */
export declare function setTeamPinned(stateRoot: string, teamId: string, pinned: boolean, options?: LifecycleOptions): Promise<LifecycleMutationResult>;
/**
 * Archive: hide a quiescent team from active lists while preserving its full
 * history under <stateRoot>/archive/<teamId>/ (the existing archive location).
 * Active/running/in-use teams are refused. Repeating archive is idempotent.
 */
export declare function archiveTeam(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<LifecycleMutationResult>;
/**
 * Move a quiescent live or archived team to trash (soft delete). History stays
 * intact and restorable; nothing is deleted here. Active/running/in-use teams
 * are refused. Repeating trash is idempotent.
 */
export declare function trashTeam(stateRoot: string, teamId: string, reason?: string, options?: LifecycleOptions): Promise<LifecycleMutationResult>;
/**
 * Restore a trashed team to where it came from (live, or archive when it was
 * trashed from the archive); restoring an archived team unarchives it to live.
 * Never overwrites an existing live/archived team with the same id.
 */
export declare function restoreTeam(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<LifecycleMutationResult>;
export interface RetentionPolicyView {
    retentionDays: number;
    configured: boolean;
    updatedAt?: number;
    presets: readonly number[];
    minDays: number;
    maxDays: number;
}
/** Read the stored retention policy (fallback 30 days, reported as configured:false). */
export declare function getRetentionPolicy(stateRoot: string): Promise<RetentionPolicyView>;
/** Persist retention days (presets 7/30/90 or a custom integer 1..3650). */
export declare function setRetentionPolicy(stateRoot: string, retentionDays: number, options?: LifecycleOptions): Promise<{
    ok: true;
    retentionDays: number;
    updatedAt: number;
    preset: boolean;
    configured: true;
}>;
export interface RetentionInput {
    /** Overrides the stored policy for this selection/run only. */
    retentionDays?: number;
}
/**
 * Pure scheduled candidate selection: expired, unpinned, quiescent trash
 * teams only. Never mutates storage. Active trash anomalies are listed under
 * skipped.active and are never candidates.
 */
export declare function selectRetentionCandidates(stateRoot: string, input?: RetentionInput & {
    now?: number;
}, options?: LifecycleOptions): Promise<RetentionSelection>;
/** Dry-run retention preview (read-only; alias of selectRetentionCandidates). */
export declare function previewRetention(stateRoot: string, input?: RetentionInput & {
    now?: number;
}, options?: LifecycleOptions): Promise<RetentionSelection>;
export interface RetentionRunInput extends RetentionInput {
    now?: number;
    /** Default true: only list candidates. Set false with confirm:true to purge. */
    dryRun?: boolean;
    confirm?: boolean;
    policy?: PurgePolicyInput;
}
/**
 * Run retention: dry-run by default. Applying requires dryRun:false and
 * confirm:true; it previews and confirms each candidate individually, skips
 * pinned/active entries and reports per-team failures without aborting others.
 */
export declare function runRetention(stateRoot: string, input?: RetentionRunInput, options?: LifecycleOptions): Promise<RetentionRunResult>;
/**
 * Preview a permanent purge. Only a quiescent team in trash is eligible; a
 * live or archived team returns eligible:false (move it to trash first), and
 * an active/in-use team returns eligible:false with reasons. An eligible
 * preview issues a single-use confirmation token (valid 10 minutes) bound to
 * the exact tree fingerprint and purge policy; the raw token is never stored.
 */
export declare function previewPurge(stateRoot: string, teamId: string, policyInput?: PurgePolicyInput, options?: LifecycleOptions): Promise<PurgePreview>;
export interface PurgeConfirmInput {
    token: string;
    confirm?: boolean;
}
/**
 * Confirm a permanent purge. Requires confirm:true and the token from a fresh
 * preview. Re-checks token, expiry, the exact tree fingerprint and runtime /
 * task quiescence before moving the team into purge staging. The move is
 * journaled as state "purging" before any deletion; a failure while deleting
 * leaves the journal and staging intact for resumePurge/recoverPendingPurges.
 * Replaying the same confirmation after completion is an idempotent success.
 */
export declare function confirmPurge(stateRoot: string, teamId: string, input: PurgeConfirmInput, options?: LifecycleOptions): Promise<PurgeResult>;
/** Resume an interrupted purge for one team from its durable journal. */
export declare function resumePurge(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<PurgeResult>;
/**
 * Startup / background recovery: finalize every journaled "purging" team.
 * Removing already-deleted staging is a no-op, so an interrupted finalization
 * (tombstone, generation bump or audit) completes safely. One failure never
 * blocks the others.
 */
export declare function recoverPendingPurges(stateRoot: string, options?: LifecycleOptions): Promise<RecoveryRunResult>;
/**
 * Read-only workspace storage dashboard: every live, archived, trashed and
 * purging team with its real on-disk bytes/files/directories, shared workspace
 * state, and every orphan (unreadable team directories, unexpected files,
 * symlinks, unreferenced purge staging, displaced archive residue, dangling
 * journal records). Links are reported, never followed.
 */
export declare function getStorageDashboard(stateRoot: string, options?: LifecycleOptions): Promise<StorageDashboard>;
