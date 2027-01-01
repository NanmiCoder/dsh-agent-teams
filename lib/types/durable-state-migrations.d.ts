import { type DurableStateStore } from './durable-state.ts';
export declare const LEGACY_V042_SOURCE_VERSION = "v0.4.2";
export declare const LEGACY_V042_MIGRATION_KIND = "v0.4.2-json-state";
export declare const LEGACY_MIGRATION_SCHEMA = "agent-teams-legacy-migration";
export declare const LEGACY_TEAM_STATE_SCHEMA = "agent-teams-legacy-team-state";
export declare const LEGACY_RECOVERY_CHECKPOINT_SCHEMA = "agent-teams-legacy-recovery-checkpoint";
export declare const LEGACY_TEAM_STATE_NAMESPACE = "agent-teams.legacy.v042.team-state";
export declare const LEGACY_RECOVERY_CHECKPOINT_NAMESPACE = "agent-teams.legacy.v042.recovery-checkpoint";
export declare const LEGACY_MIGRATIONS_NAMESPACE = "agent-teams.migrations";
export interface LegacyV042CheckpointDisposition {
    readonly status: 'migrated' | 'absent' | 'skipped_invalid';
    readonly sourceSha256?: string;
    readonly generation?: number;
    readonly reason?: string;
}
export interface LegacyV042TeamStateRecord {
    readonly schema: typeof LEGACY_TEAM_STATE_SCHEMA;
    readonly version: 1;
    readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION;
    readonly teamId: string;
    readonly sourceFile: 'team.json';
    readonly sourceSha256: string;
    readonly importedAt: number;
    readonly data: Record<string, unknown>;
}
export interface LegacyV042RecoveryCheckpointRecord {
    readonly schema: typeof LEGACY_RECOVERY_CHECKPOINT_SCHEMA;
    readonly version: 1;
    readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION;
    readonly teamId: string;
    readonly sourceFile: 'recovery-checkpoint.json';
    readonly sourceSha256: string;
    readonly importedAt: number;
    readonly generation: number;
    readonly envelope: Record<string, unknown>;
}
export interface LegacyV042MigrationRecord {
    readonly schema: typeof LEGACY_MIGRATION_SCHEMA;
    readonly version: 1;
    readonly migrationId: string;
    readonly kind: typeof LEGACY_V042_MIGRATION_KIND;
    readonly teamId: string;
    readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION;
    readonly sourceDigest: string;
    readonly teamSha256: string;
    readonly checkpoint: LegacyV042CheckpointDisposition;
    readonly appliedAt: number;
}
export interface LegacyV042MigrationResult {
    /** migrated = committed on this call; already_migrated = exact same source snapshot was committed earlier; conflict = nothing written. */
    readonly status: 'migrated' | 'already_migrated' | 'conflict';
    readonly migrationId: string;
    readonly teamId: string;
    readonly sourceDigest: string;
    readonly teamSha256: string;
    readonly checkpoint: LegacyV042CheckpointDisposition;
    readonly importedAt: number;
    readonly reason?: string;
    readonly previousSourceDigest?: string;
}
export interface LegacyV042MigrationOptions {
    readonly stateRoot: string;
    readonly teamId: string;
    readonly now?: number;
    readonly actor?: string;
    /** Diagnostic fault injection: runs inside the transaction after writes and before commit; throwing or exiting rolls back all durable changes. */
    readonly beforeCommit?: () => void;
}
/**
 * Migrate one v0.4.2 team's team.json and optional recovery-checkpoint.json in
 * a single durable transaction. Rerunning with the same source bytes returns
 * already_migrated with the original result and writes nothing. Changed
 * source bytes after a committed migration return conflict and write nothing.
 */
export declare function migrateLegacyV042TeamState(store: DurableStateStore, options: LegacyV042MigrationOptions): LegacyV042MigrationResult;
/** Read the imported v0.4.2 team record, if this store has one. Checksum verified by the store. */
export declare function readMigratedV042TeamState(store: DurableStateStore, teamId: string): LegacyV042TeamStateRecord | undefined;
/** Read the imported recovery checkpoint record, if one was valid and migrated. */
export declare function readMigratedV042RecoveryCheckpoint(store: DurableStateStore, teamId: string): LegacyV042RecoveryCheckpointRecord | undefined;
/** Read the persisted migration ledger for a team, if migrated. */
export declare function readLegacyV042MigrationRecord(store: DurableStateStore, teamId: string): LegacyV042MigrationRecord | undefined;
export declare const LEGACY_V042_MIGRATION_LIMITATIONS: readonly string[];
