import type { TeamState } from './types.ts';
export { RuntimeControlError } from './control-error.ts';
export declare const MAX_CONTROL_RECEIPTS = 100;
export declare const MAX_CONTROL_REQUEST_ID_LENGTH = 128;
export declare const CONTROL_RECEIPT_ACTIONS: readonly ["message", "stop_member", "retry_task", "retry_member"];
export type ControlReceiptAction = typeof CONTROL_RECEIPT_ACTIONS[number];
/** Validate an optional request id used for exactly-once control mutations. */
export declare function normalizeControlRequestId(value: unknown): string | undefined;
/** Stable digest binding a request id to its action and semantic payload. */
export declare function controlRequestFingerprint(action: ControlReceiptAction, payload: unknown): string;
export type ControlReceiptLookup = {
    readonly kind: 'miss';
} | {
    readonly kind: 'replay';
    readonly response: unknown;
};
/** Resolve a request id: miss, exact replay, or a 409 idempotency conflict. */
export declare function lookupControlReceipt(team: Pick<TeamState, 'controlReceipts'>, requestId: string | undefined, action: ControlReceiptAction, fingerprint: string): ControlReceiptLookup;
/** Append one receipt, retaining a bounded newest-first history on the team. */
export declare function recordControlReceipt(team: TeamState, action: ControlReceiptAction, requestId: string | undefined, fingerprint: string, response: unknown): void;
/** Replace the stored response for an existing receipt after async completion. */
export declare function updateControlReceiptResponse(team: TeamState, requestId: string | undefined, response: unknown): boolean;
/** Remove a provisional receipt when an async interruption could not complete. */
export declare function removeControlReceipt(team: TeamState, requestId: string | undefined): void;
