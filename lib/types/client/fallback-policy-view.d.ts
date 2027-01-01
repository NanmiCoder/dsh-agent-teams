export declare const FALLBACK_POLICY_PATH = "/plugins/dsh-agent-teams/control-center/fallback";
export declare const FALLBACK_POLICY_MAX_ROUTES = 8;
export type FallbackRouteSource = 'primary' | 'fallback' | 'manual';
export interface FallbackRoute {
    readonly provider: string;
    readonly model: string;
}
export interface FallbackEffectiveRoute extends FallbackRoute {
    readonly routeSource: FallbackRouteSource;
    readonly fallbackActive: boolean;
}
export interface MemberFallbackPolicyView {
    readonly memberId: string;
    readonly name: string;
    readonly status: string;
    readonly primary: FallbackRoute;
    readonly effective: FallbackEffectiveRoute;
    readonly fallbackChain: readonly FallbackRoute[];
    readonly editable: boolean;
    readonly reason?: string;
    readonly revision: string;
}
export interface FallbackPolicySnapshot {
    readonly teamId: string;
    readonly members: readonly MemberFallbackPolicyView[];
}
export interface FallbackScope {
    readonly sessionId: string;
    readonly teamId: string;
}
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
/** Validate one member policy view, including revision and effective-route truthfulness. */
export declare function parseMemberFallbackPolicy(value: unknown, label?: string): MemberFallbackPolicyView;
/** Validate GET /fallback for the requested team; never silently switch team scope. */
export declare function parseFallbackPolicySnapshot(value: unknown, expectedTeamId: string): FallbackPolicySnapshot;
/** GET the fresh owner-scoped policy list. No caching; abortable by the caller. */
export declare function fetchFallbackPolicy(scope: FallbackScope, fetchImpl?: FetchLike, signal?: AbortSignal): Promise<FallbackPolicySnapshot>;
/** POST one revision-bound replacement. The response is the updated view, unwrapped. */
export declare function updateFallbackPolicy(scope: FallbackScope, input: {
    memberId: string;
    revision: string;
    fallbackChain: readonly FallbackRoute[];
}, fetchImpl?: FetchLike): Promise<MemberFallbackPolicyView>;
/** UI-only row identity; never sent to the server. */
export interface FallbackDraftRow {
    readonly id: number;
    readonly provider: string;
    readonly model: string;
}
export type FallbackDraftIssue = {
    readonly kind: 'too_many';
    readonly row: null;
} | {
    readonly kind: 'incomplete';
    readonly row: number;
} | {
    readonly kind: 'duplicate';
    readonly row: number;
    readonly otherRow: number;
} | {
    readonly kind: 'duplicate_primary';
    readonly row: number;
};
/** Structural checks mirror the backend's obvious input rules; host validation remains authoritative. */
export declare function validateFallbackDraft(rows: readonly FallbackDraftRow[], primary?: FallbackRoute): FallbackDraftIssue | null;
/** Trimmed wire routes in priority order; an empty draft intentionally becomes []. */
export declare function fallbackChainFromDraft(rows: readonly FallbackDraftRow[]): FallbackRoute[];
/** Compare normalized route values, ignoring draft row ids and surrounding whitespace. */
export declare function isFallbackDraftDirty(rows: readonly FallbackDraftRow[], baseline: readonly FallbackRoute[]): boolean;
export type FallbackErrorKind = 'conflict' | 'not_editable' | 'removed' | 'invalid_chain' | 'invalid_route' | 'unavailable' | 'team_not_found' | 'unauthorized' | 'forbidden' | 'rate_limited' | 'network' | 'aborted' | 'invalid_response' | 'invalid_request' | 'server_error' | 'failed';
/** Collapse transport and API failures to a finite localized message key suffix. */
export declare function fallbackErrorKind(error: unknown): FallbackErrorKind;
/** The backend returns a string CAS token here (unlike runtime revision envelopes). */
export declare function fallbackConflictRevision(error: unknown): string | null;
/** Server-supplied non-editable reason, bounded before localized redaction in the UI. */
export declare function fallbackReason(error: unknown): string | null;
/** Raw wire code for diagnostic display; never derived from free-form error prose. */
export declare function fallbackErrorCode(error: unknown): string;
