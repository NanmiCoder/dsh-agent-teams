/**
 * Framework-agnostic resource governor for AgentTeams v0.3.0.
 *
 * This is a pure, deterministic domain engine: it performs no I/O, reads no
 * clock, starts no timers and never calls the host. The integration layer feeds
 * it host telemetry and timer observations through explicit timestamps and
 * consumes status snapshots plus member-scoped action proposals.
 *
 * Design overview:
 * - Per-member budgets resolve team defaults with per-member overrides. A
 *   member override of null disables an inherited dimension; undefined inherits.
 * - Token usage is accounted in four non-overlapping categories (input = uncached
 *   input, output, cacheRead, cacheWrite). Usage events are idempotent per member
 *   through their event id, so replaying telemetry never double-counts.
 * - Cost is an ESTIMATE derived only from explicit per-model USD-per-million
 *   rates. No price is ever inferred. Unpriced tokens are reported separately and
 *   excluded from the priced lower bound; cost exhaustion is only claimed when
 *   the priced lower bound reaches the limit.
 * - The logical clock is a monotonic high-water mark of caller timestamps.
 *   Backwards clock readings are clamped and reported, never rewound.
 * - States are ok, warning and exhausted. Exhaustion reasons are token, cost,
 *   wall and stalled (in that canonical order). Exhaustion is irreversible until
 *   resetMember() starts a new epoch; terminal members never produce actions.
 * - An exhausted active member produces one stable member-scoped stop proposal
 *   (kind stop_member, scope member). Unrelated members are never targeted.
 *
 * @module dsh-agent-teams/resource-governor
 */
