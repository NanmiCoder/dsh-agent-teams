import type { AutomationExecutor } from './automation.ts';
/** Bounded built-in actions for the headless CLI runner. No shell is ever used to start a child. */
export declare const CLI_EXEC_ACTION = "exec";
export declare const CLI_DSH_HEADLESS_ACTION = "dsh.headless";
export declare const CLI_DEFAULT_EXEC_TIMEOUT_MS = 120000;
export declare const CLI_DEFAULT_DSH_TIMEOUT_MS = 600000;
export declare const CLI_MAX_TIMEOUT_MS = 3600000;
export declare const CLI_DEFAULT_OUTPUT_BYTES = 16384;
export declare const CLI_MIN_OUTPUT_BYTES = 256;
export declare const CLI_MAX_OUTPUT_BYTES = 49152;
export interface CliExecutorOptions {
    /** Working directory the durable run belongs to. Relative step cwd values stay inside it. */
    workspace: string;
    /** Explicit DSH CLI JavaScript entry (usually <pkg>/lib/bin.js). */
    dshBin?: string;
    /** Environment inherited by child processes (defaults to process.env). */
    env?: NodeJS.ProcessEnv;
    /** Aborting terminates the in-flight child and fails further attempts closed. */
    signal?: AbortSignal;
    defaultTimeoutMs?: number;
    defaultDshTimeoutMs?: number;
    maxOutputBytes?: number;
}
export declare function isPlainRecord(value: unknown): value is Record<string, unknown>;
export declare function createRedactor(values: readonly string[]): (text: string) => string;
/** Preflight credential references for CLI-owned exec/dsh.headless steps before anything is persisted or echoed. */
export declare function credentialReferenceProblem(raw: unknown, label?: string): string | undefined;
/** Resolve the real DSH CLI entry. Explicit values are authoritative and fail closed when missing. */
export declare function resolveDshBin(options?: {
    input?: string;
    cli?: string;
    env?: NodeJS.ProcessEnv;
    workspace?: string;
}): string;
/**
 * Create the explicit bounded executor used by the CLI worker. Supported actions are exactly
 * 'exec' (spawn without a shell, cwd confined to the workspace) and 'dsh.headless' (one
 * non-interactive DSH profile run). Secrets never appear in returned results or errors:
 * explicitly referenced env values and secret-looking environment variables are redacted.
 */
export declare function createCliExecutor(options: CliExecutorOptions): AutomationExecutor;
