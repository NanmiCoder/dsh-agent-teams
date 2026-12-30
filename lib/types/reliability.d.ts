/**
 * Bounded task-level recovery for terminal member-turn failures.
 *
 * Harness already retries individual requests before it emits `agent/error`.
 * This module only decides what the Team scheduler may do after that final
 * error: schedule a fresh attempt of the same durable task, on the same durable
 * member, with exponential backoff. It never classifies permanent failures as
 * retryable and never increases the task's retry budget.
 * @module dsh-agent-teams/reliability
 */
/** Automatic fresh attempts allowed per task after a terminal transient failure. */
export declare const DEFAULT_MAX_TASK_RETRIES = 2;
/** First retry delay; doubled for each later automatic retry. */
export declare const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
/** Upper bound for one retry delay. */
export declare const DEFAULT_RETRY_MAX_DELAY_MS = 30000;
/** Maximum tasks running at once; 0 leaves the pre-cap behavior unlimited. */
export declare const DEFAULT_MAX_CONCURRENT_TASKS = 8;
/** Terminal failure codes that are safe to attempt again. */
export declare const TRANSIENT_MEMBER_FAILURE_CODES: ReadonlySet<string>;
export interface TaskRetryPolicy {
    /** Number of automatic retries after the initial attempt (0 disables retry). */
    readonly maxRetries: number;
    /** First delay in milliseconds; each next retry doubles it. */
    readonly baseDelayMs: number;
    /** Cap in milliseconds for every retry delay. */
    readonly maxDelayMs: number;
}
export interface TaskRetryConfig {
    readonly maxTaskRetries?: number;
    readonly retryBaseDelayMs?: number;
    readonly retryMaxDelayMs?: number;
}
/** True only for a transient failure code; auth, quota, context and unknown errors stay terminal. */
export declare function isTransientMemberFailure(code: string): boolean;
/** Validate and resolve the task retry configuration, applying documented defaults. */
export declare function resolveTaskRetryPolicy(config?: TaskRetryConfig): TaskRetryPolicy;
/** Validate the task concurrency limit (0 keeps the legacy unlimited behavior). */
export declare function resolveMaxConcurrentTasks(value: number | undefined): number;
/** Count task attempts occupying a concurrency slot (captain takeovers included). */
export declare function activeTaskCount(tasks: readonly {
    status: string;
}[]): number;
/** Exponential backoff for 1-based automatic retry `retryOrdinal`. */
export declare function retryDelayMs(retryOrdinal: number, policy: TaskRetryPolicy): number;
