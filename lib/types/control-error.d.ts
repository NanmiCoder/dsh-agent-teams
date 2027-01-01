/** Shared HTTP-mappable error for durable team runtime and agent controls. */
export interface RuntimeControlErrorDetails {
    readonly [key: string]: unknown;
}
/** HTTP-mappable error raised by runtime-control and per-agent control operations. */
export declare class RuntimeControlError extends Error {
    readonly status: 400 | 404 | 409 | 500;
    readonly revision?: number | undefined;
    readonly code?: string | undefined;
    readonly details?: RuntimeControlErrorDetails | undefined;
    constructor(status: 400 | 404 | 409 | 500, message: string, revision?: number | undefined, code?: string | undefined, details?: RuntimeControlErrorDetails | undefined);
}
