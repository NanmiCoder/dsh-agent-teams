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

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
// Declaration merges make ctx.subagents and ctx.systemPrompt visible.
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import {
  haltTeamWork,
  stagedPlanApprovedContext,
  registerAgentTeamsTools,
  type StagedPlanMutation,
  type ToolsConfig,
} from './tools.ts'
import { installAgentTeamsGestureBoundary, registerAgentTeamsCommand } from './command.ts'
import { readFile } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectArchivedTeamsActivity, collectTeamsActivity } from './snapshot.ts'
import { findTeamByCaptain, readTeam } from './state.ts'
import { listHostModelCatalog, type ModelSwitchRequest } from './members.ts'
import { RuntimeControlError, type MemberModelChangeInput } from './runtime-control.ts'
import { leadIdentityOfAsync } from './lineage.ts'
import { formatProfilesForPrompt, type TeamProfileConfig } from './profiles.ts'
import { parseToolPolicies, withRoleToolPolicyPresets, type MemberToolPolicy } from './tool-policies.ts'
import { installTeamCapabilities } from './capabilities.ts'
import { agentTeamsSource, observedSessionFormatVersion } from './harness-compat.ts'
import { TEAM_TOOL_NAMES } from './tool-names.ts'
import { workspaceStateRoots } from './workspace-roots.ts'
import { resolveMaxConcurrentTasks, resolveTaskRetryPolicy } from './reliability.ts'
import { canonicalTeamWorkspace } from './workspace-identity.ts'

import { authenticatedWebRoutes, readJsonRequest, RequestBodyError, writeJsonWithEtag, type BrowserRequestGate, type WebRouteHost } from './web-routes.ts'
import { registerTemplateRoutes } from './template-routes.ts'
import { createAgentControlRoutes } from './agent-control-routes.ts'
import { parseTeamSecurityConfig, type TeamSecurityConfig } from './team-security.ts'
import { createSecurityRoute, SECURITY_ROUTE_PATH } from './security-routes.ts'
import { createOperationsRoute, OPERATIONS_ROUTE_PATH } from './runtime-operations-routes.ts'
import type { RuntimeOperationsConfig, RuntimeWorktreesConfig } from './runtime-operations.ts'
import type { ResourceGovernorConfig } from './resource-governor.ts'
import type { ObservabilityConfig } from './runtime-observability.ts'
import { createObservabilityExportRoute, createObservabilityRoute, OBSERVABILITY_EXPORT_ROUTE_PATH, OBSERVABILITY_ROUTE_PATH } from './observability-routes.ts'
import { createControlCenterRoutes } from './control-center-routes.ts'
import { createIntegrationRoute, INTEGRATION_ROUTE_PATH } from './integration-routes.ts'
import { createInsightsRoute, INSIGHTS_ROUTE_PATH } from './insights-routes.ts'
import { createAuditVerifyRoute, AUDIT_VERIFY_ROUTE_PATH } from './audit-verify-routes.ts'
import { createRecoveryRoute, RECOVERY_ROUTE_PATH } from './recovery-routes.ts'
import { registerLifecycleRoutes } from './lifecycle-routes.ts'
import { registerSharedWorkspaceRoutes } from './shared-workspace-routes.ts'
import { registerReportRoutes } from './report-routes.ts'
import { registerSearchRoutes } from './search-routes.ts'
import { registerSupervisionRoutes } from './supervision-routes.ts'
import { registerAutomationRoutes } from './automation-routes.ts'
import { registerIntegrationRoutes as registerRuntimeIntegrationRoutes } from './runtime-integration-routes.ts'
import { AutomationEngine } from './automation.ts'
import { locateLifecycleTeam } from './team-lifecycle.ts'

/** Web-server service key candidates, newest first. */
const WEB_SERVER_KEYS = ['webServer', 'httpServer'] as const
/** Workspace registry service key candidates, newest first. */
const WORKSPACE_KEYS = ['workspaceRegistry', 'workspace'] as const

export const name = 'agent-teams'
export const inject = ['tools', 'llm', 'subagents', 'systemPrompt', 'agents']

/** Plugin configuration. */
export interface Config {
  /**
   * State directory name under the captain's workspace; team state lives at
   * `<workspace>/<stateDir>/<teamId>/` (default `.agent-teams`).
   */
  stateDir?: string
  /**
   * Override path of the persistent reusable team-template store (default
   * `<DSH_HOME>/agent-teams/templates.json`). The store is shared across
   * workspaces; writes are serialized with a lock file and atomic rename.
   */
  templateStorePath?: string
  /** `ctx.subagents` provider used to spawn members; must support continuable children and personas (default `spawn`). */
  memberProvider?: string
  /**
   * Optional model override applied to every member. The id is used verbatim.
   * When the captain's provider does not advertise it, the provider that does
   * is resolved from the live catalogs (only if exactly one advertises it);
   * set `memberLlmProvider` to name the owner explicitly instead.
   */
  memberModel?: string
  /**
   * LLM provider route that owns `memberModel`. Set this when the member model
   * is served by a different provider than the captain's session; without it
   * the captain's provider is only used if it actually advertises the model,
   * and an ambiguous or unowned model fails with the provider catalogs instead
   * of being silently paired with the captain's route (issue #189).
   * Distinct from `memberProvider`, which is the subagent runtime backend.
   */
  memberLlmProvider?: string
  /** Prompt injected into member personas and automatic task assignments. */
  executionPrompt?: string
  /** Plugin-wide fallback route for unavailable member models. */
  fallback?: import('./profiles.ts').TeamModelFallbackConfig
  /**
   * Member delegation depth cap, relative to the member (default `0`; `0`
   * forbids delegation entirely; `1` permits a member's direct children). The
   * Host's absolute subagent depth budget still applies on top of it and is
   * not raised by this option: a member already occupies Host delegation depth
   * 1, so one further level needs the Host setting `subagent.maxDepth` to be at
   * least 2 as well.
   */
  memberMaxDepth?: number
  /** Team size cap in members (default `8`). */
  maxMembers?: number
  /** Named multi-role team profiles. */
  profiles?: Record<string, TeamProfileConfig>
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
  toolPolicies?: Record<string, MemberToolPolicy>
  /** Automatic fresh attempts for a task after a terminal transient member failure (default `2`; `0` disables). */
  maxTaskRetries?: number
  /** First retry delay in milliseconds, doubled for each later retry (default `1000`). */
  retryBaseDelayMs?: number
  /** Upper bound in milliseconds for any retry delay (default `30000`). */
  retryMaxDelayMs?: number
  /** Maximum claimed/in-progress tasks at once (default `8`; `0` keeps the legacy unlimited behavior). */
  maxConcurrentTasks?: number
  /** Prompt-section order for the usage policy (default `117`, after delegation policy). */
  promptSectionOrder?: number
  /**
   * Register the deterministic `/agent-teams` activation surfaces (the
   * closed-namespace slash command and the plain-text gesture boundary).
   * Disable to keep the natural-language trigger as the only entry point.
   */
  slashCommand?: boolean
  /**
   * Member action security. `standard` (default) preserves the legacy
   * model-facing tool-policy filters. `hardened` additionally mediates every
   * risky member tool call through a real host approval (fail closed when
   * unavailable), denies composite code tools, and asks the host to confine
   * spawned member sessions to `memberSandbox`. Native tool policies remain
   * filters, never an OS sandbox.
   */
  security?: TeamSecurityConfig
  /** Optional resource budgets. Omitted means unlimited; warnings and estimates are still reported. Validated by the runtime governor, not by a shell. */
  budgets?: ResourceGovernorConfig
  /** Optional plugin-owned Git worktrees. Members are bound to returned cwd; this is working-directory isolation, not an OS sandbox. */
  worktrees?: RuntimeWorktreesConfig
  /** Optional durable operations-governance sidecar settings. */
  operations?: RuntimeOperationsConfig
  /**
   * Optional runtime observability: correlated TraceStore events and scoped
   * usage budgets (team / project / UTC day). Both are opt-in; omitted keeps
   * the 0.3 behavior with no trace files and no usage ledger.
   */
  observability?: ObservabilityConfig
}

