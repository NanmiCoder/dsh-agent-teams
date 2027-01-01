import { redactSensitiveText } from "./member-observability.js";
export const OPERATIONS_ROUTE = '/plugins/dsh-agent-teams/operations';
export const SECURITY_ROUTE = '/plugins/dsh-agent-teams/security';
export const OPERATIONS_POLL_MS = 5_000;
export const SECURITY_POLL_MS = 10_000;
export const INTEGRATION_TARGET_MAX_LENGTH = 256;
/** Typed failure without raw server prose; only a bounded machine code and HTTP status cross the UI boundary. */
export class OperationsRequestError extends Error {
    code;
    status;
    constructor(code, status) {
        super(code);
        this.name = 'OperationsRequestError';
        this.code = code;
        if (status !== undefined)
            this.status = status;
    }
}
const BUDGET_REASONS = ['token', 'cost', 'wall', 'stalled'];
const BUDGET_STATES = ['ok', 'warning', 'exhausted'];
const MEMBER_PHASES = ['active', 'completed', 'failed', 'cancelled'];
const WORKTREE_STATES = ['provisioning', 'ready', 'failed', 'cleanup_pending', 'removed'];
const PLAN_STATUSES = ['up_to_date', 'fast_forward', 'merge', 'conflict'];
const PLAN_REASONS = ['target_checked_out', 'conflict'];
const AUDIT_TYPES = ['tool_attempt', 'tool_allowed', 'tool_failed', 'tool_denied', 'approval_requested', 'approval_allowed', 'approval_rejected', 'approval_cancelled', 'approval_unavailable'];
const RISKS = ['read_only', 'coordination', 'shell', 'filesystem_write', 'network', 'code_execution', 'unknown'];
const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
function fail() { throw new OperationsRequestError('invalid_response'); }
function isRecord(value) { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function record(value) { if (!isRecord(value))
    fail(); return value; }
function text(value, max = 512) { if (typeof value !== 'string')
    fail(); return redactSensitiveText(value, max); }
function strictText(value) { if (typeof value !== 'string')
    fail(); return value; }
function boolean(value) { if (typeof value !== 'boolean')
    fail(); return value; }
function finite(value) { if (typeof value !== 'number' || !Number.isFinite(value))
    fail(); return value; }
function nonNegative(value) { const n = finite(value); if (n < 0)
    fail(); return n; }
function nullableNumber(value) { return value === null ? null : nonNegative(value); }
function nullableString(value) { return value === null ? null : strictText(value); }
function list(value) { if (!Array.isArray(value))
    fail(); return value; }
function strings(value, max = 512) { return list(value).map(item => text(item, max)); }
function oneOf(value, allowed) { if (typeof value !== 'string' || !allowed.includes(value))
    fail(); return value; }
function reasons(value) {
    const result = [];
    for (const item of list(value)) {
        const reason = oneOf(item, BUDGET_REASONS);
        if (!result.includes(reason))
            result.push(reason);
    }
    return result;
}
function safeCode(value) {
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    return ERROR_CODE_PATTERN.test(trimmed) ? trimmed : null;
}
function optionalRedacted(value, max) {
    if (typeof value !== 'string' || value.trim() === '')
        return null;
    const cleaned = redactSensitiveText(value, max);
    return cleaned === '' ? null : cleaned;
}
function parseLimits(raw) {
    const r = record(raw);
    const warningRatio = finite(r['warningRatio']);
    if (warningRatio <= 0 || warningRatio >= 1)
        fail();
    return {
        maxTokens: nullableNumber(r['maxTokens']), maxCostUsd: nullableNumber(r['maxCostUsd']),
        maxWallTimeMs: nullableNumber(r['maxWallTimeMs']), stallTimeoutMs: nullableNumber(r['stallTimeoutMs']),
        stallGraceMs: nonNegative(r['stallGraceMs']), warningRatio,
    };
}
function parseUsage(raw) {
    const r = record(raw);
    const categories = record(r['tokensByCategory']);
    const byModelRaw = record(r['byModel']);
    const models = Object.entries(byModelRaw).map(([model, value]) => ({ model: redactSensitiveText(model, 120), totalTokens: nonNegative(record(value)['totalTokens']) }));
    const lastModel = r['lastModel'] === null ? null : redactSensitiveText(strictText(r['lastModel']), 120);
    return {
        totalTokens: nonNegative(r['totalTokens']), inputTokens: nonNegative(categories['input']), outputTokens: nonNegative(categories['output']),
        cacheReadTokens: nonNegative(categories['cacheRead']), cacheWriteTokens: nonNegative(categories['cacheWrite']), models,
        eventCount: nonNegative(r['eventCount']), duplicateEventsIgnored: nonNegative(r['duplicateEventsIgnored']), lastModel,
    };
}
function parseCost(raw) {
    const r = record(raw);
    if (r['kind'] !== 'estimate')
        fail();
    const estimatedUsd = nullableNumber(r['estimatedUsd']);
    const exactRaw = r['exactUsd'] === null ? null : strictText(r['exactUsd']);
    const exactUsd = exactRaw !== null && /^\d+(?:\.\d+)?$/.test(exactRaw) && exactRaw.length <= 48 ? exactRaw : null;
    return {
        kind: 'estimate', estimatedUsd, exactUsd: estimatedUsd === null ? null : exactUsd,
        limitUsd: nullableNumber(r['limitUsd']), complete: boolean(r['complete']), unpricedTokens: nonNegative(r['unpricedTokens']),
    };
}
function parseTiming(raw) {
    const r = record(raw);
    return {
        startedAtMs: finite(r['startedAtMs']), observedAtMs: finite(r['observedAtMs']), wallTimeMs: nonNegative(r['wallTimeMs']),
        lastProgressAtMs: finite(r['lastProgressAtMs']), sinceLastProgressMs: nonNegative(r['sinceLastProgressMs']),
        lastHeartbeatAtMs: r['lastHeartbeatAtMs'] === null ? null : finite(r['lastHeartbeatAtMs']),
        sinceLastHeartbeatMs: nullableNumber(r['sinceLastHeartbeatMs']), terminalAtMs: r['terminalAtMs'] === null ? null : finite(r['terminalAtMs']),
    };
}
function parseBudgets(raw) {
    const r = record(raw);
    const governance = record(r['governance']);
    const summary = record(governance['summary']);
    const enforcement = record(r['enforcement']);
    const members = list(governance['members']).map((item) => {
        const m = record(item);
        return {
            memberId: strictText(m['memberId']), taskId: nullableString(m['taskId']), phase: oneOf(m['phase'], MEMBER_PHASES),
            terminal: boolean(m['terminal']), epoch: nonNegative(m['epoch']), state: oneOf(m['state'], BUDGET_STATES),
            reasons: reasons(m['reasons']), exhaustedReasons: reasons(m['exhaustedReasons']), warningReasons: reasons(m['warningReasons']),
            budget: parseLimits(m['budget']), usage: parseUsage(m['usage']), cost: parseCost(m['cost']), timing: parseTiming(m['timing']),
        };
    });
    const proposals = list(governance['actions']).map((item) => {
        const a = record(item);
        if (a['kind'] !== 'stop_member' || a['scope'] !== 'member')
            fail();
        const target = record(a['target']);
        return { id: strictText(a['id']), memberId: strictText(target['memberId']), taskId: nullableString(target['taskId']), reasons: reasons(a['reasons']), proposedAtMs: finite(a['proposedAtMs']) };
    });
    const actionErrorsRaw = record(enforcement['actionErrors']);
    const actionErrors = Object.entries(actionErrorsRaw).map(([id, message]) => {
        if (typeof message !== 'string')
            fail();
        return { id: redactSensitiveText(id, 160), message: redactSensitiveText(message, 240) };
    });
    return {
        configured: boolean(r['configured']), generatedAtMs: finite(r['generatedAtMs']), nowMs: finite(governance['nowMs']), members, proposals,
        summary: { ok: nonNegative(summary['ok']), warning: nonNegative(summary['warning']), exhausted: nonNegative(summary['exhausted']), terminal: nonNegative(summary['terminal']) },
        enforcement: {
            intervalMs: nonNegative(enforcement['intervalMs']), lastTickAtMs: enforcement['lastTickAtMs'] === undefined ? null : finite(enforcement['lastTickAtMs']),
            lastTickError: optionalRedacted(enforcement['lastTickError'], 240), executedActionIds: list(enforcement['executedActionIds']).map(item => strictText(item)), actionErrors,
        },
    };
}
function parseRecord(raw) {
    const r = record(raw);
    const integrations = list(r['integrations']).map((item) => {
        const i = record(item);
        return {
            at: strictText(i['at']), targetBranch: text(i['targetBranch'], 256), previousTargetCommit: text(i['previousTargetCommit'], 128),
            sourceCommit: text(i['sourceCommit'], 128), newTargetCommit: text(i['newTargetCommit'], 128), strategy: oneOf(i['strategy'], ['fast_forward', 'merge']),
        };
    });
    return {
        id: strictText(r['id']), memberId: strictText(r['memberId']), name: r['name'] === undefined ? null : text(r['name'], 160),
        taskId: r['taskId'] === undefined ? null : text(r['taskId'], 160), branch: text(r['branch'], 256), baseCommit: text(r['baseCommit'], 128),
        headCommit: r['headCommit'] === null ? null : text(r['headCommit'], 128), state: oneOf(r['state'], WORKTREE_STATES),
        createdAt: strictText(r['createdAt']), updatedAt: strictText(r['updatedAt']), integrations,
        lastError: r['lastError'] === undefined ? null : optionalRedacted(r['lastError'], 240),
    };
}
function parseWorktreeStatus(raw) {
    const r = record(raw);
    const changes = list(r['changes']).map((item) => {
        const c = record(item);
        return { path: text(c['path'], 512), staged: boolean(c['staged']), unstaged: boolean(c['unstaged']), untracked: boolean(c['untracked']), conflicted: boolean(c['conflicted']) };
    });
    return {
        worktreeId: strictText(r['worktreeId']), branch: text(r['branch'], 256), headCommit: text(r['headCommit'], 128), aheadOfBase: nonNegative(r['aheadOfBase']),
        clean: boolean(r['clean']), stagedCount: list(r['staged']).length, unstagedCount: list(r['unstaged']).length, untrackedCount: list(r['untracked']).length,
        conflicted: strings(r['conflicted'], 512), changedFiles: strings(r['changedFiles'], 512), changes,
    };
}
function parseWorktrees(raw) {
    const r = record(raw);
    const entries = list(r['entries']).map((item) => {
        const e = record(item);
        const status = e['status'] === null ? null : parseWorktreeStatus(e['status']);
        let statusErrorCode = null;
        if (e['statusError'] !== undefined) {
            const statusError = record(e['statusError']);
            statusErrorCode = safeCode(statusError['code']) ?? 'unknown_error';
        }
        return { record: parseRecord(e['record']), memberName: text(e['memberName'], 120), status, statusErrorCode };
    });
    let recovery = null;
    if (r['recovery'] !== null && r['recovery'] !== undefined) {
        const rec = record(r['recovery']);
        const recEntries = list(rec['entries']).map(record);
        recovery = { checkedAt: strictText(rec['checkedAt']), entries: recEntries.length, issues: recEntries.reduce((sum, entry) => sum + (Array.isArray(entry['issues']) ? entry['issues'].length : 0), 0) };
    }
    const selection = oneOf(r['selection'], ['all', 'explicit', 'disabled']);
    const enabled = boolean(r['enabled']);
    return { enabled, enabledInRepository: boolean(r['enabledInRepository']), selection, selectedMembers: list(r['selectedMembers']).map(item => text(item, 120)), entries, recovery };
}
export function parseOperationsSnapshot(raw) {
    const r = record(raw);
    if (r['version'] !== 1)
        fail();
    return { version: 1, teamId: strictText(r['teamId']), generatedAtMs: finite(r['generatedAtMs']), budgets: parseBudgets(r['budgets']), worktrees: parseWorktrees(r['worktrees']) };
}
function parseIntegrationPlan(raw) {
    const r = record(raw);
    const reason = r['reason'] === undefined ? undefined : oneOf(r['reason'], PLAN_REASONS);
    const plan = {
        worktreeId: strictText(r['worktreeId']), memberId: strictText(r['memberId']), sourceBranch: text(r['sourceBranch'], 256), sourceRef: text(r['sourceRef'], 320),
        sourceCommit: text(r['sourceCommit'], 128), targetBranch: text(r['targetBranch'], 256), targetRef: text(r['targetRef'], 320), targetCommit: text(r['targetCommit'], 128),
        targetCheckedOut: boolean(r['targetCheckedOut']), status: oneOf(r['status'], PLAN_STATUSES), conflicts: strings(r['conflicts'], 512),
        fastForwardCommit: r['fastForwardCommit'] === null ? null : text(r['fastForwardCommit'], 128), applicable: boolean(r['applicable']),
        ...(reason === undefined ? {} : { reason }),
    };
    if (plan.applicable && reason !== undefined)
        fail();
    if (!plan.applicable && reason === undefined)
        fail();
    if (plan.targetCheckedOut && plan.status !== 'up_to_date' && plan.applicable)
        fail();
    return plan;
}
function parseIntegrationResult(raw, expected) {
    const r = record(raw);
    const plan = parseIntegrationPlan(r);
    const applied = boolean(r['applied']);
    const previousTargetCommit = text(r['previousTargetCommit'], 128);
    if (plan.worktreeId !== expected.worktreeId || plan.targetBranch !== expected.targetBranch || plan.targetRef !== expected.targetRef)
        fail();
    if (plan.sourceCommit !== expected.sourceCommit || plan.targetCommit !== expected.targetCommit)
        fail();
    if (applied) {
        if (plan.status !== 'fast_forward' && plan.status !== 'merge')
            fail();
        const newTargetCommit = text(r['newTargetCommit'], 128);
        const strategy = oneOf(r['strategy'], ['fast_forward', 'merge']);
        if (strategy !== plan.status || newTargetCommit === '')
            fail();
        return { ...plan, applied, previousTargetCommit, newTargetCommit, strategy };
    }
    if (r['newTargetCommit'] !== undefined || r['strategy'] !== undefined)
        fail();
    return { ...plan, applied, previousTargetCommit };
}
export function parseSecuritySnapshot(raw) {
    const r = record(raw);
    if (r['ok'] !== true)
        fail();
    const sandboxRaw = record(r['sandbox']);
    const auditRaw = record(r['audit']);
    if (auditRaw['teamOnly'] !== true)
        fail();
    const events = [];
    for (const item of list(auditRaw['events'])) {
        if (!isRecord(item))
            continue;
        let type;
        try {
            type = oneOf(item['type'], AUDIT_TYPES);
        }
        catch {
            continue;
        }
        if (typeof item['ts'] !== 'string')
            continue;
        const parsedTs = new Date(item['ts']);
        if (!Number.isFinite(parsedTs.getTime()))
            continue;
        const risk = typeof item['risk'] === 'string' && RISKS.includes(item['risk']) ? item['risk'] : null;
        const mode = item['mode'] === 'standard' || item['mode'] === 'hardened' ? item['mode'] : null;
        events.push({
            ts: parsedTs.toISOString(), type, mode, memberName: typeof item['memberName'] === 'string' ? redactSensitiveText(item['memberName'], 100) : '',
            tool: typeof item['tool'] === 'string' ? redactSensitiveText(item['tool'], 160) : '', risk,
            approvalRequired: typeof item['approvalRequired'] === 'boolean' ? item['approvalRequired'] : null,
            code: typeof item['code'] === 'string' ? redactSensitiveText(item['code'], 80) : '',
            reason: typeof item['reason'] === 'string' ? redactSensitiveText(item['reason'], 240) : '',
        });
    }
    const mode = oneOf(r['mode'], ['standard', 'hardened']);
    const hardened = boolean(r['hardened']);
    if (hardened !== (mode === 'hardened'))
        fail();
    return {
        ok: true, mode, hardened,
        sandbox: {
            status: oneOf(sandboxRaw['status'], ['available', 'unavailable', 'error']),
            runner: sandboxRaw['runner'] === undefined ? '' : text(sandboxRaw['runner'], 160),
            enforcement: sandboxRaw['enforcement'] === 'full' || sandboxRaw['enforcement'] === 'partial' ? sandboxRaw['enforcement'] : null,
            sandboxServiceMounted: boolean(sandboxRaw['sandboxServiceMounted']), sandboxPolicyServiceMounted: boolean(sandboxRaw['sandboxPolicyServiceMounted']),
            filesystemConfinementAvailable: boolean(sandboxRaw['filesystemConfinementAvailable']), shellConfinementAvailable: boolean(sandboxRaw['shellConfinementAvailable']),
            configuredMemberMode: oneOf(sandboxRaw['configuredMemberMode'], SANDBOX_MODES), guarantees: text(sandboxRaw['guarantees'], 1000), note: text(sandboxRaw['note'], 1000),
        },
        audit: { retention: text(auditRaw['retention'], 240), events, stored: nonNegative(auditRaw['stored']), truncated: boolean(auditRaw['truncated']), teamOnly: true },
        limitations: strings(r['limitations'], 1000),
    };
}
function query(path, params) {
    const search = new URLSearchParams(params);
    return `${path}?${search.toString()}`;
}
async function requestJson(url, init, fetchImpl = fetch) {
    let response;
    try {
        response = await fetchImpl(url, init);
    }
    catch {
        throw new OperationsRequestError('network');
    }
    const raw = await response.text().catch(() => '');
    let body = undefined;
    if (raw !== '') {
        try {
            body = JSON.parse(raw);
        }
        catch {
            body = undefined;
        }
    }
    if (!response.ok) {
        let code = 'http_error';
        if (isRecord(body)) {
            const parsed = safeCode(body['code']);
            if (parsed !== null)
                code = parsed;
        }
        throw new OperationsRequestError(code, response.status);
    }
    if (body === undefined)
        throw new OperationsRequestError('invalid_response', response.status);
    return body;
}
export async function fetchOperationsSnapshot(input) {
    const url = query(OPERATIONS_ROUTE, { sessionId: input.sessionId, teamId: input.teamId });
    const body = await requestJson(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }, input.fetchImpl);
    return parseOperationsSnapshot(body);
}
export async function fetchSecuritySnapshot(input) {
    const params = { sessionId: input.sessionId, teamId: input.teamId };
    if (input.limit !== undefined)
        params['limit'] = String(Math.max(1, Math.min(500, Math.floor(input.limit))));
    const body = await requestJson(query(SECURITY_ROUTE, params), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }, input.fetchImpl);
    return parseSecuritySnapshot(body);
}
async function postOperations(input, action, extra, fetchImpl) {
    return requestJson(OPERATIONS_ROUTE, {
        method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ sessionId: input.sessionId, teamId: input.teamId, action, worktreeId: input.worktreeId, ...extra }),
    }, fetchImpl);
}
export async function postPlanIntegration(input) {
    const body = await postOperations(input, 'plan_integration', { target: input.target.trim() }, input.fetchImpl);
    return parseIntegrationPlan(body);
}
/** Applies a previously reviewed plan pinned to its expected target commit. Never called from render. */
export async function postIntegrateWorktree(input) {
    const body = await postOperations(input, 'integrate', { target: input.target, expectedTargetCommit: input.expectedTargetCommit }, input.fetchImpl);
    return parseIntegrationResult(body, input.expected);
}
export function asOperationsError(error) {
    if (error instanceof OperationsRequestError)
        return error;
    return new OperationsRequestError('invalid_response');
}
export function operationsErrorIsAmbiguous(code, status) {
    return code === 'network' || code === 'invalid_response' || code === 'internal_error' || code === 'http_error' || code === 'git_command_failed' || code === 'target_update_failed' || (status !== undefined && status >= 500);
}
export function validateIntegrationTarget(value) {
    const trimmed = value.trim();
    if (trimmed === '')
        return 'targetRequired';
    if (trimmed.length > INTEGRATION_TARGET_MAX_LENGTH)
        return 'targetTooLong';
    if (/[\u0000-\u001f\u007f]/.test(trimmed))
        return 'targetControlCharacters';
    return null;
}
export function memberBudgetRecord(snapshot, memberId) {
    if (snapshot === undefined || memberId === '')
        return undefined;
    return snapshot.members.find(member => member.memberId === memberId);
}
export function worktreeEntriesForMember(worktrees, memberName) {
    if (worktrees === undefined)
        return [];
    return worktrees.entries.filter(entry => entry.memberName === memberName);
}
export function auditEventsForMember(events, memberName) {
    const cleaned = redactSensitiveText(memberName, 100);
    return events.filter(event => event.memberName === cleaned);
}
export function operationErrorKey(code) {
    switch (code) {
        case 'network':
        case 'invalid_response':
        case 'http_error':
        case 'invalid_request':
        case 'invalid_input':
        case 'invalid_config':
        case 'team_not_found':
        case 'member_not_found':
        case 'worktree_not_found':
        case 'worktrees_disabled':
        case 'member_active':
        case 'governance_state_corrupt':
        case 'internal_error':
        case 'unsupported_git':
        case 'git_command_failed':
        case 'worktree_dirty':
        case 'target_checked_out':
        case 'target_changed':
        case 'source_moved':
        case 'target_update_failed':
        case 'integration_blocked':
        case 'worktree_not_ready':
        case 'worktree_missing':
        case 'worktree_not_registered':
        case 'worktree_branch_mismatch':
        case 'unresolved_conflicts':
        case 'unmerged_commits':
        case 'cleanup_incomplete':
        case 'metadata_mismatch':
        case 'corrupt_record':
        case 'worktree_locked':
            return ('ops.error.' + code);
        default: return 'ops.error.generic';
    }
}
export function formatOperationsError(t, error) {
    return t(operationErrorKey(error.code), { status: error.status === undefined ? '—' : String(error.status) });
}
export function budgetReasonKey(reason) { return ('ops.budget.reason.' + reason); }
export function budgetStateKey(state) { return ('ops.budget.state.' + state); }
export function memberPhaseKey(phase) { return ('ops.budget.phase.' + phase); }
export function worktreeRecordStateKey(state) { return ('ops.worktrees.state.' + state); }
export function auditTypeKey(type) { return ('ops.audit.event.' + type); }
export function auditRiskKey(risk) { return ('ops.audit.risk.' + risk); }
export function sandboxModeKey(mode) { return ('ops.security.modeName.' + mode); }
export function planStatusKey(status) { return ('ops.integrate.status.' + status); }
export function strategyKey(strategy) { return ('ops.integrate.strategy.' + strategy); }
/** Integer counts stay exact (no compact rounding) because they are compared with explicit budgets. */
export function formatOperationsCount(value) {
    if (!Number.isFinite(value))
        return '0';
    const rounded = Math.round(Math.max(0, value));
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
export function formatOperationsDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0)
        return '0ms';
    if (ms < 1_000)
        return `${Math.round(ms)}ms`;
    if (ms < 60_000)
        return `${(ms / 1_000).toFixed(1)}s`;
    const totalSeconds = Math.round(ms / 1_000);
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor((totalSeconds % 86_400) / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0)
        return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    if (hours > 0)
        return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}
