// Pure client contract for the v0.4 operations hub. No DOM, no host globals.
export const HUB_BASE = '/plugins/dsh-agent-teams';
export const INTEGRATION_ROUTE = HUB_BASE + '/integration-queue';
export const INSIGHTS_ROUTE = HUB_BASE + '/insights';
export const AUDIT_VERIFY_ROUTE = HUB_BASE + '/security/audit/verify';
export const RECOVERY_ROUTE = HUB_BASE + '/recovery';
export const ROLLBACK_CONFIRMATION = 'ROLLBACK_FILE_EFFECTS';
export const WORKTREE_SELECTOR_PATTERN = /^wt-[a-z0-9]+-[0-9a-f]{12}$/;
export function normalizeWorktreeSelector(input) {
    const value = input.trim();
    if (value === '')
        return { ok: true, value: null };
    if (value.length > 128 || !WORKTREE_SELECTOR_PATTERN.test(value))
        return { ok: false };
    return { ok: true, value };
}
export class HubRequestError extends Error {
    code;
    status;
    itemId;
    raw;
    constructor(code, message, status = 0, raw, itemId) {
        super(message);
        this.name = 'HubRequestError';
        this.code = code;
        this.status = status;
        this.raw = raw;
        if (itemId !== undefined)
            this.itemId = itemId;
    }
}
export function hubErrorCategory(error) {
    const e = error instanceof HubRequestError ? error : undefined;
    if (!e)
        return 'failed';
    if (e.code === 'aborted' || e.status === 401)
        return 'aborted';
    if (e.status === 403)
        return 'forbidden';
    if (e.status === 429 || e.status === 503)
        return 'unavailable';
    if (e.status === 409)
        return 'conflict';
    if (e.status === 404)
        return 'not_found';
    if (e.status === 400 || e.status === 422)
        return 'invalid';
    if (e.code === 'network_error')
        return 'network';
    if (e.status >= 500)
        return 'unavailable';
    return 'failed';
}
function isRecord(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string'; }
function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function expect(ok, what) { if (!ok)
    throw new HubRequestError('invalid_response', 'Malformed server response: ' + what, 0); }
function enc(scope, extra = {}) {
    const q = new URLSearchParams({ sessionId: scope.sessionId, teamId: scope.teamId });
    for (const [k, v] of Object.entries(extra))
        if (v !== undefined)
            q.set(k, v);
    return q.toString();
}
async function send(url, init, fetchImpl) {
    let response;
    try {
        response = await fetchImpl(url, init);
    }
    catch (cause) {
        if (cause instanceof Error && cause.name === 'AbortError')
            throw new HubRequestError('aborted', 'Request cancelled', 0);
        throw new HubRequestError('network_error', 'The operations service could not be reached', 0);
    }
    let parsed;
    try {
        parsed = await response.json();
    }
    catch {
        parsed = null;
    }
    if (!response.ok) {
        if (!isRecord(parsed))
            throw new HubRequestError('http_' + response.status, 'Request failed with HTTP ' + response.status, response.status);
        const code = isStr(parsed.code) && /^[a-z][a-z0-9_]{0,63}$/.test(parsed.code) ? parsed.code : response.status === 409 ? 'conflict' : 'request_failed';
        throw new HubRequestError(code, isStr(parsed.error) ? parsed.error : 'Request failed', response.status, parsed, isStr(parsed.itemId) ? parsed.itemId : undefined);
    }
    expect(isRecord(parsed), 'JSON object');
    return { status: response.status, raw: parsed };
}
function jsonPost(body) {
    return { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
const STATUSES = ['queued', 'proof_ready', 'conflicted', 'checks_failed', 'nothing_to_integrate', 'approved', 'stale', 'integration_failed', 'integrated', 'withdrawn'];
function parseFiles(v, what) { expect(Array.isArray(v), what); return v; }
export function parseQueueItem(raw) {
    expect(isRecord(raw), 'queue item');
    const x = raw;
    expect(isStr(x.id) && isStr(x.title) && isStr(x.agentId) && isStr(x.worktreeId) && isStr(x.worktreeBranch) && isNum(x.revision) && isStr(x.baseCommit) && isStr(x.headCommit) && isStr(x.diffDigest) && isStr(x.status) && STATUSES.includes(x.status), 'queue item fields');
    expect(Array.isArray(x.changedFiles), 'changedFiles');
    if (x.proof !== undefined) {
        expect(isRecord(x.proof) && Array.isArray(x.proof.checks) && Array.isArray(x.proof.conflicts), 'proof');
    }
    if (x.approval !== undefined) {
        expect(isRecord(x.approval) && isStr(x.approval.approvalId), 'approval');
    }
    return raw;
}
export function parseQueueSnapshot(raw) { expect(isRecord(raw) && typeof raw.enabled === 'boolean' && isNum(raw.generatedAtMs) && Array.isArray(raw.items), 'queue snapshot'); const r = raw; return { enabled: r.enabled, generatedAtMs: r.generatedAtMs, items: r.items.map(parseQueueItem) }; }
export async function fetchIntegrationQueue(scope, fetchImpl = fetch, signal) {
    const r = await send(INTEGRATION_ROUTE + '?' + enc(scope), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl);
    return parseQueueSnapshot(r.raw);
}
function itemInput(scope, itemId, action, extra = {}) { return jsonPost({ sessionId: scope.sessionId, teamId: scope.teamId, action, itemId, ...extra }); }
export async function enqueueIntegration(scope, input, fetchImpl = fetch) {
    const payload = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'enqueue', worktreeId: input.worktreeId, title: input.title };
    if (input.taskId)
        payload.taskId = input.taskId;
    return parseQueueItem((await send(INTEGRATION_ROUTE, jsonPost(payload), fetchImpl)).raw);
}
export async function integrationItemAction(scope, action, itemId, fetchImpl = fetch) { return parseQueueItem((await send(INTEGRATION_ROUTE, itemInput(scope, itemId, action), fetchImpl)).raw); }
export async function fetchIntegrationDiff(scope, itemId, fetchImpl = fetch) {
    const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'diff'), fetchImpl)).raw;
    expect(isStr(raw.itemId) && isStr(raw.agentId) && isNum(raw.revision) && isStr(raw.diff) && isStr(raw.digest) && Array.isArray(raw.files), 'agent diff');
    return raw;
}
export async function fetchIntegrationDraft(scope, itemId, fetchImpl = fetch) {
    const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'draft'), fetchImpl)).raw;
    expect(isStr(raw.title) && isStr(raw.body) && isStr(raw.baseBranch) && isStr(raw.headBranch) && isStr(raw.itemId) && isStr(raw.headCommit) && isNum(raw.revision) && raw.networkCreated === false && isRecord(raw.testSummary) && Array.isArray(raw.files), 'draft PR');
    return raw;
}
export function approvalBinding(item) {
    if (item.status !== 'proof_ready' || item.proof === undefined || item.proof.status !== 'clean' || item.approval !== undefined)
        return null;
    const p = item.proof;
    return { itemId: item.id, expectedRevision: item.revision, expectedHead: item.headCommit, expectedBase: item.baseCommit, expectedTargetCommit: p.targetCommit };
}
export function approvalPayload(scope, binding) {
    const out = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'approve', itemId: binding.itemId, expectedRevision: binding.expectedRevision, expectedHead: binding.expectedHead, expectedBase: binding.expectedBase, expectedTargetCommit: binding.expectedTargetCommit };
    if (binding.ttlMs !== undefined)
        out.ttlMs = binding.ttlMs;
    if (binding.note !== undefined && binding.note.trim() !== '')
        out.note = binding.note.trim();
    return out;
}
export async function approveIntegration(scope, binding, fetchImpl = fetch) {
    const raw = (await send(INTEGRATION_ROUTE, jsonPost(approvalPayload(scope, binding)), fetchImpl)).raw;
    expect(isStr(raw.approvalId) && isStr(raw.itemId) && isStr(raw.approver) && isNum(raw.revision) && isStr(raw.baseCommit) && isStr(raw.headCommit) && isStr(raw.targetCommit) && isStr(raw.candidateCommit) && isStr(raw.diffDigest) && isStr(raw.approvedAt), 'integration approval');
    return raw;
}
export async function integrateApproved(scope, itemId, approvalId, fetchImpl = fetch) {
    const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'integrate', { approvalId }), fetchImpl)).raw;
    const item = parseQueueItem(raw);
    expect(item.status === 'integrated' && item.integration !== undefined, 'integrated record');
    return item;
}
export function shortCommit(commit, n = 10) { if (!commit)
    return '—'; return commit.length > n ? commit.slice(0, n) + '…' : commit; }