// `z.object()` has an implicit `{}` default in Schemastery.  Fallback routes
// are optional, so model absence explicitly; otherwise a missing route is
// validated as an empty object and fails on the required provider/model keys.
const fallbackRouteConfig = z.union([
  z.object({ provider: z.string().required(), model: z.string().required() }),
  z.const(undefined),
])

// Same Schemastery defaulting trap for a tool policy: an `allow`-only policy
// would materialize `deny: []` and fail a `.min(1)` on an absent list. Model
// each accepted combination explicitly, so a policy that declares only one
// side stays valid while an empty side is still rejected.
const toolPolicyConfig = z.union([
  z.object({ allow: z.array(z.string()).min(1).required(), deny: z.const(undefined) }),
  z.object({ allow: z.const(undefined), deny: z.array(z.string()).min(1).required() }),
  z.object({ allow: z.array(z.string()).min(1).required(), deny: z.array(z.string()).min(1).required() }),
])

const securityModeConfig = z.union([z.const('standard'), z.const('hardened'), z.const(undefined)])
const securitySandboxConfig = z.union([z.const('read-only'), z.const('workspace-write'), z.const('danger-full-access'), z.const(undefined)])

export const Config: z<Config> = z.object({
  stateDir: z.string().default('.agent-teams'),
  security: z.object({ mode: securityModeConfig, memberSandbox: securitySandboxConfig }),
  templateStorePath: z.string(),
  memberProvider: z.string().default('spawn'),
  memberModel: z.string(),
  memberLlmProvider: z.string(),
  executionPrompt: z.string(),
  fallback: fallbackRouteConfig,
  profiles: z.dict(z.object({
    description: z.string(),
    protocol: z.string(),
    executionPrompt: z.string(),
    fallback: fallbackRouteConfig,
    members: z.array(z.object({
      name: z.string().required(),
      role: z.string(),
      provider: z.string(),
      model: z.string(),
      reasoning_effort: z.string(),
      executionPrompt: z.string(),
      fallback: fallbackRouteConfig,
      // Owner-declared tool-policy id this profile member selects (#59).
      tool_policy: z.string(),
    })).min(1).required(),
    taskPlanning: z.union([z.const('captain'), z.const('seed')]),
    reviewPolicy: z.object({
      requirementsMinRounds: z.natural().min(1),
      requirementsMaxRounds: z.natural().min(1),
      codeMaxRounds: z.natural().min(1),
      maxRepairAttempts: z.natural().min(1),
      requiredReviewers: z.array(z.string()),
    }),
    tasks: z.array(z.object({
      id: z.string().required(),
      subject: z.string().required(),
      description: z.string(),
      assignee: z.string(),
      dependencies: z.array(z.string()),
    })),
  })).default({}),
  toolPolicies: z.dict(toolPolicyConfig).default({}),
  memberMaxDepth: z.natural().default(0),
  maxMembers: z.natural().min(1).default(8),
  maxTaskRetries: z.natural().max(100).default(2),
  retryBaseDelayMs: z.natural().min(1).default(1_000),
  retryMaxDelayMs: z.natural().min(1).default(30_000),
  maxConcurrentTasks: z.natural().default(8),
  promptSectionOrder: z.natural().default(117),
  slashCommand: z.boolean().default(true),
  budgets: z.any(),
  worktrees: z.any(),
  operations: z.any(),
  observability: z.any(),
})

