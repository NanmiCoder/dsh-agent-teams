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
/** Schema version written into every stored template and the store file. */
export declare const TEMPLATE_SCHEMA_VERSION: 1;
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
export type TemplateSource = 'manual' | 'snapshot';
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
/** All templates: read-only built-ins first, then custom templates sorted by name. */
export declare function listTemplates(options?: TemplateStoreOptions): Promise<TeamTemplateView[]>;
/** Look up one built-in or custom template; undefined when absent. */
export declare function getTemplate(id: string, options?: TemplateStoreOptions): Promise<TeamTemplateView | undefined>;
/** Create a custom template. `input` is `{ id?, name, goal, ...definition }`. */
export declare function createTemplate(input: unknown, options?: TemplateStoreOptions & {
    source?: TemplateSource;
}): Promise<TeamTemplateView>;
/** Full replacement update of a custom template; version increments monotonically. */
export declare function updateTemplate(id: string, input: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
/** Copy any template (including a built-in) into a new custom template. */
export declare function duplicateTemplate(id: string, input?: unknown, options?: TemplateStoreOptions): Promise<TeamTemplateView>;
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
 */
export declare function templateToProfileConfig(definition: TeamTemplateDefinition): TeamProfileConfig;
/** List only the immutable built-in templates. */
export declare function builtinTemplates(): TeamTemplateView[];
