#!/usr/bin/env node
import { AutomationEngine, type AutomationEvent, type AutomationRun, type AutomationStepStatus, type AutomationTrigger } from './automation.ts';
export declare const CLI_EXIT: Readonly<{
    ok: 0;
    failed: 1;
    usage: 2;
    incomplete: 3;
    state: 4;
    internal: 5;
    sigint: 130;
    sigterm: 143;
}>;
declare class CliUsageError extends Error {
}
interface FlagSpec {
    type: 'bool' | 'string' | 'int';
    key: string;
    min?: number;
    max?: number;
    choices?: readonly string[];
}
type FlagSpecs = Record<string, FlagSpec>;
type OptionValue = string | number | boolean | undefined;
interface ParsedArgs {
    options: Record<string, OptionValue>;
    positionals: string[];
}
declare const MAX_SAFE: number;
declare function specsFor(extra: FlagSpecs): FlagSpecs;
declare function optStr(parsed: ParsedArgs, key: string): string | undefined;
declare function optInt(parsed: ParsedArgs, key: string): number | undefined;
declare function optBool(parsed: ParsedArgs, key: string): boolean;
declare class CliOutput {
    readonly json: boolean;
    constructor(json: boolean);
    event(payload: Record<string, unknown>): void;
    info(line?: string): void;
    warn(line: string): void;
    result(command: string, exitCode: number, payload: Record<string, unknown>): void;
    error(command: string, exitCode: number, code: string, message: string, details?: unknown): void;
}
interface CliContext {
    cwd: string;
    workspace: string;
    stateRoot: string;
    actor: string;
    dshBin?: string;
    templateStore?: string;
}
declare function buildContext(parsed: ParsedArgs, out: CliOutput, cwd?: string): CliContext;
declare function openEngine(ctx: CliContext): AutomationEngine;
declare function actorOptions(ctx: CliContext, parsed: ParsedArgs): {
    actor: string;
    requestId?: string;
};
declare function printRunDetail(run: AutomationRun, out: CliOutput): void;
declare function printTrigger(trigger: AutomationTrigger, out: CliOutput): void;
declare function printEventLine(event: AutomationEvent, out: CliOutput): void;
declare function readJsonInput(target: string, label: string): unknown;
declare function parseMerged(global: ParsedArgs, rest: string[], specs: FlagSpecs, label: string): ParsedArgs;
declare function helpResult(out: CliOutput): number;
declare function defaultWorkerId(): string;
declare const DEFAULT_RUN_MAX_STEPS = 1000;
declare const DEFAULT_WORKER_MAX_STEPS = 100;
declare const DEFAULT_RUN_TIMEOUT_MS = 1800000;
declare const MAX_RUN_TIMEOUT_MS = 86400000;
interface LoopOptions {
    engine: AutomationEngine;
    out: CliOutput;
    workspace: string;
    actor: string;
    workerId: string;
    mode: 'run' | 'worker';
    runId?: string;
    maxSteps: number;
    leaseMs?: number;
    intervalMs: number;
    targetCycles: number;
    follow: boolean;
    timeoutMs: number;
    processTriggers: boolean;
    dshBin?: string;
}
interface LoopOutcome {
    exitCode: number;
    tickCalls: number;
    cycles: number;
    processed: number;
    errors: Array<{
        runId: string;
        stepId: string;
        code: string;
        message: string;
    }>;
    errorsTruncated: boolean;
    recoveredSteps: Array<{
        runId: string;
        stepId: string;
        status: AutomationStepStatus;
    }>;
    schedulesCreated: string[];
    timedOut: boolean;
    cancelled: boolean;
    signal: 'SIGINT' | 'SIGTERM' | null;
    leaseLost: boolean;
    finalRun?: AutomationRun;
}
declare function executeLoop(options: LoopOptions): Promise<LoopOutcome>;
declare function printLoopErrors(outcome: LoopOutcome, out: CliOutput): void;
export { CliUsageError, buildContext, readJsonInput, parseMerged, specsFor, optStr, optInt, optBool, actorOptions, openEngine, helpResult, printRunDetail, printTrigger, printEventLine, printLoopErrors, defaultWorkerId, executeLoop, MAX_SAFE, MAX_RUN_TIMEOUT_MS, DEFAULT_RUN_MAX_STEPS, DEFAULT_WORKER_MAX_STEPS, DEFAULT_RUN_TIMEOUT_MS, CliOutput, type FlagSpec, type FlagSpecs, type ParsedArgs, type LoopOutcome };
export declare function main(argv?: readonly string[]): Promise<number>;
export declare function runCliEntry(argv?: readonly string[]): Promise<void>;
