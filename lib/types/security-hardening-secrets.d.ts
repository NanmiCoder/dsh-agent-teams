export declare const SECRET_STORE_VERSION = 1;
export declare const SECRET_STORE_FILE = "security-secrets.json";
export declare const MAX_SECRET_REFERENCES = 200;
export declare const MAX_SECRET_LEASES = 1000;
export declare const DEFAULT_SECRET_LEASE_TTL_MS: number;
export declare const MAX_SECRET_LEASE_TTL_MS: number;
export declare const DEFAULT_SECRET_LEASE_MAX_USES = 1;
export declare const MAX_SECRET_LEASE_USES = 1000;
export type SecretReferenceProvider = 'env' | 'host' | 'vault' | 'opaque';
export interface SecretReference {
    readonly id: string;
    readonly name: string;
    readonly provider: SecretReferenceProvider;
    readonly reference: string;
    readonly createdAt: string;
}
export interface SecretLease {
    readonly leaseId: string;
    readonly secretId: string;
    readonly agentId: string;
    readonly taskId?: string;
    readonly issuedAt: string;
    readonly expiresAt: string;
    readonly uses: number;
    readonly maxUses: number;
    readonly revokedAt?: string;
}
export type SecretLeaseStatus = 'active' | 'expired' | 'revoked' | 'exhausted';
export interface SecretStore {
    readonly version: 1;
    readonly references: readonly SecretReference[];
    readonly leases: readonly SecretLease[];
}
export type SecretBrokerFailureCode = 'INVALID_REQUEST' | 'SECRET_NOT_FOUND' | 'SECRET_REFERENCE_EXISTS' | 'SECRET_REFERENCE_LIMIT' | 'LEASE_NOT_FOUND' | 'LEASE_LIMIT_REACHED' | 'LEASE_AGENT_MISMATCH' | 'LEASE_TASK_MISMATCH' | 'LEASE_EXPIRED' | 'LEASE_REVOKED' | 'LEASE_EXHAUSTED' | 'ROLE_DENIED' | 'VAULT_UNAVAILABLE';
export declare class SecretBrokerError extends Error {
    readonly code: SecretBrokerFailureCode;
    constructor(code: SecretBrokerFailureCode, message: string);
}
export declare function secretStorePath(teamStateRoot: string): string;
/** Read references and leases (metadata only; this store never contains secret values). */
export declare function readSecretStore(teamStateRoot: string): SecretStore;
export interface RegisterSecretReferenceRequest {
    readonly name: string;
    readonly provider: SecretReferenceProvider;
    readonly reference: string;
    readonly now?: number;
}
export declare function registerSecretReference(teamStateRoot: string, request: RegisterSecretReferenceRequest): SecretReference;
export interface IssueSecretLeaseRequest {
    readonly secretId: string;
    readonly agentId: string;
    readonly taskId?: string;
    readonly ttlMs?: number;
    readonly maxUses?: number;
    readonly now?: number;
}
export declare function issueSecretLease(teamStateRoot: string, request: IssueSecretLeaseRequest): SecretLease;
export declare function secretLeaseStatus(lease: SecretLease, now?: number): SecretLeaseStatus;
export interface UseSecretLeaseRequest {
    readonly agentId: string;
    readonly taskId?: string;
    readonly now?: number;
}
export type UseSecretLeaseResult = {
    readonly ok: true;
    readonly leaseId: string;
    readonly secretId: string;
    readonly name: string;
    readonly provider: SecretReferenceProvider;
    readonly reference: string;
    readonly expiresAt: string;
    readonly remainingUses: number;
} | {
    readonly ok: false;
    readonly code: SecretBrokerFailureCode;
    readonly reason: string;
};
/** Enforcement point: redeem one use of a lease for the bound agent/task. Returns only the locator reference, never a secret value. */
export declare function useSecretLease(teamStateRoot: string, leaseId: string, request: UseSecretLeaseRequest): UseSecretLeaseResult;
export interface RevokeSecretLeaseOptions {
    readonly agentId?: string;
    readonly now?: number;
}
export declare function revokeSecretLease(teamStateRoot: string, leaseId: string, options?: RevokeSecretLeaseOptions): SecretLease;
export interface SecretLeaseSummary {
    readonly references: number;
    readonly leases: number;
    readonly active: number;
    readonly expired: number;
    readonly revoked: number;
    readonly exhausted: number;
    readonly plaintextValuesStored: false;
}
export declare function summarizeSecretStore(teamStateRoot: string, now?: number): SecretLeaseSummary;
export interface SecretLeasePublicView extends Omit<SecretLease, 'secretId'> {
    readonly secretId: string;
    readonly status: SecretLeaseStatus;
}
/** List lease metadata and computed status. Reference locators are not included in listings. */
export declare function listSecretLeases(teamStateRoot: string, options?: {
    now?: number;
}): {
    readonly references: readonly {
        id: string;
        name: string;
        provider: SecretReferenceProvider;
        createdAt: string;
    }[];
    readonly leases: readonly SecretLeasePublicView[];
};
