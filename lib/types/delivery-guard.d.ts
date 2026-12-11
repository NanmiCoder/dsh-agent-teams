/**
 * Monotonic delivery-bypass guard and active-team session registry.
 *
 * Prevents captains and members from bypassing `agent_teams_deliver` via direct
 * terminal commands (`git push`, `gh pr ...`, `gh api ...`, `dsh-push`,
 * scripting HTTP writes), `dsh-github-bot` tools (`pr_create`, `pr_merge`,
 * `pr_update`, `review_post`), MCP GitHub tools, or `run_code` while an
 * AgentTeams team is active.
 * @module dsh-agent-teams/delivery-guard
 */
/** Mark a captain or member session id as actively participating in a team. */
export declare function registerActiveTeamSession(sessionId: string | undefined): void;
/** Remove session ids from the active-team registry after archive/delete. */
export declare function unregisterActiveTeamSessions(sessionIds: readonly (string | undefined)[]): void;
/** Synchronous check used by `ctx.tools.guard()` to detect active team participation. */
export declare function isActiveTeamSessionSync(sessionId: string | undefined, workspace?: string, stateDir?: string): boolean;
/**
 * Evaluate whether a tool call attempts to bypass `agent_teams_deliver`.
 * Returns a denial reason when blocked, or `undefined` when permitted.
 */
export declare function evaluateDeliveryBypass(toolName: string, args: unknown, activeTeam: boolean): string | undefined;