function parseReport(raw) { expect(isRecord(raw) && isRecord(raw.summary) && isRecord(raw.config) && isRecord(raw.summary.outcomes) && isRecord(raw.summary.tokens) && isRecord(raw.summary.evidence) && isRecord(raw.cohorts) && Array.isArray(raw.cohorts.templates) && Array.isArray(raw.cohorts.roles) && Array.isArray(raw.cohorts.models) && Array.isArray(raw.recommendations) && Array.isArray(raw.caveats) && raw.advisoryOnly === true && raw.readOnly === true, 'insights report'); return raw; }
function parseEvidence(raw) { expect(isRecord(raw) && isRecord(raw.tracing) && isRecord(raw.usage) && typeof raw.ratesConfigured === 'boolean', 'insights evidence'); return raw; }
export async function fetchInsights(scope, options = {}, fetchImpl = fetch, signal) {
    const min = options.minSamples !== undefined && Number.isSafeInteger(options.minSamples) && options.minSamples > 0 ? String(options.minSamples) : undefined;
    const { raw } = await send(INSIGHTS_ROUTE + '?' + enc(scope, { view: options.view ?? 'current', minSamples: min }), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl);
    if (options.view === 'stored') {
        expect(raw.schema === 'agent-teams-insights-stored' && isRecord(raw.record) && isNum(raw.record.revision) && isNum(raw.record.savedAtMs) && isRecord(raw.record.digest) && isStr(raw.record.digest.value), 'stored insights');
        const rec = raw.record;
        return { kind: 'stored', report: parseReport(rec.report), revision: rec.revision, savedAtMs: rec.savedAtMs, digest: rec.digest, archived: raw.archived !== false };
    }
    expect(raw.schema === 'agent-teams-insights-response' && isNum(raw.generatedAtMs), 'current insights');
    return { kind: 'current', report: parseReport(raw.report), evidence: parseEvidence(raw.evidence), archived: raw.archived === true, generatedAtMs: raw.generatedAtMs };
}
export async function snapshotInsights(scope, minSamples, fetchImpl = fetch) {
    const payload = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'snapshot' };
    if (minSamples !== undefined)
        payload.minSamples = minSamples;
    const raw = (await send(INSIGHTS_ROUTE, jsonPost(payload), fetchImpl)).raw;
    expect(raw.ok === true && raw.schema === 'agent-teams-insights-snapshot' && isNum(raw.revision) && isNum(raw.savedAtMs) && isNum(raw.bytes) && isRecord(raw.digest) && isStr(raw.digest.value) && isStr(raw.teamId), 'insights snapshot receipt');
    return raw;
}
export function formatRate(rate) { if (rate === null || rate === undefined || !Number.isFinite(rate))
    return '—'; return Math.round(rate * 1000) / 10 + '%'; }
