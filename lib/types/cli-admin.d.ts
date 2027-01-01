import { type ParsedArgs, type CliOutput } from './cli.ts';
export declare function handleReport(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleTemplate(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
export declare function handleWorker(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
