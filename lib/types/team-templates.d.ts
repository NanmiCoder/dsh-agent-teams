/**
 * Persistent, versioned custom team-template library plus read-only built-ins.
 *
 * A template is a reusable team definition: goal, roster (members with
 * role/persona instructions, model route, fallback, tool policy) and an
 * optional seed DAG carrying the same quality contracts as
 * `agent_teams_create_task`. The store lives outside every workspace so a
 * template saved in one workspace can be staged in another; writes are
 * serialized by an in-process chain plus an exclusive lock file and committed
 * through the same atomic temp-file replacement team state uses.
 *
 * Built-ins are compiled into the plugin and can never be updated or deleted;
 * duplicate them to customize.
 * @module dsh-agent-teams/team-templates
 */
import { type TeamProfileConfig } from './profiles.ts';
import { type ReviewPolicy, type TaskKind, type TeamState } from './types.ts';
/**
 * Schema version written into every stored template and the store file.
 * v2 adds declared variables, immutable revisions and portability metadata;
 * v1 stores/records are still read and are upgraded in memory (their history
 * starts at the version they were stored at).
 */
export declare const TEMPLATE_SCHEMA_VERSION: 2;
/** Hard cap on custom templates held by one store. Built-ins are not counted. */
export declare const MAX_CUSTOM_TEMPLATES = 100;
/** Hard ceiling for template members; the runtime still enforces config.maxMembers when staging. */
export declare const MAX_TEMPLATE_MEMBERS = 16;
export declare const MAX_TEMPLATE_NAME = 120;
export declare const MAX_TEMPLATE_GOAL = 4000;
export declare const MAX_TEMPLATE_DESCRIPTION = 1000;
export declare const MAX_TEMPLATE_PROTOCOL = 4000;
export declare const MAX_TEMPLATE_EXECUTION_PROMPT = 8000;
export declare const MAX_TEMPLATE_ROLE = 2000;
export declare const MAX_TEMPLATE_SUBJECT = 500;
export declare const MAX_TEMPLATE_OBJECTIVE = 4000;
export declare const MAX_TEMPLATE_TEXT = 8000;
export declare const MAX_TEMPLATE_LIST_ITEMS = 64;
export declare const MAX_TEMPLATE_LIST_ITEM = 2000;
export declare const MAX_TEMPLATE_FIELD = 200;
/** Custom template ids: lowercase slug, at most 64 characters. */
export declare const CUSTOM_TEMPLATE_ID_PATTERN: RegExp;
/** Lock file older than this is considered abandoned by a crashed writer. */
export declare const TEMPLATE_LOCK_STALE_MS = 30000;
export declare const TEMPLATE_LOCK_TIMEOUT_MS = 5000;
/** Maximum number of declared variables per template. */
export declare const MAX_TEMPLATE_VARIABLES = 32;
/** Hard cap on one substituted variable value (characters). */
export declare const MAX_TEMPLATE_VARIABLE_VALUE = 4000;
/** Maximum immutable revisions retained per custom template. */
export declare const MAX_TEMPLATE_REVISIONS = 100;
/** Variable names usable as {{name}} placeholders. */
export declare const TEMPLATE_VARIABLE_NAME_PATTERN: RegExp;
export declare const TEMPLATE_VARIABLE_TYPES: readonly ["string", "number", "integer", "boolean", "enum"];
/** Portability package identity and format version. */
export declare const TEMPLATE_PACKAGE_KIND = "agent-teams-template";
export declare const TEMPLATE_PACKAGE_SCHEMA_VERSION = 1;
export declare const TEMPLATE_IMPORT_COLLISION_MODES: readonly ["error", "rename", "overwrite", "skip"];
/** Shared label attached to every dry-run estimate. */
export declare const TEMPLATE_ESTIMATE_BASIS = "Planning estimates only: not a quote, invoice or measured usage.";
export type TemplateSource = 'manual' | 'snapshot';
export type TemplateVariableType = (typeof TEMPLATE_VARIABLE_TYPES)[number];
/** One declared template variable. Values are validated and rendered to text at staging. */
export interface TemplateVariable {
    name: string;
    type: TemplateVariableType;
    description?: string;
    /** True when the variable must be supplied (no default). */
    required: boolean;
    /** Canonical string form of the default; validated against the same rules as supplied values. */
    default?: string;
    /** Allowed values for type "enum". */
    options?: string[];
    /** Regular expression (unanchored) applied to string/enum values. */
    pattern?: string;
    minLength?: number;
    maxLength?: number;
    min?: number;
    max?: number;
}
/** One roster member as stored in a template (canonical profile spelling). */
export interface TeamTemplateMember {
    name: string;
    /** Short persona label; exact reviewer/tester/coder also selects that built-in tool preset. */
    role?: string;
    provider?: string;
    model?: string;
    reasoning_effort?: string;
    /** Persona / instructions injected into this member. */
    executionPrompt?: string;
    fallback?: {
        provider: string;
        model: string;
    };
    /** Configured tool-policy id only; raw tool lists never travel in a template. */
    tool_policy?: string;
}
/** One seed task with an optional quality-gate contract. */
export interface TeamTemplateTask {
    id: string;
    subject: string;
    description?: string;
    assignee: string;
    dependencies: string[];
    kind?: TaskKind;
    round?: number;
    objective?: string;
    inScope?: string[];
    outOfScope?: string[];
    acceptance?: string[];
    verify?: string[];
    deliverables?: string[];
    nonGoals?: string[];
    reviewedTaskId?: string;
    sourceTaskId?: string;
    sourceFindingIds?: string[];
    coverageOf?: string[];
}
/** The reusable definition of a team: goal + roster + optional seed DAG. */
export interface TeamTemplateDefinition {
    goal: string;
    description?: string;
    protocol?: string;
    executionPrompt?: string;
    fallback?: {
        provider: string;
        model: string;
    };
    taskPlanning: 'captain' | 'seed';
    reviewPolicy?: ReviewPolicy;
    members: TeamTemplateMember[];
    tasks: TeamTemplateTask[];
    /** Declared {{name}} variables; omitted when the template declares none. */
    variables?: TemplateVariable[];
}
/** Public template view returned by every read/write tool and route. */
export interface TeamTemplateView {
    id: string;
    name: string;
    builtin: boolean;
    readOnly: boolean;
    schemaVersion: number;
    version: number;
    createdAt?: string;
    updatedAt?: string;
    source?: TemplateSource;
    definition: TeamTemplateDefinition;
}
export type TemplateRevisionAction = 'create' | 'update' | 'rollback' | 'import' | 'clone';
export interface TemplateRevisionOrigin {
    templateId: string;
    version: number;
}
/** One immutable revision. Existing entries are never rewritten; new versions append. */
export interface TemplateRevision {
    version: number;
    createdAt: string;
    action: TemplateRevisionAction;
    name: string;
    definition: TeamTemplateDefinition;
    /** sha256 over the canonical JSON of {name, definition}. */
    digest: string;
    rollbackOf?: number;
    clonedFrom?: TemplateRevisionOrigin;
    note?: string;
}
/** Public revision view; createdAt is absent for the synthetic built-in revision. */
export interface TemplateRevisionView {
    version: number;
    createdAt?: string;
    action: TemplateRevisionAction;
    name: string;
    definition: TeamTemplateDefinition;
    digest: string;
    rollbackOf?: number;
    clonedFrom?: TemplateRevisionOrigin;
    note?: string;
    builtin?: boolean;
}
/** Envelope persisted for each custom template. */
export interface CustomTeamTemplate {
    schemaVersion: typeof TEMPLATE_SCHEMA_VERSION;
    id: string;
    name: string;
    version: number;
    createdAt: string;
    updatedAt: string;
    source: TemplateSource;
    definition: TeamTemplateDefinition;
    /** Append-only history; strictly increasing versions ending at `version`. */
    revisions: TemplateRevision[];
}
export type TeamTemplateErrorCode = 'invalid' | 'not_found' | 'immutable' | 'conflict' | 'limit' | 'busy' | 'io';
/** Typed failure carrying a stable code and the HTTP status routes should use. */
export declare class TeamTemplateError extends Error {
    readonly code: TeamTemplateErrorCode;
    readonly status: number;
    constructor(code: TeamTemplateErrorCode, message: string, status?: number);
}
export interface TemplateStoreOptions {
    /** Override the store file path (tests, embedding). Defaults to $DSH_HOME/agent-teams/templates.json. */
    path?: string;
    /** Roster ceiling applied when validating inputs. Defaults to MAX_TEMPLATE_MEMBERS. */
    maxMembers?: number;
}
/** Resolve the persistent store location. Never workspace-relative. */
export declare function resolveTemplateStorePath(override?: string): string;
/** Derive a stable custom id slug from a template name. */
export declare function templateIdFromName(name: string): string;
/** Replace obvious credential material with a fixed marker. */
export declare function redactTemplateSecrets(text: string): string;
/**
 * Strictly validate and canonicalize a template definition. Profile rules
 * (roster bounds, reserved captain name, provider/model pairing, assignee
 * resolution, acyclic dependencies, quality contracts) are applied by the
 * same resolver plugin profiles use; template-specific text bounds and list
 * limits are enforced here.
 */