export function formatUsd(cost) { if (cost.exactUsd !== null && cost.exactUsd !== undefined)
    return '$' + cost.exactUsd; if (cost.valueUsd === null)
    return '—'; return '$' + cost.valueUsd.toFixed(4); }
export async function fetchAuditVerification(scope, fetchImpl = fetch, signal) {
    const raw = (await send(AUDIT_VERIFY_ROUTE + '?' + enc(scope), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl)).raw;
    expect(raw.schema === 'agent-teams-security-audit-verification' && typeof raw.ok === 'boolean' && isStr(raw.status) && isStr(raw.algorithm) && isNum(raw.generatedAtMs) && isRecord(raw.verification) && typeof raw.verification.ok === 'boolean' && isStr(raw.verification.status) && isStr(raw.verification.algorithm) && Array.isArray(raw.verification.issues) && isNum(raw.verification.segments) && isNum(raw.verification.records) && isNum(raw.verification.chained) && isNum(raw.verification.unchained), 'audit verification');
    return raw;
}
const RECEIPT_STATUSES = ['pending', 'committed', 'unknown', 'rolled_back'];
export async function fetchRecoverySnapshot(scope, fetchImpl = fetch, signal) {
    const raw = (await send(RECOVERY_ROUTE + '?' + enc(scope, { worktreeId: scope.worktreeId }), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl)).raw;
    expect(raw.schema === 'agent-teams-recovery-snapshot' && isNum(raw.generatedAt) && isStr(raw.teamId) && raw.teamId === scope.teamId && isRecord(raw.scope) && (raw.scope.kind === 'primary' || raw.scope.kind === 'worktree') && isRecord(raw.journal) && Array.isArray(raw.receipts) && Array.isArray(raw.unconfirmedReceiptIds) && isRecord(raw.checkpoint) && isRecord(raw.gitCheckpoints) && Array.isArray(raw.gitCheckpoints.entries) && Array.isArray(raw.classifications) && isRecord(raw.boundary) && Array.isArray(raw.boundary.nonReversibleSurfaces) && typeof raw.hooksInstalled === 'boolean', 'recovery snapshot');
    const expectedWorktree = scope.worktreeId ?? null;
    const scopeView = raw.scope;
    expect(scopeView.kind === (expectedWorktree === null ? 'primary' : 'worktree') && scopeView.worktreeId === expectedWorktree, 'recovery scope binding');
    expect(scopeView.root === undefined || isStr(scopeView.root), 'recovery scope root');
    for (const receipt of raw.receipts) {
        expect(isRecord(receipt) && isStr(receipt.id) && isStr(receipt.target) && isStr(receipt.operation) && isStr(receipt.status) && RECEIPT_STATUSES.includes(receipt.status) && typeof receipt.restoreAvailable === 'boolean' && typeof receipt.requiresForce === 'boolean' && isRecord(receipt.preImage), 'recovery receipt');
    }
    return raw;
}
export function parseRollbackResult(raw) {
    expect(isRecord(raw) && raw.schema === 'agent-teams-recovery-rollback-result' && typeof raw.ok === 'boolean' && isStr(raw.status) && Array.isArray(raw.results) && isRecord(raw.boundary), 'rollback result');
    for (const item of raw.results) {
        expect(isRecord(item) && isStr(item.receiptId) && isStr(item.status) && typeof item.changed === 'boolean', 'rollback item');
    }
    return raw;
}
export function selectableReceipt(receipt) { return receipt.restoreAvailable && receipt.status !== 'pending' && receipt.status !== 'rolled_back'; }
export async function rollbackReceipts(scope, receiptIds, force, fetchImpl = fetch) {
    let response;
    try {
        response = await fetchImpl(RECOVERY_ROUTE, jsonPost({ sessionId: scope.sessionId, teamId: scope.teamId, ...(scope.worktreeId === undefined ? {} : { worktreeId: scope.worktreeId }), action: 'rollback', confirm: ROLLBACK_CONFIRMATION, receiptIds: [...receiptIds], force: force === true }));
    }
    catch (cause) {
        if (cause instanceof Error && cause.name === 'AbortError')
            throw new HubRequestError('aborted', 'Request cancelled');
        throw new HubRequestError('network_error', 'The recovery service could not be reached');
    }
    let body;
    try {
        body = await response.json();
    }
    catch {
        body = null;
    }
    if (isRecord(body) && body.schema === 'agent-teams-recovery-rollback-result' && Array.isArray(body.results))
        return { httpStatus: response.status, result: parseRollbackResult(body) };
    if (!response.ok) {
        const raw = isRecord(body) ? body : {};
        const code = isStr(raw.code) ? raw.code : 'rollback_failed';
        const status = response.status;
        throw new HubRequestError(code, isStr(raw.error) ? raw.error : 'Rollback was not accepted', status, raw);
    }
    throw new HubRequestError('invalid_response', 'Malformed rollback response');
}
export function receiptBaseline(receipt) { if (receipt.postImage !== undefined)
    return 'observed'; if (receipt.expectedPostImage !== undefined)
    return 'declared'; return 'none'; }
export function receiptImageLabel(image) { if (!image)
    return '—'; return image.exists ? image.size + ' B · ' + image.sha256.slice(0, 12) + '…' : 'absent'; }
