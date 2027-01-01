/** Typed client for the owner-scoped v0.5 integration facade (security, budgets, preflight). No host-internal imports. */
import { type DashboardRequestOptions } from './dashboard-api.ts';
export declare const INTEGRATION_ACTION_PATH = "/integration/actions";
export type IntegrationActionName = 'security_snapshot' | 'network_set' | 'network_clear' | 'secret_register' | 'secret_issue_lease' | 'secret_revoke_lease' | 'secret_list_leases' | 'emergency_stop' | 'emergency_clear' | 'audit_export' | 'audit_verify' | 'usage_report' | 'usage_forecast' | 'usage_preflight' | 'usage_record_estimate';
export interface IntegrationRequestOptions extends DashboardRequestOptions {
    readonly fetchImpl?: typeof fetch;
}
export type RoleKey = 'lead' | 'implementer' | 'reviewer' | 'observer' | 'member';
export type SecurityRiskClass = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown';
export interface RoleGrant {
    readonly tools: 'all' | readonly SecurityRiskClass[];
    readonly filesystem: 'read' | 'write';
    readonly network: 'none' | 'allowlist' | 'any';
    readonly process: 'none' | 'confined' | 'any';
    readonly secrets: 'none' | 'lease' | 'issue';
}
export interface AuditHead {
    readonly seq?: number;
    readonly hash?: string;
    readonly [key: string]: unknown;
}
export interface AuditIssue {
    readonly code?: string;
    readonly message?: string;
    readonly severity?: string;
    readonly [key: string]: unknown;
}
export interface AuditVerificationResult {
    readonly ok: boolean;
    readonly status: string;
    readonly algorithm?: string;
    readonly segments?: number;
    readonly records: number;
    readonly chained?: number;
    readonly unchained: number;
    readonly head?: AuditHead;
    readonly issues?: readonly AuditIssue[];
    readonly note?: string;
    readonly trustedHeadChecked?: boolean;
    readonly [key: string]: unknown;
}
export interface SecurityAuditEvent {
    readonly id: string;
    readonly ts: string;
    readonly type: string;
    readonly mode?: string;
    readonly memberName?: string;
    readonly tool?: string;
    readonly risk?: string;
    readonly approvalRequired?: boolean;
    readonly code?: string;
    readonly reason?: string;
    readonly seq?: number;
    readonly hash?: string;
    readonly [key: string]: unknown;
}
export interface ExportedSecurityAudit {
    readonly schema: string;
    readonly version: number;
    readonly exportedAt: string;
    readonly algorithm: string;
    readonly redaction?: string;
    readonly scope?: {
        readonly teamId?: string | null;
        readonly limit?: number;
    };
    readonly events: readonly SecurityAuditEvent[];
    readonly stored?: number;
    readonly truncated?: boolean;
    readonly localVerification?: {
        readonly ok?: boolean;
        readonly status?: string;
    };
    readonly note?: string;
    readonly [key: string]: unknown;
}
export interface NetworkPolicyView {
    readonly version?: number;
    readonly defaultAction?: string;
    readonly allowedHosts?: readonly string[];
    readonly allowedSchemes?: readonly string[];
    readonly allowOpaqueTools?: readonly string[];
    readonly allowPrivateAddresses?: boolean;
    readonly note?: string;
}
export interface VaultSecretMetadata {
    readonly name: string;
    readonly version: number;
    readonly keyId?: string;
    readonly algorithm?: string;
    readonly bytes?: number;
    readonly createdAt?: string;
    readonly updatedAt?: string;
}
export interface SecuritySnapshot {
    readonly ok?: boolean;
    readonly mode?: string;
    readonly hardened?: boolean;
    readonly sandbox?: {
        readonly status?: string;
        readonly runner?: string;
        readonly enforcement?: string;
        readonly configuredMemberMode?: string;
        readonly filesystemConfinementAvailable?: boolean;
        readonly shellConfinementAvailable?: boolean;
        readonly sandboxServiceMounted?: boolean;
        readonly note?: string;
        readonly guarantees?: string;
        readonly [key: string]: unknown;
    };
    readonly audit?: {
        readonly retention?: string;
        readonly events?: readonly SecurityAuditEvent[];
        readonly stored?: number;
        readonly truncated?: boolean;
        readonly teamOnly?: boolean;
    };
    readonly auditExport?: {
        readonly format?: string;
        readonly note?: string;
        readonly [key: string]: unknown;
    };
    readonly hardening?: {
        readonly version?: number;
        readonly previews?: {
            readonly fileChanges?: string;
            readonly shell?: string;
            readonly autoApproval?: boolean;
            readonly note?: string;
        };
        readonly auditIntegrity?: AuditVerificationResult;
        readonly auditIntegrityNote?: string;
        readonly hostSandbox?: {
            readonly requirement?: unknown;
            readonly satisfied?: boolean;
            readonly code?: string;
            readonly reason?: string;
            readonly platform?: string;
            readonly runner?: string;
            readonly enforcement?: string;
            readonly windowsLimitations?: readonly string[];
        };
        readonly rolePolicy?: {
            readonly version?: number;
            readonly enforced?: boolean;
            readonly defaultRole?: RoleKey;
            readonly unknownRole?: RoleKey;
            readonly matrix?: Partial<Record<RoleKey, RoleGrant>>;
            readonly limitations?: readonly string[];
        };
        readonly emergencyControl?: {
            readonly stopped?: boolean;
            readonly corrupt?: boolean;
            readonly reason?: string;
            readonly updatedAt?: string;
            readonly actor?: string;
            readonly generation?: number;
            readonly limitations?: readonly string[];
        };
    };
    readonly network?: {
        readonly configured?: boolean;
        readonly policy?: NetworkPolicyView | null;
        readonly enforcement?: string;
        readonly limitations?: readonly string[];
    };
    readonly secrets?: SecretsSnapshot;
    readonly limitations?: readonly string[];
}
export interface SecretsSnapshot {
    readonly references?: number;
    readonly leases?: number;
    readonly active?: number;
    readonly expired?: number;
    readonly revoked?: number;
    readonly exhausted?: number;
    readonly plaintextValuesStored?: boolean;
    readonly scope?: string;
    readonly status?: string;
    readonly store?: string;
    readonly note?: string;
    readonly vault?: {
        readonly keyConfigured?: boolean;
        readonly keyId?: string | null;
        readonly status?: string;
        readonly store?: string;
        readonly secrets?: readonly VaultSecretMetadata[];
        readonly limitations?: readonly string[];
    };
}
export interface SecretReferenceView {
    readonly id: string;
    readonly name: string;
    readonly provider?: string;
    readonly reference?: string;
    readonly createdAt?: string;
}
export interface SecretLeaseView {
    readonly leaseId: string;
    readonly secretId?: string;
    readonly secretName?: string;
    readonly agentId?: string;
    readonly taskId?: string;
    readonly issuedAt?: string;
    readonly expiresAt?: string;
    readonly uses?: number;
    readonly maxUses?: number;
    readonly revokedAt?: string;
    readonly status?: string;
}
export interface SecretListResponse {
    readonly ok: boolean;
    readonly teamId?: string;
    readonly references: readonly SecretReferenceView[];
    readonly leases: readonly SecretLeaseView[];
}
export interface EmergencyControlView {
    readonly stopped?: boolean;
    readonly corrupt?: boolean;
    readonly reason?: string;
    readonly updatedAt?: string;
    readonly actor?: string;
    readonly generation?: number;
}
export interface EmergencyStopResponse extends EmergencyControlView {
    readonly ok?: boolean;
    readonly teamId?: string;
    readonly stoppedAt?: string;
    readonly revokedLeaseIds?: readonly string[];
    readonly abortedInFlight?: boolean;
    readonly auditRecorded?: boolean;
    readonly emergency?: EmergencyControlView;
}
export interface AuditVerifyResponse {
    readonly ok: boolean;
    readonly verification: AuditVerificationResult;
}
export interface NetworkSetResponse {
    readonly ok: boolean;
    readonly teamId?: string;
    readonly policy: NetworkPolicyView | null;
    readonly note?: string;
}
export interface TokenCounts {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
}
export interface UsageCostEstimate {
    readonly kind?: string;
    readonly isBilled?: false;
    readonly currency?: string;
    readonly valueUsd?: number | null;
    readonly exactUsd?: string | null;
    readonly ratesConfigured?: boolean;
    readonly complete?: boolean;
    readonly lowerBound?: boolean;
    readonly incompleteReasons?: readonly string[];
    readonly unpricedTokens?: number;
    readonly pricedTokens?: number;
    readonly estimatedRequestCount?: number;
    readonly actualRequestCount?: number;
}
export interface UsageAggregateView {
    readonly requestCount?: number;
    readonly actualRequestCount?: number;
    readonly estimatedRequestCount?: number;
    readonly totalTokens?: number;
    readonly tokensByCategory?: Partial<TokenCounts>;
    readonly tokensFromActual?: number;
    readonly tokensFromEstimate?: number;
    readonly unpricedTokens?: number;
    readonly pricedTokens?: number;
    readonly cost?: UsageCostEstimate;
}
export interface BudgetLimits {
    readonly maxTokens?: number | null;
    readonly maxCostUsd?: number | null;
    readonly maxCostUsdExact?: string | null;
    readonly warningRatio?: number;
}
export interface BudgetRuleReason {
    readonly code?: string;
    readonly [key: string]: unknown;
}
export interface UsageScopeBudgetView {
    readonly scope?: string;
    readonly scopeId?: string;
    readonly ruleId?: string;
    readonly active?: boolean;
    readonly budget?: BudgetLimits;
    readonly state?: string;
    readonly reasons?: readonly (string | BudgetRuleReason)[];
    readonly exhaustedReasons?: readonly (string | BudgetRuleReason)[];
    readonly warningReasons?: readonly (string | BudgetRuleReason)[];
    readonly usage?: UsageAggregateView;
}
export interface UsageDayReport {
    readonly day: string;
    readonly active?: boolean;
    readonly usage?: UsageAggregateView;
    readonly budget?: UsageScopeBudgetView | null;
}
export interface UsageModelReport {
    readonly model: string;
    readonly usage?: UsageAggregateView;
}
export interface UsageRequestRecordView {
    readonly teamId?: string;
    readonly projectId?: string | null;
    readonly requestId: string;
    readonly source: 'estimate' | 'actual' | string;
    readonly model: string;
    readonly atMs?: number;
    readonly updatedAtMs?: number;
    readonly day?: string;
    readonly tokens?: Partial<TokenCounts>;
    readonly totalTokens?: number;
    readonly memberId?: string;
    readonly provenance?: Readonly<Record<string, unknown>>;
}
export interface UsageBudgetActionView {
    readonly id?: string;
    readonly kind: string;
    readonly state?: string;
    readonly scope?: string;
    readonly scopeId?: string;
    readonly ruleId?: string;
    readonly suggestedModel?: string | null;
    readonly summary?: string;
}
export interface UsageReportView {
    readonly schema?: string;
    readonly version?: number;
    readonly generatedAtMs?: number;
    readonly requestedNowMs?: number;
    readonly clockAdjusted?: boolean;
    readonly activeDay?: string;
    readonly state?: string;
    readonly summary?: {
        readonly ok?: number;
        readonly warning?: number;
        readonly exhausted?: number;
    };
    readonly costNotice?: string;
    readonly totals?: UsageAggregateView;
    readonly activeScopes?: readonly UsageScopeBudgetView[];
    readonly days?: readonly UsageDayReport[];
    readonly models?: readonly UsageModelReport[];
    readonly requests?: readonly UsageRequestRecordView[];
    readonly actions?: readonly UsageBudgetActionView[];
}
export interface UsageReportResponse {
    readonly ok: boolean;
    readonly available: boolean;
    readonly code?: string;
    readonly configured?: boolean;
    readonly message?: string;
    readonly report?: UsageReportView;
}
export interface ForecastBucketView {
    readonly dimension?: string;
    readonly key?: string | null;
    readonly observed?: UsageAggregateView;
    readonly tokensPerHour?: string;
    readonly costUsdPerHour?: string | null;
    readonly projectedTokens?: string;
    readonly projectedTokensValue?: number | null;
    readonly projectedCost?: UsageCostEstimate;
}
export interface ForecastHeadroomView {
    readonly scope?: string;
    readonly scopeId?: string;
    readonly ruleId?: string;
    readonly active?: boolean;
    readonly horizonMs?: number;
    readonly budget?: BudgetLimits;
    readonly maxTokens?: number | null;
    readonly maxCostUsd?: number | null;
    readonly maxCostUsdExact?: string | null;
    readonly warningRatio?: number;
    readonly current?: {
        readonly tokens?: number;
        readonly costUsdExact?: string | null;
        readonly unpricedTokens?: number;
        readonly estimatedRequestCount?: number;
        readonly lowerBound?: boolean;
    };
    readonly projectedAdditional?: {
        readonly tokens?: string;
        readonly costUsdExact?: string | null;
        readonly unpricedTokens?: string;
        readonly lowerBound?: boolean;
    };
    readonly projected?: {
        readonly tokens?: string;
        readonly costUsdExact?: string | null;
        readonly unpricedTokens?: string;
        readonly lowerBound?: boolean;
    };
    readonly currentState?: string;
    readonly projectedState?: string;
    readonly currentExhaustedReasons?: readonly unknown[];
    readonly currentWarningReasons?: readonly unknown[];
    readonly projectedExhaustedReasons?: readonly unknown[];
    readonly projectedWarningReasons?: readonly unknown[];
    readonly remainingBudget?: {
        readonly tokens?: string | null;
        readonly costUsdExact?: string | null;
    };
    readonly projectedRemainingBudget?: {
        readonly tokens?: string | null;
        readonly costUsdExact?: string | null;
    };
    readonly costLowerBound?: boolean;
}
export interface UsageForecastView {
    readonly schema?: string;
    readonly version?: number;
    readonly generatedAtMs?: number;
    readonly activeDay?: string;
    readonly windowMs?: number;
    readonly horizonMs?: number;
    readonly basis?: string;
    readonly costNotice?: string;
    readonly currency?: string;
    readonly groups?: {
        readonly member?: readonly ForecastBucketView[];
        readonly team?: readonly ForecastBucketView[];
        readonly project?: readonly ForecastBucketView[];
        readonly day?: readonly ForecastBucketView[];
    };
    readonly totals?: ForecastBucketView;
    readonly scopes?: readonly ForecastHeadroomView[];
}
export interface UsageForecastResponse {
    readonly ok: boolean;
    readonly available: boolean;
    readonly code?: string;
    readonly configured?: boolean;
    readonly message?: string;
    readonly forecast?: UsageForecastView;
}
export interface PreflightReasonView {
    readonly code?: string;
    readonly scope?: string | null;
    readonly scopeId?: string | null;
    readonly ruleId?: string | null;
    readonly message?: string;
}
export interface PreflightScopeView {
    readonly scope?: string;
    readonly scopeId?: string;
    readonly ruleId?: string;
    readonly state?: string;
    readonly remainingBudget?: {
        readonly tokens?: string | null;
        readonly costUsdExact?: string | null;
    };
    readonly forecast?: {
        readonly projectedTokens?: string;
        readonly projectedCostUsdExact?: string | null;
        readonly projectedUnpricedTokens?: string;
        readonly costLowerBound?: boolean;
        readonly projectedState?: string;
    };
    readonly requested?: {
        readonly tokens?: number;
        readonly pricedTokens?: number;
        readonly unpricedTokens?: number;
        readonly costUsdExact?: string | null;
        readonly tokenCapExceeded?: boolean | null;
        readonly costCapExceeded?: boolean | null;
    };
}
export interface PreflightDecisionView {
    readonly verdict: 'allow' | 'warn' | 'block' | string;
    readonly allowed?: boolean;
    readonly code?: string;
    readonly reasons?: readonly PreflightReasonView[];
    readonly evaluatedAtMs?: number;
    readonly activeDay?: string;
    readonly teamId?: string;
    readonly projectId?: string | null;
    readonly memberId?: string | null;
    readonly model?: string;
    readonly windowMs?: number;
    readonly horizonMs?: number;
    readonly basis?: string;
    readonly costNotice?: string;
    readonly remainingBudget?: {
        readonly tokens?: string | null;
        readonly costUsdExact?: string | null;
    };
    readonly scopes?: readonly PreflightScopeView[];
}
export interface UsagePreflightResponse {
    readonly ok: boolean;
    readonly available: boolean;
    readonly advisory?: boolean;
    readonly hardGate?: boolean;
    readonly code?: string;
    readonly verdict?: string;
    readonly reason?: string;
    readonly decision?: PreflightDecisionView;
}
export interface UsageRecordResultView {
    readonly accepted?: boolean;
    readonly duplicate?: boolean;
    readonly code?: string;
    readonly message?: string;
    readonly request?: UsageRequestRecordView;
}
export interface UsageRecordResponse {
    readonly ok: boolean;
    readonly result?: UsageRecordResultView;
}
export interface RegisterSecretRequest {
    readonly name: string;
    readonly provider: 'env' | 'host' | 'vault' | 'opaque';
    readonly reference: string;
}
export interface IssueLeaseRequest {
    readonly secretId: string;
    readonly agentId: string;
    readonly taskId?: string;
    readonly ttlMs?: number;
    readonly maxUses?: number;
}
export interface NetworkPolicyInput {
    readonly allowedHosts?: readonly string[];
    readonly allowedSchemes?: readonly string[];
    readonly allowOpaqueTools?: readonly string[];
}
export interface EstimateRecordInput {
    readonly request_id: string;
    readonly model: string;
    readonly tokens: TokenCounts;
    readonly project_id?: string;
    readonly member_id?: string;
    readonly at_ms?: number;
}
/** POST one canonical action. The facade accepts canonical snake_case fields; sessionId/action are added here and never trusted from fields. */
export declare function runIntegrationAction<T>(sessionId: string, action: IntegrationActionName, fields?: Readonly<Record<string, unknown>>, options?: IntegrationRequestOptions): Promise<T>;
export declare function fetchSecuritySnapshot(sessionId: string, teamId: string, options?: IntegrationRequestOptions & {
    readonly limit?: number;
}): Promise<SecuritySnapshot>;
export declare function setNetworkPolicy(sessionId: string, teamId: string, policy: NetworkPolicyInput, options?: IntegrationRequestOptions): Promise<NetworkSetResponse>;
export declare function clearNetworkPolicy(sessionId: string, teamId: string, options?: IntegrationRequestOptions): Promise<NetworkSetResponse>;
export declare function registerSecretReference(sessionId: string, teamId: string, request: RegisterSecretRequest, options?: IntegrationRequestOptions): Promise<{
    readonly ok: boolean;
    readonly reference: SecretReferenceView;
}>;
export declare function issueSecretLease(sessionId: string, teamId: string, request: IssueLeaseRequest, options?: IntegrationRequestOptions): Promise<{
    readonly ok: boolean;
    readonly lease: SecretLeaseView;
}>;
export declare function revokeSecretLease(sessionId: string, teamId: string, leaseId: string, agentId?: string, options?: IntegrationRequestOptions): Promise<{
    readonly ok: boolean;
    readonly lease: SecretLeaseView;
}>;
export declare function listSecretLeases(sessionId: string, teamId: string, options?: IntegrationRequestOptions): Promise<SecretListResponse>;
export declare function activateEmergencyStop(sessionId: string, teamId: string, reason: string, options?: IntegrationRequestOptions): Promise<EmergencyStopResponse>;
export declare function clearEmergencyStop(sessionId: string, teamId: string, reason?: string, options?: IntegrationRequestOptions): Promise<{
    readonly ok: boolean;
    readonly emergency?: EmergencyControlView;
} & EmergencyControlView>;
export declare function exportSecurityAudit(sessionId: string, teamId: string, options?: IntegrationRequestOptions & {
    readonly limit?: number;
}): Promise<ExportedSecurityAudit>;
export declare function verifyExportedSecurityAudit(sessionId: string, audit: unknown, trustedHead?: AuditHead, options?: IntegrationRequestOptions): Promise<AuditVerifyResponse>;
export declare function fetchUsageReport(sessionId: string, teamId?: string, options?: IntegrationRequestOptions): Promise<UsageReportResponse>;
export declare function fetchUsageForecast(sessionId: string, teamId?: string, options?: IntegrationRequestOptions): Promise<UsageForecastResponse>;
export declare function runUsagePreflight(sessionId: string, teamId: string, input: {
    readonly model: string;
    readonly project_id?: string;
    readonly member_id?: string;
    readonly request_tokens?: Partial<TokenCounts>;
}, options?: IntegrationRequestOptions): Promise<UsagePreflightResponse>;
export declare function recordUsageEstimate(sessionId: string, teamId: string, input: EstimateRecordInput, options?: IntegrationRequestOptions): Promise<UsageRecordResponse>;
export declare function usageCurrency(cost: UsageCostEstimate | undefined | null): string;
export declare function costUsdText(cost: Pick<UsageCostEstimate, 'valueUsd' | 'exactUsd'> | undefined | null, locale: string): string;
