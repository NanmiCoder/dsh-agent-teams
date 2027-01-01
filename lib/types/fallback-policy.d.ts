import type { Context } from '@deepseek-ai/cordis';
import { type MemberSelectionRuntime } from './members.ts';
import type { TeamMember, TeamModelFallback } from './types.ts';
export interface FallbackRouteView {
    readonly provider: string;
    readonly model: string;
}
export type EffectiveFallbackRouteSource = 'primary' | 'fallback' | 'manual';
export interface MemberFallbackPolicyView {
    readonly memberId: string;
    readonly name: string;
    readonly status: TeamMember['status'];
    readonly primary: FallbackRouteView;
    readonly effective: {
        readonly provider: string;
        readonly model: string;
        readonly routeSource: EffectiveFallbackRouteSource;
        readonly fallbackActive: boolean;
    };
    readonly fallbackChain: FallbackRouteView[];
    readonly editable: boolean;
    readonly reason?: string;
    readonly revision: string;
}
export interface FallbackPolicySnapshot {
    readonly teamId: string;
    readonly members: MemberFallbackPolicyView[];
}
export interface MemberFallbackPolicyAvailability {
    readonly editable: boolean;
    readonly reason?: string;
}
export interface UpdateMemberFallbackPolicyInput {
    readonly teamId: string;
    readonly memberId: string;
    readonly revision: string;
    /** Normalized as an array of at most eight {provider, model} routes; [] clears. */
    readonly fallbackChain: readonly unknown[];
}
export interface MemberFallbackPolicyAuditEvent {
    readonly teamId: string;
    readonly memberId: string;
    readonly memberName: string;
    readonly outcome: 'updated';
    readonly previousRevision: string;
    readonly newRevision: string;
    readonly routeCount: number;
    readonly liveUpdated: boolean;
}
export declare class FallbackPolicyError extends Error {
    readonly status: number;
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(status: number, code: string, message: string, details?: Record<string, unknown>);
}
/** Opaque compare-and-swap token. The counter makes no-op edits and clears distinct. */
export declare function memberFallbackPolicyRevision(teamId: string, member: Pick<TeamMember, 'id' | 'fallback' | 'fallbackChain' | 'fallbackPolicyRevision'>): string;
/** Present the persisted policy and the derived effective route; never reports active as primary. */
export declare function memberFallbackPolicyView(teamId: string, member: TeamMember, availability?: MemberFallbackPolicyAvailability): MemberFallbackPolicyView;
/** Mutate only policy fields. Primary, manual/active selection and fallback state are preserved. */
export declare function applyMemberFallbackPolicy(teamId: string, member: TeamMember, validated: readonly TeamModelFallback[]): string;
export interface MemberFallbackPolicyServiceDeps {
    readonly ctx: Context;
    /** Filesystem state root for the resolved workspace, not the workspace itself. */
    readonly stateRoot: string;
    readonly selections: Pick<MemberSelectionRuntime, 'canUpdateFallbackPolicy' | 'applyLiveFallbackPolicy'>;
    readonly audit?: (event: MemberFallbackPolicyAuditEvent) => void;
    readonly validationTimeoutMs?: number;
}
export declare class MemberFallbackPolicyService {
    private readonly deps;
    constructor(deps: MemberFallbackPolicyServiceDeps);
    private rememberFailure;
    private availability;
    list(teamId: string): Promise<FallbackPolicySnapshot>;
    update(input: UpdateMemberFallbackPolicyInput): Promise<MemberFallbackPolicyView>;
}
