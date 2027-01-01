import type { AuditHead, AuditVerificationResult, ExportedSecurityAudit, ForecastBucketView, NetworkPolicyInput, NetworkPolicyView, RoleGrant, RoleKey, SecuritySnapshot, UsageAggregateView, UsageCostEstimate, UsageForecastView, UsagePreflightResponse, UsageReportView } from './integration-api.ts';
import { type SafetyTranslate } from './safety-locales.ts';
export interface SafetyErrorInfo {
    readonly code: string;
    readonly status: number;
    readonly text: string;
    readonly isRevision: boolean;
}
export declare function normalizeSafetyCode(code: string | undefined | null): string;
export declare function safetyErrorInfo(error: unknown, locale: string | undefined | null): SafetyErrorInfo;
export declare function safetyErrorDetail(info: SafetyErrorInfo, tr: SafetyTranslate): string;
export declare function safetyInt(value: unknown, locale: string | undefined | null): string;
export declare function safetyRaw(value: unknown, fallback?: string): string;
export declare function safetyList(values: readonly unknown[] | undefined | null): string;
export declare function safetyDateTime(value: unknown, locale: string | undefined | null): string;
export declare function safetyDuration(value: unknown): string;
export declare function safetyCost(value: Pick<UsageCostEstimate, 'valueUsd' | 'exactUsd'> | undefined | null, locale: string | undefined | null): string;
export declare function safetyCostText(value: unknown, locale: string | undefined | null): string;
export declare function safetyCostNote(cost: UsageCostEstimate | undefined | null, tr: SafetyTranslate): string;
export declare function aggregateTokens(usage: UsageAggregateView | undefined | null): number;
export declare function budgetStateKey(state: string | undefined | null): 'ok' | 'warning' | 'exhausted' | 'unknown';
export declare function budgetStateText(state: string | undefined | null, tr: SafetyTranslate): string;
export declare function enumText(prefix: string, value: unknown, tr: SafetyTranslate): string;
export declare function riskText(value: unknown, tr: SafetyTranslate): string;
export declare function auditStatusText(status: unknown, tr: SafetyTranslate): string;
export declare function auditEventLabel(type: unknown, tr: SafetyTranslate): string;
export declare function gateText(value: unknown, tr: SafetyTranslate): string;
export interface ApprovalAuditRow {
    readonly id: string;
    readonly ts: string;
    readonly type: string;
    readonly memberName?: string;
    readonly tool?: string;
    readonly risk?: string;
    readonly code?: string;
    readonly reason?: string;
}
export declare function approvalAuditRows(snapshot: SecuritySnapshot | undefined): ApprovalAuditRow[];
export declare const SAFETY_ROLE_KEYS: readonly RoleKey[];
/** Mirrors the host's trusted-prose role mapping. This is a policy projection, never an OS identity. */
export declare function resolvePolicyRole(role: string | undefined, defaultRole?: RoleKey, unknownRole?: RoleKey): {
    readonly roleKey: RoleKey;
    readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown';
};
export interface SafetyMemberLike {
    readonly id: string;
    readonly name: string;
    readonly role?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly initialProvider?: string;
    readonly initialModel?: string;
    readonly fallbackActive?: boolean;
    readonly routeSource?: string;
}
export interface MemberPolicyProjection {
    readonly id: string;
    readonly name: string;
    readonly declaredRole?: string;
    readonly roleKey: RoleKey;
    readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown';
    readonly grant?: RoleGrant;
    readonly provider?: string;
    readonly model?: string;
    readonly initialProvider?: string;
    readonly initialModel?: string;
    readonly fallbackActive: boolean;
    readonly routeSource?: string;
}
export declare function projectMembers(snapshot: SecuritySnapshot | undefined, members: readonly SafetyMemberLike[]): MemberPolicyProjection[];
export declare function roleMatrixRows(snapshot: SecuritySnapshot | undefined): Array<{
    role: RoleKey;
    grant?: RoleGrant;
}>;
export declare function toolsGrantText(grant: RoleGrant | undefined, tr: SafetyTranslate): string;
export declare function roleEnforced(snapshot: SecuritySnapshot | undefined): boolean;
export type SafetyGrantKind = 'filesystem' | 'network' | 'process' | 'secrets';
export declare function grantLevelText(kind: SafetyGrantKind, value: unknown, tr: SafetyTranslate): string;
export declare function routeSourceText(value: unknown, tr: SafetyTranslate): string;
export interface NetworkDraft {
    readonly hosts: string;
    readonly schemes: string;
    readonly opaque: string;
}
export declare const DEFAULT_NETWORK_DRAFT: NetworkDraft;
export declare function networkDraftFromPolicy(policy: NetworkPolicyView | null | undefined): NetworkDraft;
export declare function splitList(value: string): string[];
export interface NetworkValidation {
    readonly errors: Partial<Record<keyof NetworkDraft, string>>;
    readonly policy?: NetworkPolicyInput;
}
export declare function validateNetworkDraft(draft: NetworkDraft, tr: SafetyTranslate): NetworkValidation;
export declare const SECRET_PROVIDERS: readonly ["env", "host", "vault", "opaque"];
export type SecretProvider = typeof SECRET_PROVIDERS[number];
/** Host locator shapes; the host additionally rejects anything that looks like plaintext credential material. */
export declare function secretLocatorProblem(provider: SecretProvider, reference: string): 'name' | 'reference' | 'format' | 'plaintext' | undefined;
export interface RegisterReferenceDraft {
    readonly name: string;
    readonly provider: string;
    readonly reference: string;
}
export declare function validateRegisterDraft(draft: RegisterReferenceDraft, tr: SafetyTranslate): {
    readonly errors: Partial<Record<keyof RegisterReferenceDraft, string>>;
    readonly request?: {
        readonly name: string;
        readonly provider: SecretProvider;
        readonly reference: string;
    };
};
export interface IssueLeaseDraft {
    readonly secretId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly ttlSeconds: string;
    readonly maxUses: string;
}
export declare const DEFAULT_LEASE_DRAFT: IssueLeaseDraft;
export declare function validateLeaseDraft(draft: IssueLeaseDraft, tr: SafetyTranslate): {
    readonly errors: Partial<Record<keyof IssueLeaseDraft, string>>;
    readonly request?: {
        readonly secretId: string;
        readonly agentId: string;
        readonly taskId?: string;
        readonly ttlMs: number;
        readonly maxUses: number;
    };
};
export declare const MAX_AUDIT_EXPORT_LIMIT = 500;
export declare function parseAuditLimit(value: string): number | undefined | null;
export declare function parseAuditBundle(text: string): {
    readonly audit?: ExportedSecurityAudit;
    readonly error?: 'invalidJson' | 'notExport';
};
export declare function parseTrustedHead(seqText: string, hashText: string): {
    readonly head?: AuditHead;
    readonly error?: boolean;
};
export declare function verificationSummary(result: AuditVerificationResult | undefined): {
    readonly ok: boolean;
    readonly records: number;
    readonly headSeq?: number;
    readonly headHash?: string;
};
export declare function auditComparisonKey(audit: ExportedSecurityAudit | undefined): string;
export declare function parseIntegerField(value: string, opts?: {
    readonly min?: number;
    readonly max?: number;
    readonly allowZero?: boolean;
}): number | undefined;
export interface EstimateDraft {
    readonly requestId: string;
    readonly model: string;
    readonly projectId: string;
    readonly memberId: string;
    readonly input: string;
    readonly output: string;
    readonly cacheRead: string;
    readonly cacheWrite: string;
}
export declare const DEFAULT_ESTIMATE_DRAFT: EstimateDraft;
export declare function validateEstimateDraft(draft: EstimateDraft, tr: SafetyTranslate): {
    readonly errors: Partial<Record<keyof EstimateDraft, string>>;
    readonly input?: {
        readonly request_id: string;
        readonly model: string;
        readonly tokens: {
            readonly input: number;
            readonly output: number;
            readonly cacheRead?: number;
            readonly cacheWrite?: number;
        };
        readonly project_id?: string;
        readonly member_id?: string;
    };
};
export interface PreflightDraft {
    readonly teamId: string;
    readonly model: string;
    readonly projectId: string;
    readonly memberId: string;
    readonly input: string;
    readonly output: string;
    readonly cacheRead: string;
    readonly cacheWrite: string;
}
export declare function validatePreflightDraft(draft: PreflightDraft, tr: SafetyTranslate): {
    readonly errors: Partial<Record<keyof PreflightDraft, string>>;
    readonly input?: {
        readonly teamId: string;
        readonly model: string;
        readonly project_id?: string;
        readonly member_id?: string;
        readonly request_tokens?: {
            readonly input: number;
            readonly output: number;
            readonly cacheRead?: number;
            readonly cacheWrite?: number;
        };
    };
};
export declare function preflightView(response: UsagePreflightResponse | undefined): {
    readonly available: boolean;
    readonly advisory: boolean;
    readonly hardGate: boolean;
    readonly verdict: string;
    readonly reasons: readonly {
        readonly code?: string;
        readonly scope?: string | null;
        readonly scopeId?: string | null;
        readonly ruleId?: string | null;
        readonly message?: string;
    }[];
    readonly decision?: NonNullable<UsagePreflightResponse['decision']>;
    readonly code?: string;
    readonly reason?: string;
};
export declare function preflightVerdictText(verdict: string | undefined, tr: SafetyTranslate): string;
export declare function reasonLabel(code: unknown, tr: SafetyTranslate, fallback?: unknown): string;
export declare function scopeHeadroomText(maxTokens: unknown, maxCost: unknown, locale: string | undefined | null): {
    readonly tokens: string;
    readonly cost: string;
};
export declare function usageStateText(state: unknown): 'ok' | 'warning' | 'exhausted' | 'unknown';
export declare function forecastGroups(forecast: UsageForecastView | undefined): Array<{
    dimension: 'member' | 'team' | 'project' | 'day';
    buckets: readonly ForecastBucketView[];
}>;
export declare function reportCostCaption(report: UsageReportView | undefined, tr: SafetyTranslate): string;