/** The model-facing usage policy: when and how to drive AgentTeams. */
export function usageSectionText(toolNames: string, profilesText = ''): string {
  return `AgentTeams captain protocol:
1. Inspect current team state when needed, using agent_teams_status. Continue existing work without duplicating its roster/tasks. Create only when no current team exists, with the user's goal as description and approval="required"; automatic approval requires an explicit request to run immediately. Staged plans never spawn or schedule work.
2. Add each needed role once; members inherit your model route unless another is requested/needed. A requested profile goes to create({profile}); it supplies its roster. Seed profiles also supply tasks; captain-planning profiles require your DAG. Do not duplicate either. Exact role reviewer, tester, or coder automatically selects its built-in tool preset (reviewer: read-only inspection; tester: inspection plus native shell to run tests; coder: inspection plus workspace file read/edit). These presets filter model tool access only; they are not an OS sandbox, and shell or write tools still act with host permissions. A member may select an explicit policy id instead via tool_policy on add_member, a plan member, or a profile member: built-in presets or owner-declared ids; an explicit id always overrides the role, and an owner id with a built-in name overrides that preset. You can never pass raw allow/deny lists.
3. Build the complete smallest useful DAG while staged. For an ordinary research/audit plan, pass the roster and dependency graph together in create({plan:{members,tasks}}) to avoid repeated setup rounds. Every task needs a subject; pass kind and assignee explicitly when the plan specifies them. Titles, descriptions and member roles do not set these fields. Dependencies represent prerequisites. Give every required contributor a task or explicit message. Present the plan and end your turn for review; never approve in that planning turn. Approve only after a later explicit user approval or the Web action.
4. Respect Web approve/return/discard control messages. On return, ask what to change before editing; after the answer, use one atomic agent_teams_edit_plan batch (edit downstream references before removals), summarize and await review again. Never inspect or edit .agent-teams state files or plugin source code to revise plans. Discard does not authorize a replacement.
5. The scheduler dispatches ready tasks after approval. Delegate; do not duplicate slow work or send messages merely to start a stage. Handle reports/user work, then yield when waiting is all that remains: reports wake you automatically. Use status after a delivery or user request, never busy-poll or wait for unassigned members.
6. Tasks carry attempt_id capabilities. Use the current attempt_id; stale means ownership changed. Pause members only on explicit request; later guidance via send_message continues that same attempt. Retry, transfer or take over through reassign_task first; it revokes the old attempt and waits for quiescence. Prefer a member. Captain implementation/review takeover requires a user request. Every takeover is one ready task at a time, finished in this turn; never yield with captain-owned work open. Transient terminal member failures automatically retry the same durable task on the same member, up to maxTaskRetries fresh attempts with exponential backoff. Permanent failures and exhausted retries stay failed for reassign_task. maxConcurrentTasks limits how many tasks run at once; extra ready work waits as pending and is dispatched when a slot frees.
7. In a running team, correct never-started pending tasks with edit_plan update_task; preserve dependency and ownership contracts instead of cancelling and recreating the graph. A captain can cancel a never-started pending task directly. Active attempts still require reassign_task. Quality kinds (requirements, implementation, verification, review, repair, integration) require objective + acceptance; implementation/repair also require inScope + verify. Derive paths/commands from the workspace/profile, never assume src/ or pnpm test. Review/requirements complete only with verdict=pass; needs_revision/reject fail with findings. Never approve your own implementation or ask for a deliberate failure. When a quality contract itself is wrong (a verify command that cannot pass, an inScope that forbids the file the objective requires), fix it with agent_teams_amend_task — captain-only, non-terminal tasks only, frozen after a passing review, and every amendment is recorded in the task's revisions ledger — instead of letting the worker dead-lock or game the gate.
8. When full quality mode is requested: requirements → implementation → verification → review → integration. Plan the entire DAG while staged, including implementation before requirements finishes and integration depending on review round 1. Failed review automatically adds repair + next review and rewires pending downstream gates. Do not recreate this loop, omit integration or depend on a failed task. Review acceptance judges the latest implementation. Do not put smoke-test scripts into task instructions.
9. Halted means the user stopped work (including the captain turn). Resume only on a later explicit user request with a reason, via agent_teams_resume or create_task({resume:true,resumeReason}); creating tasks alone never resumes. Escalated means the review loop hit its limit, not a halt. Deployment requires explicit user confirmation.
10. Wait for all required tasks to be terminal and members idle/ready, present results, then delete/archive unless the user wants to continue. Never discard unfinished work without authorization.
11. Per-agent controls: when the user asks to message, stop, or retry one teammate, use agent_teams_agent_controls first to inspect eligible actions and blockers. agent_teams_send_message directs guidance to one member without pausing the rest; send a stable requestId when repeating the same intent so the control is idempotent. agent_teams_stop_member cancels only that member's unfinished tasks, revokes their attempts, interrupts its live turn and leaves other members running; it does not pause the team. Use agent_teams_retry_task for one failed/cancelled task or agent_teams_retry_member for all retryable work of one member; completed/running/pending tasks need other actions. Supply request_id for UI retries of the same intent. Never retry in a paused, halted or staged team without the explicit resume/approval path.
12. Reusable team templates: inspect saved blueprints with agent_teams_list_templates and agent_teams_get_template. Save one from scratch with agent_teams_save_template (name + goal + members + tasks) or snapshot the team you currently lead with team_id; pass template_id to update an existing custom template, or use agent_teams_delete_template for custom templates. Built-in templates are read-only reference blueprints — duplicate them through the Web API before customizing. agent_teams_create_from_template always produces a STAGED draft with approval=\"required\": never approve it, spawn members or start work yourself; present the draft and end your turn for the user's review. Snapshots keep the goal, roster instructions/routes/tool policy, and bounded task quality contracts only — never team/member IDs, runtime status, messages, artifacts or secrets.
13. Member security: native tool-policy presets filter which tools members may call; they are not an OS sandbox. Owner-configured security.mode="hardened" mediates risky member tool calls (shell, filesystem write/edit/apply_patch, network and unknown tools) through the host approval service and fails closed when approval or audit is unavailable; composite run_code is denied. Built-in shell/file tools still act on the host under the host's filesystem sandbox; this does not isolate network or processes. Never claim member actions were approved unless the host actually allowed them. Audit metadata is bounded and redacted; never put credentials in messages or tool arguments expecting audit redaction.
Tools: ${toolNames}${profilesText === '' ? '' : `\n\n${profilesText}`}`
}

