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
export const DEFAULT_MAX_TASK_RETRIES = 2
/** First retry delay; doubled for each later automatic retry. */
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000
/** Upper bound for one retry delay. */
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000
/** Maximum tasks running at once; 0 leaves the pre-cap behavior unlimited. */
export const DEFAULT_MAX_CONCURRENT_TASKS = 8

/** Terminal failure codes that are safe to attempt again. */
export const TRANSIENT_MEMBER_FAILURE_CODES: ReadonlySet<string> = new Set([
  // Harness's provider-owned request retry defaults.
  'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT',
  // Streams closed by a provider or proxy without a terminal response.
  'STREAM_CLOSED',
])

export interface TaskRetryPolicy {
  /** Number of automatic retries after the initial attempt (0 disables retry). */
  readonly maxRetries: number
  /** First delay in milliseconds; each next retry doubles it. */
  readonly baseDelayMs: number
  /** Cap in milliseconds for every retry delay. */
  readonly maxDelayMs: number
}

export interface TaskRetryConfig {
  readonly maxTaskRetries?: number
  readonly retryBaseDelayMs?: number
  readonly retryMaxDelayMs?: number
}

/** True only for a transient failure code; auth, quota, context and unknown errors stay terminal. */
export function isTransientMemberFailure(code: string): boolean {
  return TRANSIENT_MEMBER_FAILURE_CODES.has(code)
}

/** Validate and resolve the task retry configuration, applying documented defaults. */
export function resolveTaskRetryPolicy(config: TaskRetryConfig = {}): TaskRetryPolicy {
  const maxRetries = config.maxTaskRetries ?? DEFAULT_MAX_TASK_RETRIES
  const baseDelayMs = config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const maxDelayMs = config.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 100) {
    throw new Error('maxTaskRetries must be an integer from 0 to 100')
  }
  if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1) {
    throw new Error('retryBaseDelayMs must be a positive integer')
  }
  if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new Error('retryMaxDelayMs must be an integer greater than or equal to retryBaseDelayMs')
  }
  return { maxRetries, baseDelayMs, maxDelayMs }
}

/** Validate the task concurrency limit (0 keeps the legacy unlimited behavior). */
export function resolveMaxConcurrentTasks(value: number | undefined): number {
  const maxConcurrentTasks = value ?? DEFAULT_MAX_CONCURRENT_TASKS
  if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 0) {
    throw new Error('maxConcurrentTasks must be a non-negative integer (0 means unlimited)')
  }
  return maxConcurrentTasks
}

/** Count task attempts occupying a concurrency slot (captain takeovers included). */
export function activeTaskCount(tasks: readonly { status: string }[]): number {
  return tasks.filter(task => task.status === 'claimed' || task.status === 'in_progress').length
}

/** Exponential backoff for 1-based automatic retry `retryOrdinal`. */
export function retryDelayMs(retryOrdinal: number, policy: TaskRetryPolicy): number {
  if (!Number.isSafeInteger(retryOrdinal) || retryOrdinal < 1) throw new Error('retry ordinal must be an integer >= 1')
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * (2 ** (retryOrdinal - 1)))
}