export declare function normalizeTemplateDefinition(raw: unknown, maxMembers?: number): TeamTemplateDefinition;
/** sha256 digest over {name, definition} identifying one immutable revision. */
export declare function templateRevisionDigest(name: string, definition: TeamTemplateDefinition): string;
/** All templates: read-only built-ins first, then custom templates sorted by name. */
export declare function listTemplates(options?: TemplateStoreOptions): Promise<TeamTemplateView[]>;
/** Look up one built-in or custom template; undefined when absent. */
export declare function getTemplate(id: string, options?: TemplateStoreOptions): Promise<TeamTemplateView | undefined>;
/** Options accepted when creating a custom template (v2 adds revision provenance). */
export interface CreateTemplateOptions extends TemplateStoreOptions {
    source?: TemplateSource;
    revisionAction?: 'create' | 'import' | 'clone';
    clonedFrom?: TemplateRevisionOrigin;
    note?: string;
}
/** Create a custom template. `input` is `{ id?, name, goal, ...definition }`. */
export declare function createTemplate(input: unknown, options?: CreateTemplateOptions): Promise<TeamTemplateView>;
/** Full replacement update of a custom template; version increments monotonically. */
export declare function updateTemplate(id: string, input: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
/** Copy any template (built-in or custom, optionally a specific revision) into a new custom template at version 1. */
export declare function cloneTemplate(id: string, input?: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
/** Backwards-compatible alias of cloneTemplate; validation messages keep the historical "duplicate." prefix. */
export declare function duplicateTemplate(id: string, input?: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
/** Restore the name and definition of an earlier revision as a new version. History is never rewritten. */
export declare function rollbackTemplate(id: string, input: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
/** Immutable revision history, oldest first. Built-ins expose one synthetic read-only revision. */
export declare function listTemplateRevisions(id: string, options?: TemplateStoreOptions): Promise<TemplateRevisionView[]>;
/** One revision of a built-in or custom template; undefined when the template or version is absent. */
export declare function getTemplateRevision(id: string, version: number, options?: TemplateStoreOptions): Promise<TemplateRevisionView | undefined>;
/** Delete a custom template. Built-ins are immutable and cannot be deleted. */
export declare function deleteTemplate(id: string, options?: TemplateStoreOptions): Promise<{
    id: string;
    deleted: true;
}>;
/**
 * Project a staged or live team onto a reusable template input (`{ name, ...definition }`).
 * Only definition fields are copied: team/member ids, task statuses, attempts,
 * messages, findings, artifacts, outputs and runtime switches never travel.
 * Obvious credential material in free text is redacted. The result is
 * validated against the template schema (including quality contracts).
 */
export declare function snapshotTeamDefinition(team: TeamState, options?: {
    name?: string;
    goal?: string;
}): {
    name: string;
} & TeamTemplateDefinition;
/**
 * Build a profile seed config from a stored template definition so the runtime
 * can stage it through the same `initializeProfileTeam` path as inline plans.
 * Templates that declare variables must be resolved first: pass the user's
 * values (or rely on defaults) here and the definition is resolved strictly —
 * unresolved required variables or invalid values throw instead of staging a
 * literal {{placeholder}} goal.
 */
export declare function templateToProfileConfig(definition: TeamTemplateDefinition, values?: unknown): TeamProfileConfig;
/** List only the immutable built-in templates. */
export declare function builtinTemplates(): TeamTemplateView[];
export type TemplateVariableSource = 'value' | 'default' | 'empty' | 'missing' | 'invalid';
/** Resolution state of one declared variable. */
export interface TemplateVariableState {
    name: string;
    type: TemplateVariableType;
    required: boolean;
    description?: string;
    /** True only when the caller supplied a usable or invalid non-empty value. */
    provided: boolean;
    resolved: boolean;
    source: TemplateVariableSource;
    value?: string;
    error?: string;
}
export type TemplateRenderIssueCode = 'missing_required' | 'invalid_value' | 'unknown_variable' | 'unresolved_placeholder' | 'invalid_definition';
export interface TemplateRenderIssue {
    code: TemplateRenderIssueCode;
    variable?: string;
    path?: string;
    message: string;
}
/** Result of previewing a definition with a set of values. Never contains unresolved required state when ready is true. */
export interface TemplatePreview {
    definition: TeamTemplateDefinition;
    variables: TemplateVariableState[];
    unresolved: string[];
    issues: TemplateRenderIssue[];
    ready: boolean;
    warnings: string[];
}
/**
 * Render a definition with caller values without throwing for missing or
 * invalid individual values: those are reported in issues/unresolved and
 * ready=false, and the offending placeholder stays visible. Structural
 * definition errors and a non-object values argument still throw.
 */
export declare function previewTemplateDefinition(definition: TeamTemplateDefinition, values?: unknown, options?: {
    maxMembers?: number;
}): TemplatePreview;
/**
 * Strict resolution: returns the rendered definition (variables removed) or
 * throws TeamTemplateError('invalid') listing unresolved required variables,
 * invalid values, unknown keys or an invalid rendered result.
 */
export declare function resolveTemplateDefinition(definition: TeamTemplateDefinition, values?: unknown): TeamTemplateDefinition;
/** Preview of a stored template with values; built-ins and custom templates share the shape. */
export interface TemplatePreviewView extends TemplatePreview {
    templateId: string;
    name: string;
    builtin: boolean;
    readOnly: boolean;
    version: number;
}
/** Preview any template by id without staging it. Missing/invalid values are reported, not thrown. */
export declare function previewTemplate(id: string, values?: unknown, options?: TemplateStoreOptions): Promise<TemplatePreviewView>;
export interface TemplateDiffChange {
    /** JSON-pointer-like path, e.g. /members/reviewer/role or /tasks/t2/acceptance. */
    path: string;
    kind: 'added' | 'removed' | 'changed';
    before?: unknown;
    after?: unknown;
}
/**
 * Structural diff between two template definitions. Members are keyed by name,
 * tasks by id and variables by variable name; a whole member/task/variable that
 * appears or disappears is reported at its container path, a changed field at
 * its field path. Output order is deterministic.
 */
export declare function diffTemplateDefinitions(before: TeamTemplateDefinition, after: TeamTemplateDefinition): TemplateDiffChange[];
export interface TemplateRevisionDiffSummary {
    total: number;
    added: number;
    removed: number;
    changed: number;
}
export interface TemplateRevisionDiff {
    templateId: string;
    fromVersion: number;
    toVersion: number;
    identical: boolean;
    changes: TemplateDiffChange[];
    summary: TemplateRevisionDiffSummary;
    from: TemplateRevisionView;
    to: TemplateRevisionView;
}
/** Compare two revisions of one template (built-ins expose revision 1 only). */
export declare function diffTemplateRevisions(id: string, fromVersion: number, toVersion: number, options?: TemplateStoreOptions): Promise<TemplateRevisionDiff>;
export interface TemplatePackageTemplate {
    schemaVersion: typeof TEMPLATE_SCHEMA_VERSION;
    id: string;
    name: string;
    version: number;
    definition: TeamTemplateDefinition;
}
export interface TemplatePackageRedaction {
    applied: boolean;
    fields: string[];
    warning: string | null;
}
export interface TemplatePackageWarning {
    code: string;
    message: string;
}
/** Portable single-template package. Only the head definition travels; history stays local. */
export interface TemplatePackage {
    kind: typeof TEMPLATE_PACKAGE_KIND;
    packageVersion: typeof TEMPLATE_PACKAGE_SCHEMA_VERSION;
    exportedAt: string;
    template: TemplatePackageTemplate;
    redaction: TemplatePackageRedaction;
    warnings: TemplatePackageWarning[];
}
export type TemplateImportCollisionMode = (typeof TEMPLATE_IMPORT_COLLISION_MODES)[number];
export interface ImportTemplatePackageOptions extends TemplateStoreOptions {
    onCollision?: TemplateImportCollisionMode;
    name?: string;
    id?: string;
}
export interface TemplateImportResult {
    action: 'created' | 'updated' | 'renamed' | 'skipped';
    collision: boolean;
    template: TeamTemplateView;
    renamedFrom?: {
        name: string;
        id: string;
    };
    warnings: string[];
}
/** Export one template (built-in or custom) as a portable, secret-redacted package. */
export declare function exportTemplatePackage(id: string, options?: TemplateStoreOptions): Promise<TemplatePackage>;
/**
 * Import a single-template package (object or JSON string). The incoming
 * definition is fully validated and secret-redacted before it touches the
 * store. Id collisions are resolved by onCollision:
 * - error (default): fail with conflict;
 * - rename: import as a new template under a free name and id;
 * - overwrite: append a new revision to the existing custom template;
 * - skip: return the existing template untouched.
 * Built-in templates are never overwritten.
 */
export declare function importTemplatePackage(input: unknown, options?: ImportTemplatePackageOptions): Promise<TemplateImportResult>;
/** USD per one million tokens for a model. Cache rates are accepted for forward compatibility; estimates never assume cache hits. */
export interface TemplateModelRate {
    inputUsdPerMillion: number;
    outputUsdPerMillion: number;
    cacheReadUsdPerMillion?: number;
    cacheWriteUsdPerMillion?: number;
}
/** Model rate table keyed by exact model id (e.g. "gpt-5") or by "provider/model". Model id wins when both exist. */
export type TemplateModelRates = Record<string, TemplateModelRate>;
export interface TemplateEstimateAssumptions {
    inputTokensPerTaskLow: number;
    inputTokensPerTaskHigh: number;
    outputTokensPerTaskLow: number;
    outputTokensPerTaskHigh: number;
    minutesPerTaskLow: number;
    minutesPerTaskHigh: number;
}
export declare const TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS: TemplateEstimateAssumptions;
export interface TemplateDryRunInput {
    /** Values used to render declared variables (same rules as previewTemplate). */
    variables?: unknown;
    /** Optional USD rates per million tokens, see TemplateModelRates. */
    modelRates?: unknown;
    /** Optional overrides of TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS. */
    assumptions?: unknown;
}
export interface TemplateEstimateRoleInfo {
    name: string;
    role: string | null;
    model: string | null;
    provider: string | null;
}
export interface TemplateEstimateModelInfo {
    model: string | null;
    provider: string | null;
    count: number;
}
export interface TemplateEstimateAgents {
    count: number;
    members: TemplateEstimateRoleInfo[];
}
export interface TemplateEstimateTasks {
    count: number;
    /** True only for seed-planned templates, whose task list is fixed by the definition. */
    exact: boolean;
    byAssignee: Record<string, number>;
    byKind: Record<string, number>;
    reason?: string;
}
export interface TemplateEstimateWave {
    /** 1-based dependency wave (wave N+1 runs after wave N). */
    index: number;
    taskIds: string[];
    assignees: string[];
    /** Longest single-assignee queue in the wave at the low/high per-task assumption. */
    lowMinutes: number;
    highMinutes: number;
}
export interface TemplateEstimateTime {
    lowMinutes: number | null;
    highMinutes: number | null;
    byWave: TemplateEstimateWave[];
    note?: string;
    reason?: string;
}
export interface TemplateEstimateCostLine {
    model: string | null;
    provider: string | null;
    /** Which rates key matched (exact model or provider/model), or null when unpriced. */
    rateKey: string | null;
    tasks: number;
    priced: boolean;
    inputUsdPerMillion: number | null;
    outputUsdPerMillion: number | null;
    lowUsd: number | null;
    highUsd: number | null;
}
export interface TemplateEstimateCost {
    currency: 'USD';
    /** True only when every model with assigned tasks has a configured rate. */
    complete: boolean;
    /** Present only when complete; null when any used model is unpriced or nothing can be estimated. */
    lowUsd: number | null;
    highUsd: number | null;
    /** Sum over priced models only, present when at least one used model is priced (may be partial). */
    pricedSubtotalUsd: {
        lowUsd: number;
        highUsd: number;
    } | null;
    byModel: TemplateEstimateCostLine[];
    /** Labels of models with assigned tasks and no configured rate. */
    unpricedModels: string[];
    note: string;
    reason?: string;
}
/** Dry-run result. `estimate: true` and the basis label mark it as a planning estimate, never measured usage. */
export interface TemplateDryRunEstimate extends TemplatePreview {
    estimate: true;
    label: 'estimate';
    basis: typeof TEMPLATE_ESTIMATE_BASIS;
    templateId?: string;
    name?: string;
    version?: number;
    agents: TemplateEstimateAgents;
    roles: TemplateEstimateRoleInfo[];
    models: TemplateEstimateModelInfo[];
    tasks: TemplateEstimateTasks;
    waves: TemplateEstimateWave[];
    time: TemplateEstimateTime;
    cost: TemplateEstimateCost;
    assumptions: TemplateEstimateAssumptions;
}
/**
 * Pure dry-run estimator for a template definition. Renders variables (same
 * rules as previewTemplateDefinition; missing/invalid values are reported in
 * issues/unresolved and ready=false, never thrown), then derives agent, task,
 * wave, duration and cost planning estimates. Nothing is staged, scheduled or
 * billed. Captain-planned templates have no fixed task list, so time and cost
 * are null with a reason. Models without a configured rate leave the cost
 * total null (complete=false); pricedSubtotalUsd still reports the priced part.
 */
export declare function estimateTemplateDryRun(definition: TeamTemplateDefinition, input?: TemplateDryRunInput): TemplateDryRunEstimate;
/** Dry-run one stored template by id (built-in or custom) without staging anything. */
export declare function dryRunTemplate(id: string, input?: TemplateDryRunInput, options?: TemplateStoreOptions): Promise<TemplateDryRunEstimate>;
