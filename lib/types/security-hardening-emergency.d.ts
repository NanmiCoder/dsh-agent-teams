export declare const EMERGENCY_STATE_VERSION = 1;
export interface EmergencyState {
    readonly version: 1;
    readonly teamId: string;
    readonly stopped: boolean;
    readonly reason: string;
    readonly actor: string;
    readonly updatedAt: string;
    readonly generation: number;
}
export interface EmergencyStatus {
    readonly stopped: boolean;
    /** True when a persisted state file exists but cannot be read or validated. Treated as stopped. */
    readonly corrupt: boolean;
    readonly reason: string;
    readonly state?: EmergencyState;
}
export declare function emergencyStatePath(stateRoot: string, teamId: string): string;
/** Read the persisted stop state. A missing file means not stopped; unreadable/invalid state fails closed as stopped. */
export declare function readEmergencyStatus(stateRoot: string, teamId: string): EmergencyStatus;
export interface EmergencyControlOptions {
    readonly now?: number;
}
/**
 * In-process registry of per-team AbortControllers paired with durable stop state.
 * One instance is owned by each installed TeamSecurityRuntime.
 */
export declare class EmergencyController {
    private readonly controllers;
    private key;
    /** The AbortSignal for a team; aborted on emergency stop and replaced after an explicit clear. */
    signalFor(stateRoot: string, teamId: string): AbortSignal;
    status(stateRoot: string, teamId: string): EmergencyStatus;
    /** Persist the stop and abort all in-flight signals. Idempotent; an already-stopped team stays stopped. */
    engage(stateRoot: string, teamId: string, options: {
        reason: string;
        actor?: string;
        now?: number;
    }): {
        readonly state: EmergencyState;
        readonly abortedInFlight: number;
    };
    /** Explicitly lift a stop. Only an operator action through this method clears the durable flag. */
    clear(stateRoot: string, teamId: string, options?: {
        actor?: string;
        reason?: string;
        now?: number;
    }): EmergencyState;
}
export declare const EMERGENCY_CONTROL_LIMITATIONS: readonly string[];