/** Non-overlapping token categories. input means uncached input tokens. */
export declare const TOKEN_CATEGORIES: readonly ["input", "output", "cacheRead", "cacheWrite"];
export type TokenCategory = (typeof TOKEN_CATEGORIES)[number];
export type TokenCategoryCounts = Record<TokenCategory, number>;
/** Partial token counts accepted on a usage event; omitted categories count as zero. */
export type TokenCounts = Partial<TokenCategoryCounts>;
/** Explicit exhaustion/warning reasons in canonical output order. */
export declare const BUDGET_REASONS: readonly ["token", "cost", "wall", "stalled"];
export type BudgetReason = (typeof BUDGET_REASONS)[number];
/** Terminal outcomes that may settle an active member. */
export declare const MEMBER_OUTCOMES: readonly ["completed", "failed", "cancelled"];
export type MemberOutcome = (typeof MEMBER_OUTCOMES)[number];
export type MemberPhase = 'active' | MemberOutcome;
export type BudgetState = 'ok' | 'warning' | 'exhausted';
/** Fraction of a resource limit at which the warning band starts. */
export declare const DEFAULT_WARNING_RATIO = 0.8;
/** Version tag of SerializedGovernorState. */
export declare const GOVERNOR_STATE_VERSION: 1;
/** Thrown for invalid governor configuration. path identifies the offending field. */
export declare class ResourceGovernorConfigError extends Error {
    readonly code = "invalid_config";
    readonly path: string;
    constructor(path: string, message: string);
}
/** Thrown for malformed imperative inputs (timestamps, member ids, restore snapshots). */
export declare class ResourceGovernorInputError extends Error {
    readonly code = "invalid_input";
    constructor(message: string);
}
/** Budget limits accepted in teamDefaults and per-member overrides. null/omitted disables a limit. */
export interface BudgetLimits {
    /** Maximum total tokens across all four categories. Positive safe integer, or null to disable. */
    readonly maxTokens?: number | null;
    /** Maximum ESTIMATED USD cost. Positive finite number, only valid with explicit modelRates, or null to disable. */
    readonly maxCostUsd?: number | null;
    /** Maximum wall-clock time since the member epoch started. Positive safe integer ms, or null to disable. */
    readonly maxWallTimeMs?: number | null;
    /** Soft stall timeout since last meaningful progress. Positive safe integer ms, or null to disable. */
    readonly stallTimeoutMs?: number | null;
    /** Extra grace beyond stallTimeoutMs before stall exhaustion. Positive safe integer ms; defaults to 0. */
    readonly stallGraceMs?: number | null;
}
/** Explicit per-model rates in USD per one million tokens. Missing cache rates mean cache tokens are unpriced. */
export interface ModelRate {
    readonly inputUsdPerMillion: number;
    readonly outputUsdPerMillion: number;
    readonly cacheReadUsdPerMillion?: number;
    readonly cacheWriteUsdPerMillion?: number;
}
/** Complete governor configuration. Unknown fields are rejected to catch typos that would silently disable budgets. */
export interface ResourceGovernorConfig {
    readonly teamDefaults?: BudgetLimits;
    readonly members?: Readonly<Record<string, BudgetLimits>>;
    readonly modelRates?: Readonly<Record<string, ModelRate>>;
    /** 0 < warningRatio < 1, default DEFAULT_WARNING_RATIO. Applies to token, cost and wall ratios. */
    readonly warningRatio?: number;
}
/** Effective limits for one member after defaults/overrides. null means disabled/unlimited. */
export interface ResolvedBudget {
    readonly maxTokens: number | null;
    readonly maxCostUsd: number | null;
    readonly maxWallTimeMs: number | null;
    readonly stallTimeoutMs: number | null;
    /** Resolved grace in ms; 0 when stall detection is disabled or no grace was configured. */
    readonly stallGraceMs: number;
}
export interface BudgetStatusView extends ResolvedBudget {
    readonly warningRatio: number;
}
export interface TokenUsageView {
    readonly totalTokens: number;
    readonly tokensByCategory: TokenCategoryCounts;
    readonly byModel: Readonly<Record<string, {
        readonly totalTokens: number;
        readonly tokensByCategory: TokenCategoryCounts;
    }>>;
    readonly eventCount: number;
    readonly duplicateEventsIgnored: number;
    readonly lastModel: string | null;
}
/** Cost is always an estimate. estimatedUsd is null when no modelRates are configured. */
export interface CostEstimate {
    readonly kind: 'estimate';
    /** Priced lower bound of estimated cost in USD, or null when no model rates are configured. */
    readonly estimatedUsd: number | null;
    /** Exact decimal representation of estimatedUsd; null when no model rates are configured. */
    readonly exactUsd: string | null;
    readonly limitUsd: number | null;
    /** True only when model rates are configured and every consumed token category had an explicit rate. */
    readonly complete: boolean;
    /** Consumed tokens excluded from estimatedUsd because no explicit rate covered them. */
    readonly unpricedTokens: number;
}
export interface MemberTimingView {
    readonly startedAtMs: number;
    readonly observedAtMs: number;
    readonly wallTimeMs: number;
    readonly lastProgressAtMs: number;
    readonly sinceLastProgressMs: number;
    readonly lastHeartbeatAtMs: number | null;
    readonly sinceLastHeartbeatMs: number | null;
    readonly terminalAtMs: number | null;
}
export interface MemberBudgetStatus {
    readonly memberId: string;
    readonly taskId: string | null;
    readonly phase: MemberPhase;
    readonly terminal: boolean;
    readonly epoch: number;
    readonly state: BudgetState;
    /** Reasons explaining the current state: exhausted reasons when exhausted, warning reasons when warning, else empty. */
    readonly reasons: readonly BudgetReason[];
    readonly exhaustedReasons: readonly BudgetReason[];
    /** Warning-band dimensions, retained even when the state is exhausted for another dimension. */
    readonly warningReasons: readonly BudgetReason[];
    readonly budget: BudgetStatusView;
    readonly usage: TokenUsageView;
    readonly cost: CostEstimate;
    readonly timing: MemberTimingView;
}
/** A proposal that targets exactly one member. It never represents a team-wide stop. */
export interface BudgetActionProposal {
    /** Stable per member epoch: stop-member:<memberId>:epoch-<epoch>. */
    readonly id: string;
    readonly kind: 'stop_member';
    readonly scope: 'member';
    readonly target: {
        readonly memberId: string;
        readonly taskId: string | null;
    };
    readonly reasons: readonly BudgetReason[];
    readonly proposedAtMs: number;
    readonly summary: string;
}
export interface GovernanceSummary {
    /** Active members by state. */
    readonly ok: number;
    readonly warning: number;
    readonly exhausted: number;
    /** Terminal members (their state is reported per member but they never produce actions). */
    readonly terminal: number;
}
export interface GovernanceSnapshot {
    readonly nowMs: number;
    readonly members: readonly MemberBudgetStatus[];
    readonly actions: readonly BudgetActionProposal[];
    readonly summary: GovernanceSummary;
}
export interface GovernanceTickResult extends GovernanceSnapshot {
    readonly requestedNowMs: number;
    readonly previousNowMs: number;
    /** True when requestedNowMs was behind the logical clock and got clamped. */
    readonly clockAdjusted: boolean;
}
export interface UsageEventInput {
    /** Idempotency key, unique per member. Replays of the same memberId + id are ignored. */
    readonly id: string;
    readonly memberId: string;
    readonly taskId?: string;
    readonly atMs: number;
    readonly model: string;
    readonly tokens: TokenCounts;
}
export type UsageRecordCode = 'recorded' | 'duplicate' | 'invalid_event';
export interface UsageRecordResult {
    /** True only when the event was applied to accounting. */
    readonly accepted: boolean;
    /** True when a previously seen memberId + event id was ignored. */
    readonly duplicate: boolean;
    readonly code: UsageRecordCode;
    readonly message?: string;
    readonly status?: MemberBudgetStatus;
}
export interface MemberActivityInput {
    readonly memberId: string;
    readonly taskId?: string;
    readonly atMs: number;
}
export type ActivityCode = 'recorded' | 'invalid_event' | 'terminal';
export interface ActivityResult {
    readonly accepted: boolean;
    readonly code: ActivityCode;
    readonly message?: string;
    readonly status?: MemberBudgetStatus;
}
export interface RegisterMemberInput {
    readonly memberId: string;
    readonly taskId?: string;
    readonly atMs: number;
}
export interface SettleInput {
    readonly atMs: number;
    readonly taskId?: string;
}
export type SettleCode = 'settled' | 'invalid_event' | 'unknown_member' | 'already_terminal';
export interface SettleResult {
    readonly accepted: boolean;
    readonly code: SettleCode;
    readonly message?: string;
    readonly status?: MemberBudgetStatus;
}
export interface ResetMemberInput {
    readonly atMs: number;
    /** New task id; null clears it; undefined keeps the current task id. */
    readonly taskId?: string | null;
}
export interface ResourceGovernorOptions {
    /** Initial logical clock; defaults to 0. Must be a finite number in [0, Number.MAX_SAFE_INTEGER]. */
    readonly nowMs?: number;
}
export interface SerializedMemberState {
    readonly memberId: string;
    readonly taskId: string | null;
    readonly phase: MemberPhase;
    readonly epoch: number;
    readonly startedAtMs: number;
    readonly terminalAtMs: number | null;
    readonly lastProgressAtMs: number;
    readonly lastHeartbeatAtMs: number | null;
    readonly lastModel: string | null;
    readonly stalledExhausted: boolean;
    readonly tokensByCategory: TokenCategoryCounts;
    readonly totalTokens: number;
    readonly byModel: Readonly<Record<string, TokenCategoryCounts>>;
    readonly eventCount: number;
    readonly duplicatesIgnored: number;
    /** Exact priced cost accumulator, an integer string in units of 10^-costScale USD. */
    readonly costUnits: string;
    readonly unpricedTokens: number;
    readonly seenEventIds: readonly string[];
}
/** JSON-safe governor checkpoint. Version and costScale must match on restore. */
export interface SerializedGovernorState {
    readonly version: typeof GOVERNOR_STATE_VERSION;
    readonly costScale: number;
    readonly clockMs: number;
    readonly members: readonly SerializedMemberState[];
}
/**
 * Deterministic resource governor. Every mutating method takes explicit event
 * or timer timestamps; the class never reads a host clock. Read-only snapshot()
 * / getStatus() evaluate at max(logicalClock, requestedNow) without latching or
 * advancing state. tick() is the timer entry point that advances the clock and
 * latches stall exhaustion.
 */
