import { type ParsedArgs, type CliOutput } from './cli.ts';
export declare function handleSchedule(global: ParsedArgs, rest: string[], out: CliOutput, state: {
    label: string;
}): Promise<number>;
