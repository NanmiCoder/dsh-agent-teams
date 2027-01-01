/** Typed client for the owner-scoped v0.5 integration facade (security, budgets, preflight). No host-internal imports. */
import { requestDashboardJson } from "./dashboard-api.js";
export const INTEGRATION_ACTION_PATH = '/integration/actions';
/** POST one canonical action. The facade accepts canonical snake_case fields; sessionId/action are added here and never trusted from fields. */
export function runIntegrationAction(sessionId, action, fields = {}, options = {}) {
    const clean = sessionId.trim();
    if (clean === '')
        return Promise.reject(new Error('A workspace session id is required for integration actions.'));
    return requestDashboardJson(INTEGRATION_ACTION_PATH, { method: 'POST', body: { ...fields, sessionId: clean, action }, signal: options.signal, fetchImpl: options.fetchImpl });
}
export function fetchSecuritySnapshot(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'security_snapshot', { team_id: teamId, ...(options.limit === undefined ? {} : { limit: options.limit }) }, options); }
export function setNetworkPolicy(sessionId, teamId, policy, options = {}) { return runIntegrationAction(sessionId, 'network_set', { team_id: teamId, policy }, options); }
export function clearNetworkPolicy(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'network_clear', { team_id: teamId }, options); }
export function registerSecretReference(sessionId, teamId, request, options = {}) { return runIntegrationAction(sessionId, 'secret_register', { team_id: teamId, request }, options); }
export function issueSecretLease(sessionId, teamId, request, options = {}) { return runIntegrationAction(sessionId, 'secret_issue_lease', { team_id: teamId, request }, options); }
export function revokeSecretLease(sessionId, teamId, leaseId, agentId, options = {}) { return runIntegrationAction(sessionId, 'secret_revoke_lease', { team_id: teamId, lease_id: leaseId, ...(agentId === undefined || agentId === '' ? {} : { agent_id: agentId }) }, options); }
export function listSecretLeases(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'secret_list_leases', { team_id: teamId }, options); }
export function activateEmergencyStop(sessionId, teamId, reason, options = {}) { return runIntegrationAction(sessionId, 'emergency_stop', { team_id: teamId, reason }, options); }
export function clearEmergencyStop(sessionId, teamId, reason, options = {}) { return runIntegrationAction(sessionId, 'emergency_clear', { team_id: teamId, ...(reason === undefined || reason.trim() === '' ? {} : { reason }) }, options); }
export function exportSecurityAudit(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'audit_export', { team_id: teamId, ...(options.limit === undefined ? {} : { limit: options.limit }) }, options); }
export function verifyExportedSecurityAudit(sessionId, audit, trustedHead, options = {}) { return runIntegrationAction(sessionId, 'audit_verify', { audit, ...(trustedHead === undefined ? {} : { trusted_head: trustedHead }) }, options); }
export function fetchUsageReport(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'usage_report', teamId === undefined || teamId === '' ? {} : { team_id: teamId }, options); }
export function fetchUsageForecast(sessionId, teamId, options = {}) { return runIntegrationAction(sessionId, 'usage_forecast', teamId === undefined || teamId === '' ? {} : { team_id: teamId }, options); }
export function runUsagePreflight(sessionId, teamId, input, options = {}) { return runIntegrationAction(sessionId, 'usage_preflight', { team_id: teamId, ...input }, options); }
export function recordUsageEstimate(sessionId, teamId, input, options = {}) { return runIntegrationAction(sessionId, 'usage_record_estimate', { team_id: teamId, ...input }, options); }
export function usageCurrency(cost) { return cost?.currency === undefined || cost.currency === null || cost.currency === '' ? 'USD' : cost.currency; }
export function costUsdText(cost, locale) { if (cost === undefined || cost === null || cost.valueUsd === null || cost.valueUsd === undefined || !Number.isFinite(cost.valueUsd))
    return '—'; try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(cost.valueUsd);
}
catch {
    return '$' + String(cost.valueUsd);
} }