export declare class ResourceGovernor {
    private readonly config;
    private clockMs;
    private readonly members;
    constructor(config?: ResourceGovernorConfig, options?: ResourceGovernorOptions);
    /** Current logical clock high-water mark. */
    get nowMs(): number;
    /** Effective budget for a member id (configured override or team defaults). */
    budgetFor(memberId: string): ResolvedBudget;
    /**
     * Register or re-register an active member at a baseline time. Existing active
     * members keep their accounting and timestamps (taskId may be updated);
     * terminal members are not reopened; use resetMember for that.
     */
    registerMember(input: RegisterMemberInput): MemberBudgetStatus;
    /**
     * Record a usage event. The event is idempotent per (memberId, id). Invalid
     * events are rejected without mutating clock, members or seen ids. Late usage
     * on a terminal member is still accounted for audit, but never creates an
     * action. Usage does not count as meaningful progress or heartbeat.
     */
    recordUsage(event: UsageEventInput): UsageRecordResult;
    /** Record meaningful progress: resets the stall timer. Does not clear latched exhaustion. */
    recordProgress(event: MemberActivityInput): ActivityResult;
    /**
     * Record a liveness heartbeat. It does not count as meaningful progress, but a
     * heartbeat inside the stall grace window extends the hard deadline. It does
     * not clear latched exhaustion.
     */
    recordHeartbeat(event: MemberActivityInput): ActivityResult;
    private recordActivity;
    /** Settle an active member as completed, failed or cancelled. Terminal members never yield actions. */
    settleMember(memberId: string, outcome: MemberOutcome, input: SettleInput): SettleResult;
    /**
     * Start a new budget epoch for a member: zeroes usage/cost/timing, clears
     * warnings, latched exhaustion and terminal phase, increments epoch, and keeps
     * seen event ids so replay of the previous epoch cannot double-count. An
     * unknown member id creates a fresh active member with epoch 0.
     */
    resetMember(memberId: string, input: ResetMemberInput): MemberBudgetStatus;
    /**
     * Timer entry point. Advances the logical clock to max(clock, nowMs) (clamping
     * backwards readings), latches stall exhaustion for active members, and returns
     * statuses plus member-scoped action proposals.
     */
    tick(nowMs: number): GovernanceTickResult;
    /** Read-only evaluation at max(logicalClock, nowMs). Does not advance the clock or latch state. */
    snapshot(nowMs?: number): GovernanceSnapshot;
    /** Read-only status of one member, or undefined when the member is unknown. */
    getStatus(memberId: string, nowMs?: number): MemberBudgetStatus | undefined;
    /** Deterministic, JSON-safe copy of all governor state. */
    exportState(): SerializedGovernorState;
    /**
     * Restore a checkpoint produced by exportState() under an equivalent config
     * (the cost scale is derived from configured rates and cost limits and must
     * match). Throws ResourceGovernorInputError for corrupt or incompatible state.
     */
    static restore(config: ResourceGovernorConfig, state: SerializedGovernorState): ResourceGovernor;
    private advanceClock;
    private evaluate;
}
/** Validate a governor configuration, throwing ResourceGovernorConfigError with the offending path. */
export declare function validateGovernorConfig(config: ResourceGovernorConfig): void;
/** Resolve the effective budget for a member id without creating a governor. Throws on invalid config. */
export declare function resolveGovernorBudget(config: ResourceGovernorConfig, memberId: string): ResolvedBudget;
