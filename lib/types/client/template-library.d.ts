/**
 * Saved team-template library: wire types, browser API client, and the pure
 * studio draft model used by the template picker and team snapshot dialog.
 *
 * This module only talks to the template CRUD routes. It deliberately has no
 * instantiate/create-team/approve/spawn call: inserting a template can only
 * produce text for the editable composer, which the user sends by hand.
 */
import type { AgentTeamsTranslate } from './locales.ts';
/** Base route of the authenticated AgentTeams template library. */
export declare const TEMPLATE_LIBRARY_ROUTE = "/plugins/dsh-agent-teams/templates";
export type StoredTaskPlanning = 'captain' | 'seed';
export type StoredTaskKind = 'requirements' | 'implementation' | 'verification' | 'review' | 'repair' | 'integration' | 'work';
export declare const STORED_TASK_KINDS: readonly StoredTaskKind[];
export interface StoredFallback {
    readonly provider: string;
    readonly model: string;
}
export interface StoredMember {
    readonly name: string;
    readonly role?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly reasoning_effort?: string;
    readonly executionPrompt?: string;
    readonly fallback?: StoredFallback;
    readonly tool_policy?: string;
}
export interface StoredTask {
    readonly id: string;
    readonly subject: string;
    readonly description?: string;
    readonly assignee: string;
    readonly dependencies: readonly string[];
    readonly kind?: StoredTaskKind;
    readonly round?: number;
    readonly objective?: string;
    readonly inScope?: readonly string[];
    readonly outOfScope?: readonly string[];
    readonly acceptance?: string;
    readonly verify?: string;
    readonly deliverables?: readonly string[];
    readonly nonGoals?: readonly string[];
    readonly reviewedTaskId?: string;
    readonly sourceTaskId?: string;
    readonly sourceFindingIds?: readonly string[];
    readonly coverageOf?: string;
}
export interface StoredReviewPolicy {
    readonly requirementsMinRounds?: number;
    readonly requirementsMaxRounds?: number;
    readonly codeMaxRounds?: number;
    readonly maxRepairAttempts?: number;
    readonly requiredReviewers?: readonly string[];
}
export interface StoredDefinition {
    readonly goal: string;
    readonly description?: string;
    readonly protocol?: string;
    readonly executionPrompt?: string;
    readonly fallback?: StoredFallback;
    readonly taskPlanning: StoredTaskPlanning;
    readonly reviewPolicy?: StoredReviewPolicy;
    readonly members: readonly StoredMember[];
    readonly tasks: readonly StoredTask[];
}
export interface StoredTemplateView {
    readonly id: string;
    readonly name: string;
    readonly builtin: boolean;
    readonly readOnly: boolean;
    readonly schemaVersion: number;
    readonly version: number;
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly source?: 'manual' | 'snapshot';
    readonly definition: StoredDefinition;
}
/** Failure shape returned by the template routes; network failures use code 'network'. */
export declare class TemplateRequestError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(message: string, options?: {
        readonly code?: string;
        readonly status?: number;
    });
}
export type TemplateFetch = (input: string, init?: RequestInit) => Promise<Response>;
/** Structurally validate one template view; returns undefined for malformed payloads. */
export declare function parseStoredTemplate(value: unknown): StoredTemplateView | undefined;
/** List built-in and custom templates in server order. */
export declare function listStoredTemplates(fetchImpl?: TemplateFetch): Promise<StoredTemplateView[]>;
export declare function getStoredTemplate(id: string, fetchImpl?: TemplateFetch): Promise<StoredTemplateView>;
/** Write payload sent to create/update. Unknown keys are rejected by the server, so blank optionals are omitted. */
export interface TemplateWritePayload {
    readonly id?: string;
    readonly name: string;
    readonly goal: string;
    readonly description?: string;
    readonly protocol?: string;
    readonly executionPrompt?: string;
    readonly fallback?: StoredFallback;
    readonly taskPlanning: StoredTaskPlanning;
    readonly reviewPolicy?: StoredReviewPolicy;
    readonly members: readonly StoredMember[];
    readonly tasks: readonly StoredTask[];
}
export declare function createStoredTemplate(payload: TemplateWritePayload, fetchImpl?: TemplateFetch): Promise<StoredTemplateView>;
/** Full replacement; the server has no version precondition, so callers must preflight GET and compare `version`. */
export declare function updateStoredTemplate(id: string, payload: TemplateWritePayload, fetchImpl?: TemplateFetch): Promise<StoredTemplateView>;
export declare function deleteStoredTemplate(id: string, fetchImpl?: TemplateFetch): Promise<void>;
export declare function duplicateStoredTemplate(id: string, options?: {
    readonly name?: string;
    readonly id?: string;
}, fetchImpl?: TemplateFetch): Promise<StoredTemplateView>;
export interface SnapshotTeamInput {
    readonly sessionId: string;
    readonly teamId: string;
    readonly name?: string;
    readonly goal?: string;
}
/** Ask the server to snapshot a live team's reusable configuration into a custom template. */
export declare function snapshotTeamTemplate(input: SnapshotTeamInput, fetchImpl?: TemplateFetch): Promise<StoredTemplateView>;
export interface StudioMember {
    name: string;
    role: string;
    provider: string;
    model: string;
    reasoningEffort: string;
    executionPrompt: string;
    toolPolicy: string;
    fallbackProvider: string;
    fallbackModel: string;
}
export interface StudioTask {
    id: string;
    subject: string;
    description: string;
    assignee: string;
    dependencies: string;
    kind: string;
    round: string;
    objective: string;
    inScope: string;
    outOfScope: string;
    acceptance: string;
    verify: string;
    deliverables: string;
    nonGoals: string;
    reviewedTaskId: string;
    sourceTaskId: string;
    sourceFindingIds: string;
    coverageOf: string;
}
export interface StudioReviewPolicy {
    requirementsMinRounds: string;
    requirementsMaxRounds: string;
    codeMaxRounds: string;
    maxRepairAttempts: string;
    requiredReviewers: string;
}
export interface StudioDraft {
    id: string;
    name: string;
    goal: string;
    description: string;
    protocol: string;
    executionPrompt: string;
    taskPlanning: StoredTaskPlanning;
    fallbackProvider: string;
    fallbackModel: string;
    reviewPolicy: StudioReviewPolicy;
    members: StudioMember[];
    tasks: StudioTask[];
}
/** Member ceiling mirrored from the server's default (min(config.maxMembers, 16)). */
export declare const MAX_STUDIO_MEMBERS = 16;
export declare const TEMPLATE_ID_PATTERN: RegExp;
export declare const STUDIO_LIMITS: {
    readonly name: 120;
    readonly goal: 4000;
    readonly description: 1000;
    readonly role: 2000;
    readonly protocol: 4000;
    readonly executionPrompt: 8000;
    readonly taskSubject: 500;
    readonly taskText: 8000;
    readonly listItems: 64;
    readonly listItem: 2000;
    readonly findingId: 120;
    readonly provider: 200;
    readonly model: 120;
    readonly toolPolicy: 200;
    readonly reasoningEffort: 100;
};
export declare function emptyStudioMember(): StudioMember;
export declare function emptyStudioTask(id: string, assignee: string): StudioTask;
export declare function emptyStudioReviewPolicy(): StudioReviewPolicy;
export declare function newStudioDraft(): StudioDraft;
/** Textarea format for free-text lists: one entry per line. */
export declare function splitLineList(value: string): string[];
/** Input format for id lists: comma or newline separated. */
export declare function splitTokenList(value: string): string[];
export declare function studioDraftFromView(view: StoredTemplateView): StudioDraft;
/** Stable identity of a draft's editable content, used for dirty/discard checks. */
export declare function studioFingerprint(draft: StudioDraft): string;
/** Typed patch route for updating one member; renaming a member carries its exact task assignees along. */
export declare function updateStudioMember(draft: StudioDraft, index: number, patch: Partial<StudioMember>): StudioDraft;
export declare function addStudioMember(draft: StudioDraft): StudioDraft;
export declare function removeStudioMember(draft: StudioDraft, index: number): StudioDraft;
export declare function moveStudioMember(draft: StudioDraft, index: number, delta: number): StudioDraft;
export declare function nextStudioTaskId(tasks: readonly StudioTask[]): string;
export declare function addStudioTask(draft: StudioDraft): StudioDraft;
export declare function updateStudioTask(draft: StudioDraft, index: number, patch: Partial<StudioTask>): StudioDraft;
export declare function removeStudioTask(draft: StudioDraft, index: number): StudioDraft;
export declare function moveStudioTask(draft: StudioDraft, index: number, delta: number): StudioDraft;
export declare function updateStudioReviewPolicy(draft: StudioDraft, patch: Partial<StudioReviewPolicy>): StudioDraft;
/** Create-mode copy of a draft (no id; name suffixed) that can be saved as a new template. */
export declare function studioCopyDraft(draft: StudioDraft, suffix?: string): StudioDraft;
/** Convert an already-validated studio draft into the exact strict payload the routes expect. */
export declare function buildTemplatePayload(draft: StudioDraft, options: {
    readonly forCreate: boolean;
}): TemplateWritePayload;
export interface TemplateValidationIssue {
    readonly path: string;
    readonly message: string;
}
/** Friendly pre-flight mirror of the server's schema rules; the server remains authoritative for quality-gate contracts. */
export declare function validateStudioDraft(draft: StudioDraft, t: AgentTeamsTranslate): TemplateValidationIssue[];
/** Merge a saved template while keeping the server's built-in order and sorting only custom templates by name. */
export declare function mergeStoredTemplate(list: readonly StoredTemplateView[], saved: StoredTemplateView): StoredTemplateView[];
/** Case-insensitive search over the reusable template fields. */
export declare function storedTemplateMatches(view: StoredTemplateView, query: string): boolean;
/** Plain calendar date shown next to a template's version. */
export declare function templateDateLabel(view: StoredTemplateView): string;
/** Localized, honest error text for any template request failure. */
export declare function templateErrorMessage(error: unknown, t: AgentTeamsTranslate): string;
/**
 * Build the composer draft for a saved template. The text is only suggestions
 * for the captain and always keeps the approval-required guardrail; it never
 * contains an executable backend tool call.
 */
export declare function buildLibraryComposerText(view: StoredTemplateView, t: AgentTeamsTranslate): string;
