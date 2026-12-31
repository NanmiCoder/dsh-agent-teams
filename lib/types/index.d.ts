/**
 * AgentTeams for DeepSeek Harness.
 *
 * A host-plane plugin that registers the `agent_teams_*` tools and one usage
 * agent-scoped usage section. Each session keeps a stable tool set and core
 * instructions. Existing business tools cover the complete team lifecycle.
 * After installation any session can
 * run multi-agent teamwork through natural language (e.g. "use AgentTeams to research X"):
 * the model creates a team (it becomes the captain), spawns members as
 * durable continuable subagents, breaks the goal into tasks with
 * dependencies, wakes members with messages, relays reports, and collects
 * results.
 *
 * Installation (bundle): `dsh plugin --profile <name> add @nanmicoder/dsh-agent-teams`
 * (or a local path). The bundle patch mounts this plugin row into the host
 * composition; the tools register into the shared `tools` registry and the
 * usage section into the global system prompt, so the plugin needs no realm.
 *
 * @module dsh-agent-teams
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type TeamProfileConfig } from './profiles.ts';
import { type MemberToolPolicy } from './tool-policies.ts';
import { type TeamSecurityConfig } from './team-security.ts';
import type { RuntimeOperationsConfig, RuntimeWorktreesConfig } from './runtime-operations.ts';
import type { ResourceGovernorConfig } from './resource-governor.ts';
import type { ObservabilityConfig } from './runtime-observability.ts';
export declare const name = "agent-teams";
export declare const inject: string[];
/** Plugin configuration. */
export interface Config {
    /**
     * State directory name under the captain's workspace; team state lives at
     * `<workspace>/<stateDir>/<teamId>/` (default `.agent-teams`).
     */
    stateDir?: string;
    /**
     * Override path of the persistent reusable team-template store (default
     * `<DSH_HOME>/agent-teams/templates.json`). The store is shared across
     * workspaces; writes are serialized with a lock file and atomic rename.
     */
    templateStorePath?: string;
    /** `ctx.subagents` provider used to spawn members; must support continuable children and personas (default `spawn`). */
    memberProvider?: string;
    /**
     * Optional model override applied to every member. The id is used verbatim.
     * When the captain's provider does not advertise it, the provider that does
     * is resolved from the live catalogs (only if exactly one advertises it);
     * set `memberLlmProvider` to name the owner explicitly instead.
     */
    memberModel?: string;
    /**
     * LLM provider route that owns `memberModel`. Set this when the member model
     * is served by a different provider than the captain's session; without it
     * the captain's provider is only used if it actually advertises the model,
     * and an ambiguous or unowned model fails with the provider catalogs instead
     * of being silently paired with the captain's route (issue #189).
     * Distinct from `memberProvider`, which is the subagent runtime backend.
     */
    memberLlmProvider?: string;
    /** Prompt injected into member personas and automatic task assignments. */
    executionPrompt?: string;
    /** Plugin-wide fallback route for unavailable member models. */
    fallback?: import('./profiles.ts').TeamModelFallbackConfig;
    /**
     * Member delegation depth cap, relative to the member (default `0`; `0`
     * forbids delegation entirely; `1` permits a member's direct children). The
     * Host's absolute subagent depth budget still applies on top of it and is
     * not raised by this option: a member already occupies Host delegation depth
     * 1, so one further level needs the Host setting `subagent.maxDepth` to be at
     * least 2 as well.
     */
    memberMaxDepth?: number;
    /** Team size cap in members (default `8`). */
    maxMembers?: number;
    /** Named multi-role team profiles. */
    profiles?: Record<string, TeamProfileConfig>;
    /**
     * Reusable per-member tool policies declared by the deployment owner (#59),
     * keyed by policy id. A member selects one by id (`tool_policy` on
     * `agent_teams_add_member`, a plan member, or a profile member row); the
     * Captain model can select an existing policy but never submit raw lists.
     * `allow` keeps only the named global tools (the four coordination tools are
     * always added); `deny` removes the named global tools. Captain-only tools
     * stay denied either way. Built-in reviewer/tester/coder role presets are
     * always available and can be selected by role or explicit id; an owner
     * policy with the same id overrides the built-in preset.
     */
    toolPolicies?: Record<string, MemberToolPolicy>;
    /** Automatic fresh attempts for a task after a terminal transient member failure (default `2`; `0` disables). */
    maxTaskRetries?: number;
    /** First retry delay in milliseconds, doubled for each later retry (default `1000`). */
    retryBaseDelayMs?: number;
    /** Upper bound in milliseconds for any retry delay (default `30000`). */
    retryMaxDelayMs?: number;
    /** Maximum claimed/in-progress tasks at once (default `8`; `0` keeps the legacy unlimited behavior). */
    maxConcurrentTasks?: number;
    /** Prompt-section order for the usage policy (default `117`, after delegation policy). */
    promptSectionOrder?: number;
    /**
     * Register the deterministic `/agent-teams` activation surfaces (the
     * closed-namespace slash command and the plain-text gesture boundary).
     * Disable to keep the natural-language trigger as the only entry point.
     */
    slashCommand?: boolean;
    /**
     * Member action security. `standard` (default) preserves the legacy
     * model-facing tool-policy filters. `hardened` additionally mediates every
     * risky member tool call through a real host approval (fail closed when
     * unavailable), denies composite code tools, and asks the host to confine
     * spawned member sessions to `memberSandbox`. Native tool policies remain
     * filters, never an OS sandbox.
     */
    security?: TeamSecurityConfig;
    /** Optional resource budgets. Omitted means unlimited; warnings and estimates are still reported. Validated by the runtime governor, not by a shell. */
    budgets?: ResourceGovernorConfig;
    /** Optional plugin-owned Git worktrees. Members are bound to returned cwd; this is working-directory isolation, not an OS sandbox. */
    worktrees?: RuntimeWorktreesConfig;
    /** Optional durable operations-governance sidecar settings. */
    operations?: RuntimeOperationsConfig;
    /**
     * Optional runtime observability: correlated TraceStore events and scoped
     * usage budgets (team / project / UTC day). Both are opt-in; omitted keeps
     * the 0.3 behavior with no trace files and no usage ledger.
     */
    observability?: ObservabilityConfig;
}
export declare const Config: z<Config>;
/** The model-facing usage policy: when and how to drive AgentTeams. */
export declare function usageSectionText(toolNames: string, profilesText?: string): string;
export declare function apply(ctx: Context, config: Config): void;
