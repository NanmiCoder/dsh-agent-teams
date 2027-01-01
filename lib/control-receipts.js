/**
 * Idempotency receipts and typed errors for per-agent controls (message, stop,
 * retry). Receipts live on TeamState so replay survives an app restart and is
 * serialized by the same per-team lock as the mutation they record.
 */
import { createHash } from 'node:crypto';
import { RuntimeControlError } from "./control-error.js";
export { RuntimeControlError } from "./control-error.js";
export const MAX_CONTROL_RECEIPTS = 100;
export const MAX_CONTROL_REQUEST_ID_LENGTH = 128;
const CONTROL_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const CONTROL_RECEIPT_ACTIONS = ['message', 'stop_member', 'retry_task', 'retry_member'];
/** Validate an optional request id used for exactly-once control mutations. */
export function normalizeControlRequestId(value) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string' || !CONTROL_REQUEST_ID_PATTERN.test(value)) {
        throw new RuntimeControlError(400, 'requestId must be a non-empty string of at most 128 characters matching [A-Za-z0-9][A-Za-z0-9_.:-]*', undefined, 'invalid_request_id');
    }
    return value;
}
function stablePayload(value) {
    if (Array.isArray(value))
        return value.map(stablePayload);
    if (value !== null && typeof value === 'object') {
        const record = value;
        const sorted = {};
        for (const key of Object.keys(record).sort()) {
            if (record[key] !== undefined)
                sorted[key] = stablePayload(record[key]);
        }
        return sorted;
    }
    return value;
}
/** Stable digest binding a request id to its action and semantic payload. */
export function controlRequestFingerprint(action, payload) {
    return createHash('sha256').update(JSON.stringify({ action, payload: stablePayload(payload) })).digest('hex');
}
/** Resolve a request id: miss, exact replay, or a 409 idempotency conflict. */
export function lookupControlReceipt(team, requestId, action, fingerprint) {
    if (requestId === undefined)
        return { kind: 'miss' };
    const receipts = team.controlReceipts ?? [];
    for (let index = receipts.length - 1; index >= 0; index -= 1) {
        const receipt = receipts[index];
        if (receipt === undefined || receipt.requestId !== requestId)
            continue;
        if (receipt.action !== action || receipt.fingerprint !== fingerprint) {
            throw new RuntimeControlError(409, `requestId "${requestId}" was already used for a different ${action} request`, undefined, 'idempotency_conflict', { requestId });
        }
        try {
            return { kind: 'replay', response: JSON.parse(receipt.response) };
        }
        catch {
            throw new RuntimeControlError(500, `control receipt for requestId "${requestId}" is corrupt`, undefined, 'receipt_corrupt', { requestId });
        }
    }
    return { kind: 'miss' };
}
/** Append one receipt, retaining a bounded newest-first history on the team. */
export function recordControlReceipt(team, action, requestId, fingerprint, response) {
    if (requestId === undefined)
        return;
    const receipt = {
        requestId,
        action,
        fingerprint,
        createdAt: Date.now(),
        response: JSON.stringify(response),
    };
    const existing = (team.controlReceipts ?? []).filter(item => item.requestId !== requestId);
    existing.push(receipt);
    team.controlReceipts = existing.slice(-MAX_CONTROL_RECEIPTS);
}
/** Replace the stored response for an existing receipt after async completion. */
export function updateControlReceiptResponse(team, requestId, response) {
    if (requestId === undefined)
        return false;
    const receipts = team.controlReceipts ?? [];
    for (let index = receipts.length - 1; index >= 0; index -= 1) {
        const receipt = receipts[index];
        if (receipt !== undefined && receipt.requestId === requestId) {
            receipt.response = JSON.stringify(response);
            return true;
        }
    }
    return false;
}
/** Remove a provisional receipt when an async interruption could not complete. */
export function removeControlReceipt(team, requestId) {
    if (requestId === undefined || team.controlReceipts === undefined)
        return;
    team.controlReceipts = team.controlReceipts.filter(item => item.requestId !== requestId);
    if (team.controlReceipts.length === 0)
        delete team.controlReceipts;
}
