/**
 * Captain-only tools for v0.5 backend surfaces: lifecycle/retention/storage,
 * shared workspace notes/decisions/artifacts/handoff/replay, templates v2
 * preview/dry-run/revisions/packages, recorded reports and global search.
 * All workspace access is derived from the calling captain's recorded session;
 * nothing in this module trusts a workspace path or actor string from model input.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { RuntimeObservability } from './runtime-observability.ts';
import type { TeamSecurityRuntime } from './team-security.ts';
import type { AgentTeamsRuntime } from './tools.ts';
export interface SurfaceRuntimePort {
    readonly supervisionState: AgentTeamsRuntime['supervisionState'];
    readonly supervision: AgentTeamsRuntime['supervision'];
    readonly observability: RuntimeObservability;
    readonly security: TeamSecurityRuntime;
}
export interface SurfaceToolsConfig {
    readonly stateDir: string;
    readonly maxMembers: number;
    readonly templateStorePath?: string;
}
export interface SurfaceToolsOptions {
    readonly ctx: Context;
    readonly config: SurfaceToolsConfig;
    readonly runtime: SurfaceRuntimePort;
}
export declare function registerSurfaceTools(options: SurfaceToolsOptions): void;
