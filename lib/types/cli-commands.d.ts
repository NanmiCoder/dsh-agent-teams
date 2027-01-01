import { type ParsedArgs, type CliOutput } from './cli.ts';
export declare function handleRun(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleStage(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleStatus(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleApprove(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleResolve(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleStart(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handlePause(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleResume(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleCancel(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleQueue(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