export function formatOperationsTime(value) {
    if (value === null || value === undefined || value === '')
        return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()))
        return '';
    return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}
/** Formats USD only for an explicit priced estimate; never turns an absent rate into $0. */
export function formatEstimatedUsd(cost) {
    if (cost.estimatedUsd === null || !Number.isFinite(cost.estimatedUsd) || cost.estimatedUsd < 0)
        return null;
    if (cost.exactUsd !== null && cost.exactUsd !== '') {
        const [whole = '0', fraction = ''] = cost.exactUsd.split('.');
        const groupedWhole = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        const trimmed = fraction.replace(/0+$/, '');
        return '$' + groupedWhole + (trimmed === '' ? '' : '.' + trimmed.slice(0, 8));
    }
    return '$' + cost.estimatedUsd.toFixed(8).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}
/** Non-clamped percentage for a limit meter, or null when no finite positive limit exists. */
export function budgetPercent(used, limit) {
    if (limit === null || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used))
        return null;
    return (Math.max(0, used) / limit) * 100;
}
export function sandboxWarningKind(sandbox) {
    if (sandbox.status === 'error')
        return 'error';
    if (sandbox.status === 'unavailable')
        return 'unavailable';
    if (sandbox.configuredMemberMode === 'danger-full-access')
        return 'danger';
    if (sandbox.enforcement !== 'full')
        return 'partial';
    return 'none';
}
