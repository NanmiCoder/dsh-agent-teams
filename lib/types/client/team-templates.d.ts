/** Built-in AgentTeams starter templates and pure draft helpers. */
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts';
export type TeamTemplateId = 'research' | 'code' | 'qa';
export interface TeamTemplateAgentSpec {
    readonly roleKey: AgentTeamsLocaleKey;
    readonly taskKey: AgentTeamsLocaleKey;
}
export interface TeamTemplateSpec {
    readonly id: TeamTemplateId;
    readonly titleKey: AgentTeamsLocaleKey;
    readonly taglineKey: AgentTeamsLocaleKey;
    readonly goalKey: AgentTeamsLocaleKey;
    readonly agents: readonly TeamTemplateAgentSpec[];
}
export interface TemplateDraftAgent {
    readonly role: string;
    readonly task: string;
}
export interface TemplateDraft {
    readonly goal: string;
    readonly agents: readonly TemplateDraftAgent[];
}
/** Upper bound for roles edited inside the picker; the inserted text stays editable. */
export declare const MAX_TEMPLATE_AGENTS = 8;
/** Slash command recognised by the backend gesture boundary. */
export declare const AGENT_TEAMS_COMMAND_PREFIX = "/agent-teams ";
export declare const TEAM_TEMPLATES: readonly TeamTemplateSpec[];
export declare function teamTemplateById(id: TeamTemplateId): TeamTemplateSpec;
/** Build an editable draft pre-filled with the template's goal, roles, and tasks. */
export declare function templateDraft(id: TeamTemplateId, t: AgentTeamsTranslate): TemplateDraft;
export declare function updateDraftGoal(draft: TemplateDraft, goal: string): TemplateDraft;
export declare function updateDraftAgent(draft: TemplateDraft, index: number, patch: Partial<TemplateDraftAgent>): TemplateDraft;
export declare function addDraftAgent(draft: TemplateDraft, role: string, task: string): TemplateDraft;
/** Keep at least one agent so every template still describes a team. */
export declare function removeDraftAgent(draft: TemplateDraft, index: number): TemplateDraft;
export declare function isValidTemplateDraft(draft: TemplateDraft): boolean;
/**
 * Turn a draft into an ordinary composer message. The text only *requests* an
 * approval-gated plan from the captain; the client never calls backend tools.
 */
export declare function buildTemplateComposerText(draft: TemplateDraft, t: AgentTeamsTranslate): string;