export function apply(ctx: Context, config: Config): void {
  // Validate recovery knobs once at mount, including cross-field delay bounds.
  const retryPolicy = resolveTaskRetryPolicy({
    maxTaskRetries: config.maxTaskRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    retryMaxDelayMs: config.retryMaxDelayMs,
  })
  const maxConcurrentTasks = resolveMaxConcurrentTasks(config.maxConcurrentTasks)
  const securityConfig = parseTeamSecurityConfig(config.security)
  const resolved: ToolsConfig = {
    stateDir: config.stateDir ?? '.agent-teams',
    security: securityConfig,
    budgets: config.budgets,
    worktrees: config.worktrees,
    operations: config.operations,
    observability: config.observability,
    templateStorePath: config.templateStorePath,
    memberProvider: config.memberProvider ?? 'spawn',
    memberModel: config.memberModel,
    memberLlmProvider: config.memberLlmProvider,
    executionPrompt: config.executionPrompt,
    fallback: config.fallback,
    memberMaxDepth: config.memberMaxDepth ?? 0,
    maxMembers: config.maxMembers ?? 8,
    maxTaskRetries: retryPolicy.maxRetries,
    retryBaseDelayMs: retryPolicy.baseDelayMs,
    retryMaxDelayMs: retryPolicy.maxDelayMs,
    maxConcurrentTasks,
    profiles: config.profiles ?? {},
    // Owner configuration is validated once, at mount: an empty or malformed
    // policy must never reach a member creation path.
    toolPolicies: withRoleToolPolicyPresets(parseToolPolicies(config.toolPolicies)),
  }

  // Provider registration is a sibling plugin's effect (`subagent-spawn` /
  // `subagent-fork` rows), which can land after this mount under the Loader's
  // concurrent activation — so capability validation happens at the first
  // member spawn (`spawnMember`), the earliest point the provider list is
  // settled, rather than here.

  const agentTeamsRuntime = registerAgentTeamsTools(ctx, resolved)
  installTeamCapabilities(ctx, {
    stateDir: resolved.stateDir,
    isPendingMember: agentTeamsRuntime.isPendingMember,
    order: config.promptSectionOrder,
    // Keep the bounded profile directory available without extra tool calls.
    // installTeamCapabilities snapshots this once; no business state rewrites it.
    captainPrompt: () => usageSectionText(TEAM_TOOL_NAMES.join(', '), formatProfilesForPrompt(config.profiles)),
  })

  // Deterministic activation surfaces: the closed-namespace `/agent-teams`
  // host command (surfaces in the Web GUI slash menu via the Harness
  // ui-commands client) and the plain-text gesture boundary for surfaces
  // without command adjudication (headless CLI). Both default on; a profile
  // can disable them to keep the natural-language trigger exclusive.
  //
  // `commands` is registered lazily (not a required inject): it ships in the
  // base bundle of every standard profile, but a minimal composition that
  // omits the command registry keeps the plugin fully functional — the fiber
  // never pends on it and simply never gains the slash command.
  if (config.slashCommand ?? true) {
    ctx.inject(['commands'], (commandCtx) => {
      registerAgentTeamsCommand(commandCtx, () => config.profiles ?? {})
    })
    installAgentTeamsGestureBoundary(ctx, () => config.profiles ?? {})
  }

  // The activity panel data/artwork routes need the Web server and the
  // workspace registry, which headless profiles do not mount; under
  // concurrent activation they may also bind after this plugin. Register the
  // routes lazily: try now, then on each service binding event. In a webless
  // profile the plugin stays tool-only and never blocks boot.
  let webRegistered = false
  const registerWebSurface = (): void => {
    if (webRegistered) return
    const rawWebServer = (ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1])) as WebRouteHost | undefined
    const workspaceRegistry = (ctx.get(WORKSPACE_KEYS[0]) ?? ctx.get(WORKSPACE_KEYS[1])) as WorkspaceRegistry | undefined
    if (rawWebServer === undefined || workspaceRegistry === undefined) return
    const webServer = authenticatedWebRoutes(rawWebServer, () => ctx.get('connection') as BrowserRequestGate | undefined)
    webRegistered = true

    // Activity panel data route: the browser floater polls this for team
    // snapshots (disk truth + live subagent activity). Mirrors the Claude
    // Code desktop watcher's server-side snapshot pattern.
    ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-agent-teams/state',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const captainSessionId = url.searchParams.get('session')?.trim() || undefined
      // The panel audits the same current bytes as agent_teams_status, so it
      // cannot advertise a passing gate over a changed revision (#161).
      const roots = workspaceStateRoots(workspaceRegistry, resolved.stateDir)
      // ?archived=1 serves teams moved to archive/ (post-delete review).
      const snapshots = url.searchParams.get('archived') === '1'
        ? await collectArchivedTeamsActivity(ctx, roots, captainSessionId)
        : await collectTeamsActivity(ctx, roots, captainSessionId, url.searchParams.get('summary') === '1')
      writeJsonWithEtag(req, res, JSON.stringify({ teams: snapshots }))
    },
  }), 'agent-teams: activity route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/halt',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        let payload: Record<string, unknown>
        try {
          payload = await readJsonRequest(req)
        } catch (error: unknown) {
          res.writeHead(error instanceof RequestBodyError ? error.status : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid request body' }))
          return
        }
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        const teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
        if (sessionId === '' || teamId === '') {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'sessionId and teamId are required' }))
          return
        }
        const captain = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
        if (captain === undefined) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'captain session is not attached' }))
          return
        }
        // Routes and live member status events must share one state root and lock key even when the host spells the primary checkout through an alias (8.3 short path, junction, symlink).
        const workspace = canonicalTeamWorkspace(captain.session.header.cwd ?? process.cwd())
        const stateRoot = join(workspace, resolved.stateDir)
        const team = await findTeamByCaptain(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session))
        if (team === undefined || team.id !== teamId) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'team not found for this captain' }))
          return
        }
        try {
          const result = await haltTeamWork({
            ctx,
            stateRoot,
            teamId,
            captain,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: halt failed for ${teamId}: ${String(error)}`)
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'failed to stop the team' }))
        }
      },
    }), 'agent-teams: halt route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/plan',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        let payload: Record<string, unknown>
        try {
          payload = await readJsonRequest(req)
        } catch (error: unknown) {
          res.writeHead(error instanceof RequestBodyError ? error.status : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid request body' }))
          return
        }
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
        const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : ''
        const action = typeof payload['action'] === 'string' ? payload['action'] : ''
        if (sessionId === '' || teamId === '' || action === '') {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'sessionId, teamId, and action are required' }))
          return
        }
        const captain = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
        if (captain === undefined) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'captain session is not attached' }))
          return
        }
        const workspace = canonicalTeamWorkspace(captain.session.header.cwd ?? process.cwd())
        const stateRoot = join(workspace, resolved.stateDir)
        const team = await findTeamByCaptain(stateRoot, captain.id, await leadIdentityOfAsync(ctx, captain.session))
        if (team === undefined || team.id !== teamId) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'team not found for this captain' }))
          return
        }
        try {
          if (action === 'approve') {
            const approved = await agentTeamsRuntime.approveStagedTeam(captain, teamId)
            // The browser receives the HTTP result, so the model needs its own
            // control message. steer wakes an idle captain or joins its next
            // step; the tool approve path already returns to the model itself.
            try {
              captain.steer(createUserMessage({
                content: [{ type: 'text', text: stagedPlanApprovedContext(team.name) }],
                source: agentTeamsSource({ kind: 'agent-teams' }, observedSessionFormatVersion(captain)),
              }))
            } catch (error) {
              // Approval is already committed. Do not report a failed approval
              // and invite a retry that could duplicate the user's action.
              ctx.logger.warn(`agent-teams: approval notification failed for ${teamId}: ${String(error)}`)
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'running', ...approved }))
            return
          }
          if (action === 'continue') {
            const continued = await agentTeamsRuntime.continueStagedPlanning(captain, teamId)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'staged', review: 'awaiting_feedback', ...continued }))
            return
          }
          if (action === 'discard') {
            const discarded = await agentTeamsRuntime.discardStagedTeam(captain, teamId)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'archived', ...discarded }))
            return
          }
          const dependencies = Array.isArray(payload['dependencies'])
            ? payload['dependencies'].filter((item): item is string => typeof item === 'string')
            : []
          let mutation: StagedPlanMutation
          if (action === 'update_member') {
            if (typeof payload['memberName'] !== 'string'
              || typeof payload['provider'] !== 'string'
              || typeof payload['model'] !== 'string') throw new Error('memberName, provider, and model are required')
            mutation = {
              action,
              memberName: payload['memberName'],
              provider: payload['provider'],
              model: payload['model'],
              ...typeof payload['role'] === 'string' || payload['role'] === null ? { role: payload['role'] as string | null } : {},
              ...typeof payload['reasoningEffort'] === 'string' || payload['reasoningEffort'] === null
                ? { reasoningEffort: payload['reasoningEffort'] as string | null }
                : {},
              ...typeof payload['executionPrompt'] === 'string' || payload['executionPrompt'] === null
                ? { executionPrompt: payload['executionPrompt'] as string | null }
                : {},
              ...typeof payload['tool_policy'] === 'string' ? { toolPolicy: payload['tool_policy'] } : {},
            }
          } else if (action === 'update_task') {
            if (typeof payload['taskId'] !== 'string' || typeof payload['subject'] !== 'string') {
              throw new Error('taskId and subject are required')
            }
            mutation = {
              action,
              taskId: payload['taskId'],
              subject: payload['subject'],
              dependencies,
              ...typeof payload['description'] === 'string' || payload['description'] === null
                ? { description: payload['description'] as string | null }
                : {},
              ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
                ? { assignee: payload['assignee'] as string | null }
                : {},
            }
          } else if (action === 'add_task') {
            if (typeof payload['subject'] !== 'string') throw new Error('subject is required')
            mutation = {
              action,
              subject: payload['subject'],
              dependencies,
              ...typeof payload['description'] === 'string' || payload['description'] === null
                ? { description: payload['description'] as string | null }
                : {},
              ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
                ? { assignee: payload['assignee'] as string | null }
                : {},
            }
          } else if (action === 'remove_task') {
            if (typeof payload['taskId'] !== 'string') throw new Error('taskId is required')
            mutation = { action, taskId: payload['taskId'] }
          } else {
            throw new Error(`unknown plan action "${action}"`)
          }
          const updated = await agentTeamsRuntime.updateStagedPlan(captain, teamId, mutation)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true, phase: updated.phase, members: updated.members.length, tasks: updated.tasks.length }))
        } catch (error: unknown) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'plan operation failed' }))
        }
      },
    }), 'agent-teams: plan route')

    const writeJsonError = (
      res: import('node:http').ServerResponse,
      status: number,
      message: string,
      extra?: Record<string, unknown>,
    ): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: message, ...extra }))
    }

    const writeControlError = (res: import('node:http').ServerResponse, error: unknown, fallbackMessage: string): void => {
      if (error instanceof RuntimeControlError) {
        const extra: Record<string, unknown> = {}
        if (error.revision !== undefined) extra['revision'] = error.revision
        if (error.code !== undefined) extra['code'] = error.code
        if (error.details !== undefined) extra['details'] = error.details
        writeJsonError(res, error.status, error.message, extra)
        return
      }
      writeJsonError(res, 500, fallbackMessage, { code: 'internal_error' })
    }

    const resolveTeamTarget = async (
      sessionId: string,
      teamId: string,
    ): Promise<{ workspace: string; stateRoot: string; captain?: import('@deepseek-ai/dsh-agent').Agent } | undefined> => {
      const liveCaptain = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
      if (liveCaptain !== undefined) {
        const workspace = canonicalTeamWorkspace(liveCaptain.session.header.cwd ?? process.cwd())
        const stateRoot = join(workspace, resolved.stateDir)
        const team = await findTeamByCaptain(stateRoot, liveCaptain.id, await leadIdentityOfAsync(ctx, liveCaptain.session))
        if (team !== undefined && team.id === teamId) {
          return { workspace, stateRoot, captain: liveCaptain }
        }
      }
      // Cross-workspace / post-restart fallback for TeamConsole actions when the
      // captain session is currently cold. Match the exact teamId + captainSessionId.
      for (const root of workspaceStateRoots(workspaceRegistry, resolved.stateDir)) {
        try {
          const team = await readTeam(root.stateRoot, teamId)
          if (team !== undefined && team.captainSessionId === sessionId) {
            return { workspace: root.workspacePath, stateRoot: root.stateRoot, captain: liveCaptain }
          }
        } catch {
          continue
        }
      }
      return undefined
    }

    const readPostControlTarget = async (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): Promise<{ payload: Record<string, unknown>; sessionId: string; teamId: string; target: { workspace: string; stateRoot: string; captain?: import('@deepseek-ai/dsh-agent').Agent } } | undefined> => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
        res.end()
        return undefined
      }
      let payload: Record<string, unknown>
      try {
        payload = await readJsonRequest(req)
      } catch (error: unknown) {
        writeJsonError(res, error instanceof RequestBodyError ? error.status : 400, error instanceof Error ? error.message : 'invalid request body')
        return undefined
      }
      const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
      const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : ''
      if (sessionId === '' || teamId === '') {
        writeJsonError(res, 400, 'sessionId and teamId are required')
        return undefined
      }
      const target = await resolveTeamTarget(sessionId, teamId)
      if (target === undefined) {
        writeJsonError(res, 404, 'team not found for this captain')
        return undefined
      }
      return { payload, sessionId, teamId, target }
    }

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/models',
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
          res.end()
          return
        }
        try {
          const catalog = await listHostModelCatalog(ctx)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(catalog))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: model catalog route failed: ${String(error)}`)
          writeJsonError(res, 500, 'failed to load model catalog')
        }
      },
    }), 'agent-teams: models route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/pause',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        const expectedRevision = typeof parsed.payload['expectedRevision'] === 'number' && Number.isSafeInteger(parsed.payload['expectedRevision'])
          ? parsed.payload['expectedRevision']
          : undefined
        try {
          const result = await agentTeamsRuntime.pauseTeam({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            captain: parsed.target.captain,
            expectedRevision,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: pause failed for ${parsed.teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to pause team')
        }
      },
    }), 'agent-teams: pause route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/resume',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        const expectedRevision = typeof parsed.payload['expectedRevision'] === 'number' && Number.isSafeInteger(parsed.payload['expectedRevision'])
          ? parsed.payload['expectedRevision']
          : undefined
        const requestId = typeof parsed.payload['requestId'] === 'string' && parsed.payload['requestId'].trim() !== ''
          ? parsed.payload['requestId'].trim()
          : undefined
        const reason = typeof parsed.payload['reason'] === 'string' && parsed.payload['reason'].trim() !== ''
          ? parsed.payload['reason'].trim()
          : undefined
        try {
          const result = await agentTeamsRuntime.resumeTeam({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            captain: parsed.target.captain,
            expectedRevision,
            requestId,
            reason,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: resume failed for ${parsed.teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to resume team')
        }
      },
    }), 'agent-teams: resume route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/member-model',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        const expectedRevision = typeof parsed.payload['expectedRevision'] === 'number' && Number.isSafeInteger(parsed.payload['expectedRevision'])
          ? parsed.payload['expectedRevision']
          : undefined
        const parseRoute = (raw: unknown): ModelSwitchRequest | undefined => {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
          const rec = raw as Record<string, unknown>
          if (typeof rec['provider'] !== 'string' || typeof rec['model'] !== 'string') return undefined
          const effort = typeof rec['reasoningEffort'] === 'string' || rec['reasoningEffort'] === null
            ? rec['reasoningEffort'] as string | null
            : undefined
          return { provider: rec['provider'], model: rec['model'], ...effort === undefined ? {} : { reasoningEffort: effort } }
        }
        const captainModel = parseRoute(parsed.payload['captainModel'])
        const members: MemberModelChangeInput[] = []
        if (Array.isArray(parsed.payload['members'])) {
          for (const item of parsed.payload['members']) {
            if (typeof item !== 'object' || item === null || Array.isArray(item)) {
              writeJsonError(res, 400, 'each entry in members must be an object')
              return
            }
            const rec = item as Record<string, unknown>
            const route = parseRoute(rec)
            if (typeof rec['memberName'] !== 'string' || route === undefined) {
              writeJsonError(res, 400, 'each member entry requires memberName, provider, and model')
              return
            }
            members.push({ memberName: rec['memberName'], ...route })
          }
        } else if (typeof parsed.payload['memberName'] === 'string') {
          const single = parseRoute(parsed.payload)
          if (single === undefined) {
            writeJsonError(res, 400, 'provider and model are required')
            return
          }
          members.push({ memberName: parsed.payload['memberName'], ...single })
        }
        try {
          const result = await agentTeamsRuntime.switchModels({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            captain: parsed.target.captain,
            expectedRevision,
            captainModel,
            members,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: model switch failed for ${parsed.teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to switch team models')
        }
      },
    }), 'agent-teams: member-model route')

    for (const route of createAgentControlRoutes({
      runtime: agentTeamsRuntime,
      resolveTeamTarget,
      warn: (message) => ctx.logger.warn(message),
    })) {
      ctx.effect(() => webServer.register({ kind: 'exact', path: route.path, handler: route.handler }), route.label)
    }

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/reassign',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        const taskId = typeof parsed.payload['taskId'] === 'string' ? parsed.payload['taskId'].trim() : ''
        const assignee = typeof parsed.payload['assignee'] === 'string' ? parsed.payload['assignee'].trim() : ''
        const reason = typeof parsed.payload['reason'] === 'string' ? parsed.payload['reason'].trim() : undefined
        if (taskId === '' || assignee === '') {
          writeJsonError(res, 400, 'taskId and assignee are required')
          return
        }
        try {
          const result = await agentTeamsRuntime.reassignTask({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            captain: parsed.target.captain,
            taskId,
            assignee,
            reason,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: task reassign failed for ${parsed.teamId}/${taskId}: ${String(error)}`)
          writeControlError(res, error, 'failed to reassign task')
        }
      },
    }), 'agent-teams: reassign route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/archive',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        try {
          const result = await agentTeamsRuntime.archiveTeam({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            captain: parsed.target.captain,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: archive failed for ${parsed.teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to archive team')
        }
      },
    }), 'agent-teams: archive route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-agent-teams/compact',
      handler: async (req, res) => {
        const parsed = await readPostControlTarget(req, res)
        if (parsed === undefined) return
        const memberName = typeof parsed.payload['memberName'] === 'string' ? parsed.payload['memberName'].trim() : ''
        if (memberName === '') {
          writeJsonError(res, 400, 'memberName is required')
          return
        }
        try {
          const result = await agentTeamsRuntime.compactMember({
            workspace: parsed.target.workspace,
            teamId: parsed.teamId,
            memberName,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`agent-teams: compact failed for ${parsed.teamId}/${memberName}: ${String(error)}`)
          writeControlError(res, error, 'failed to compact member session')
        }
      },
    }), 'agent-teams: compact route')

  // Whale mascot artwork: serve the packaged V2 role/action images to the
  // activity panel. An explicit allowlist guards the route (no path
  // traversal); the images ship with the bundle (files: assets/).
  const artDir = fileURLToPath(new URL('../assets/agent-teams/', import.meta.url))
  const ART_ALLOWLIST = new Set([
    'team-lead-v2.png',
    'member-researcher-v2.png', 'member-engineer-v2.png',
    'member-qa-v2.png', 'member-designer-v2.png',
    'member-security-v2.png', 'member-docs-v2.png',
    'member-data-v2.png', 'member-operator-v2.png',
    'action-working-v2.png', 'action-thinking-v2.png',
    'action-reporting-v2.png', 'action-celebrating-v2.png',
    'action-sleeping-v2.png', 'action-sending-v2.png',
  ])
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/plugins/dsh-agent-teams/assets',
    handler: async (req, res) => {
      let name: string
      try {
        name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.split('/').pop() ?? '')
      } catch {
        // Malformed percent-encoding: treat as an unknown asset, not a 400.
        res.writeHead(404)
        res.end()
        return
      }
      if (!ART_ALLOWLIST.has(name)) {
        res.writeHead(404)
        res.end()
        return
      }
      try {
        const data = await readFile(join(artDir, name))
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=86400',
        })
        res.end(data)
      } catch (error: unknown) {
        ctx.logger.warn(`agent-teams: artwork read failed for ${name}: ${String(error)}`)
        res.writeHead(404)
        res.end()
      }
      },
    }), 'agent-teams: artwork route')

    // Team template library API (authenticated): list/create/update/duplicate/
    // delete/instantiate plus snapshot of the team a live captain leads.
    ctx.effect(() => registerTemplateRoutes(webServer, agentTeamsRuntime, {
      getCaptain: sessionId => ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId),
      store: {
        ...resolved.templateStorePath === undefined ? {} : { path: resolved.templateStorePath },
        maxMembers: resolved.maxMembers,
      },
    }, ctx.logger), 'agent-teams: template routes')
    // Read-only member security / sandbox capability / redacted audit snapshot.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: SECURITY_ROUTE_PATH,
      handler: createSecurityRoute({ runtime: agentTeamsRuntime, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: security route')
    // Authenticated operations API: budget/worktree read models and explicit
    // checkpoint, integration, cleanup and recovery actions. No implicit force.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: OPERATIONS_ROUTE_PATH,
      handler: createOperationsRoute({ runtime: agentTeamsRuntime, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: operations route')
    // Authenticated observability API (read-only): correlated trace query and
    // canonical bundle export plus the durable scoped usage budget report.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: OBSERVABILITY_ROUTE_PATH,
      handler: createObservabilityRoute({ observability: agentTeamsRuntime.observability, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: observability route')
    ctx.effect(() => webServer.register({
      kind: 'exact', path: OBSERVABILITY_EXPORT_ROUTE_PATH,
      handler: createObservabilityExportRoute({ observability: agentTeamsRuntime.observability, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: observability export route')    // Authenticated owner control center: durable message threads, staged
    // instruction revisions and the notification feed. Every handler is wrapped
    // by authenticatedWebRoutes above; no member-only caller may mutate here.
    for (const route of createControlCenterRoutes({
      resolveTeamTarget,
      controlCenter: (target, teamId) => agentTeamsRuntime.controlCenter({ workspace: target.workspace, teamId }),
      fallbackPolicy: {
        list: input => agentTeamsRuntime.fallbackPolicies(input),
        update: input => agentTeamsRuntime.updateMemberFallbackPolicy(input),
      },
      warn: message => ctx.logger.warn(message),
    })) {
      ctx.effect(() => webServer.register({ kind: 'exact', path: route.path, handler: route.handler }), route.label)
    }
    // Authenticated owner integration queue: explicit proof, revision-bound
    // approval and integration only. No route auto-approves or creates remote PRs.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: INTEGRATION_ROUTE_PATH,
      handler: createIntegrationRoute({ runtime: agentTeamsRuntime, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: integration queue route')
    // Advisory insights: current GET is read-only; POST snapshot explicitly
    // archives a checksummed report under the dedicated per-team store only.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: INSIGHTS_ROUTE_PATH,
      handler: createInsightsRoute({ observability: agentTeamsRuntime.observability, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: insights route')
    // Explicit authenticated verification of the local security audit hash chain.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: AUDIT_VERIFY_ROUTE_PATH,
      handler: createAuditVerifyRoute({ resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: audit verification route')
    // Authenticated side-effect recovery API: read-only snapshot plus explicit,
    // confirmed rollback of journaled file pre-images. Never auto-restores.
    ctx.effect(() => webServer.register({
      kind: 'exact', path: RECOVERY_ROUTE_PATH,
      handler: createRecoveryRoute({ recovery: agentTeamsRuntime.recovery, resolveTeamTarget, warn: message => ctx.logger.warn(message) }),
    }), 'agent-teams: recovery route')
    // ---- v0.5.0 backend surfaces A (owner-authenticated, mounted through authenticatedWebRoutes) ----
    // Workspace discovery for the new owner routes. A live session resolves to its
    // canonical workspace state root; a cold session must be indexed to a workspace
    // by the host registry (its durable account), never guessed from a caller path.
    type SurfaceTarget = { workspace: string; stateRoot: string }
    const resolveOwnerWorkspace = async (sessionId: string): Promise<SurfaceTarget | undefined> => {
      const live = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
      if (live !== undefined) {
        const workspace = canonicalTeamWorkspace(live.session.header.cwd ?? process.cwd())
        return { workspace, stateRoot: join(workspace, resolved.stateDir) }
      }
      try {
        for (const workspace of workspaceRegistry.list() as unknown as readonly { path?: unknown; sessionIds?: readonly string[] }[]) {
          if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue
          if (typeof workspace.path !== 'string' || workspace.path.trim() === '') continue
          const canonical = canonicalTeamWorkspace(workspace.path)
          return { workspace: canonical, stateRoot: join(canonical, resolved.stateDir) }
        }
      } catch { /* registry unavailable: no cold-session workspace */ }
      return undefined
    }
    const surfaceTargetsForSession = (sessionId: string): SurfaceTarget[] => {
      const targets: SurfaceTarget[] = []
      const seen = new Set<string>()
      const add = (workspace: string, stateRoot: string): void => {
        const key = resolvePath(stateRoot)
        if (seen.has(key)) return
        seen.add(key)
        targets.push({ workspace, stateRoot })
      }
      const live = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
      if (live !== undefined) {
        const workspace = canonicalTeamWorkspace(live.session.header.cwd ?? process.cwd())
        add(workspace, join(workspace, resolved.stateDir))
      }
      for (const root of workspaceStateRoots(workspaceRegistry, resolved.stateDir)) add(root.workspacePath, root.stateRoot)
      return targets
    }
    // Shared workspace/artifacts/handoff: only a team that exists (live, archived
    // or trashed) and whose durable captainSessionId is this session resolves.
    const resolveOwnedSharedTarget = async (sessionId: string, teamId: string): Promise<SurfaceTarget | undefined> => {
      for (const target of surfaceTargetsForSession(sessionId)) {
        try {
          const located = await locateLifecycleTeam(target.stateRoot, teamId)
          if (located !== undefined && located.team.captainSessionId === sessionId) return target
        } catch { continue }
      }
      return undefined
    }
    // Lifecycle: existing teams are ownership-checked against captainSessionId.
    // A team with no locatable directory may still have a durable purge journal,
    // staging directory or redacted tombstone (which deliberately carries no
    // captain identity). Only the authenticated owner route reaches this resolver;
    // continuing a purge additionally requires the unguessable preview token.
    // For that tombstone/pending case we fall back to the caller's own workspace.
    const resolveOwnedLifecycleTarget = async (sessionId: string, teamId: string): Promise<SurfaceTarget | undefined> => {
      let locatedSomewhere = false
      for (const target of surfaceTargetsForSession(sessionId)) {
        try {
          const located = await locateLifecycleTeam(target.stateRoot, teamId)
          if (located === undefined) continue
          locatedSomewhere = true
          if (located.team.captainSessionId === sessionId) return target
        } catch { continue }
      }
      if (locatedSomewhere) return undefined
      return resolveOwnerWorkspace(sessionId)
    }
    // Extra live-host quiescence signal: a running captain or member session makes
    // a team in use even if its durable record has not caught up yet. Errors from
    // state reads propagate and fail closed inside the lifecycle core.
    const lifecycleTeamActive = async (teamId: string, stateRoot: string): Promise<boolean> => {
      const located = await locateLifecycleTeam(stateRoot, teamId)
      if (located === undefined) return false
      const ids = [located.team.captainSessionId, ...located.team.members.filter(member => member.status !== 'removed').map(member => member.id)]
      return ids.some(id => ctx.agents.get(id as import('@deepseek-ai/dsh-session').SessionId)?.status === 'running')
    }
    const surfaceWarn = (message: string): void => { ctx.logger.warn(message) }
    ctx.effect(() => registerLifecycleRoutes(webServer, {
      resolveTeamTarget: resolveOwnedLifecycleTarget,
      resolveWorkspace: resolveOwnerWorkspace,
      isTeamActive: lifecycleTeamActive,
      actor: 'owner-route',
      warn: surfaceWarn,
    }), 'agent-teams: lifecycle routes')
    ctx.effect(() => registerSharedWorkspaceRoutes(webServer, {
      resolveTeamTarget: resolveOwnedSharedTarget,
      actor: 'owner-route',
      warn: surfaceWarn,
    }), 'agent-teams: shared workspace routes')
    ctx.effect(() => registerReportRoutes(webServer, {
      resolveWorkspace: resolveOwnerWorkspace,
      usageReport: async (stateRoot, atMs) => (await agentTeamsRuntime.observability.budgetReport(stateRoot, atMs))?.report,
      warn: surfaceWarn,
    }), 'agent-teams: report routes')
    ctx.effect(() => registerSearchRoutes(webServer, { resolveWorkspace: resolveOwnerWorkspace, warn: surfaceWarn }), 'agent-teams: search routes')
    // Direct human supervision: only an existing team (live, archived or trashed)
    // whose durable captainSessionId is the admitted session resolves; mutations
    // then require a live team under the core's own lock.
    ctx.effect(() => registerSupervisionRoutes(webServer, {
      runtime: agentTeamsRuntime,
      resolveTeamTarget: resolveOwnedSharedTarget,
      actor: 'owner-route',
      warn: surfaceWarn,
    }), 'agent-teams: supervision routes')
    // Workspace automation queue: admitted owner routes only, scoped to the
    // caller's own workspace state root. Engines are created lazily per root
    // and closed when this web surface is disposed. The HTTP surface exposes
    // queue control and schedule materialization; it installs no default
    // executor, so `tick` only claims/reports ready work unless a host-configured
    // engine/CLI worker supplies the executor. No raw webhook endpoint is mounted.
    const automationEngines = new Map<string, AutomationEngine>()
    const getAutomationEngine = (stateRoot: string): AutomationEngine => {
      const key = resolvePath(stateRoot)
      let engine = automationEngines.get(key)
      if (engine === undefined) { engine = new AutomationEngine(key, { now: () => Date.now() }); automationEngines.set(key, engine) }
      return engine
    }
    ctx.effect(() => {
      const dispose = registerAutomationRoutes(webServer, { getEngine: getAutomationEngine, resolveWorkspace: resolveOwnerWorkspace, actor: 'owner-route', warn: surfaceWarn })
      return () => {
        try { dispose() } finally {
          for (const engine of automationEngines.values()) { try { engine.close() } catch { /* best effort */ } }
          automationEngines.clear()
        }
      }
    }, 'agent-teams: automation routes')
    // v0.5 runtime integrations: live security hardening controls, scoped usage
    // preflight/ingestion, control of supervised background runs and read-only
    // GitHub publication inspection. Owner-authenticated, workspace-resolved;
    // no worker launcher, provider hard gate, raw webhook or secret plaintext route.
    ctx.effect(() => registerRuntimeIntegrationRoutes(webServer, {
      security: agentTeamsRuntime.security,
      observability: agentTeamsRuntime.observability,
      resolveWorkspace: resolveOwnerWorkspace,
      resolveTeamTarget: resolveOwnedSharedTarget,
      actor: 'owner-route',
      warn: surfaceWarn,
    }), 'agent-teams: integration routes')
  }

  registerWebSurface()
  ctx.on('internal/service', (name) => {
    if (WEB_SERVER_KEYS.includes(name as (typeof WEB_SERVER_KEYS)[number])
      || WORKSPACE_KEYS.includes(name as (typeof WORKSPACE_KEYS)[number])) {
      registerWebSurface()
    }
  })
}