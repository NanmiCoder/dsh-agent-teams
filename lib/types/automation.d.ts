export declare const AUTOMATION_SCHEMA = "agent-teams-automation";
export declare const AUTOMATION_FORMAT = "agent-teams-automation@1";
export declare const AUTOMATION_LIMITS: Readonly<{
    maxRuns: 2000;
    maxStepsPerRun: 200;
    maxTriggers: 200;
    maxEvents: 2000;
    maxStepsPerTick: 100;
    maxOutputBytes: number;
    maxInputBytes: number;
    maxStepsTotal: 4096;
}>;
export type AutomationErrorCode = 'invalid_request' | 'not_found' | 'revision_conflict' | 'idempotency_conflict' | 'run_terminal' | 'run_not_running' | 'run_not_queued' | 'run_not_staged' | 'step_not_ready' | 'step_not_awaiting_approval' | 'step_not_running' | 'step_not_unknown' | 'lease_lost' | 'lease_expired' | 'approval_required' | 'unsafe_rerun' | 'no_failed_step' | 'limit' | 'trigger_disabled' | 'trigger_mismatch' | 'untrusted_event' | 'unsupported_action' | 'state_unavailable';
export declare class AutomationError extends Error {
    readonly status: number;
    readonly code: AutomationErrorCode;
    readonly details?: Record<string, unknown>;
    constructor(status: number, code: AutomationErrorCode, message: string, details?: Record<string, unknown>);
}
export type AutomationRunStatus = 'staged' | 'queued' | 'running' | 'paused' | 'waiting_approval' | 'cancelling' | 'cancelled' | 'completed' | 'failed';
export declare const AUTOMATION_RUN_STATUSES: readonly AutomationRunStatus[];
export type AutomationStepStatus = 'pending' | 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export declare const AUTOMATION_STEP_STATUSES: readonly AutomationStepStatus[];
export type AutomationApprovalPolicy = 'never' | 'external_side_effects' | 'always';
export declare const AUTOMATION_APPROVAL_POLICIES: readonly AutomationApprovalPolicy[];
export type AutomationTriggerType = 'manual' | 'schedule' | 'github';
export declare const AUTOMATION_TRIGGER_TYPES: readonly AutomationTriggerType[];
export type AutomationTriggerKind = 'issue_assigned' | 'issue_comment';
export type AutomationJsonValue = null | boolean | number | string | AutomationJsonValue[] | {
    [key: string]: AutomationJsonValue;
};
export interface AutomationConfig {
    maxConcurrentRuns: number;
    maxCatchUpOccurrences: number;
    defaultLeaseMs: number;
}
export declare const AUTOMATION_DEFAULT_CONFIG: Readonly<AutomationConfig>;
export interface AutomationApproval {
    approvalId: string;
    approvedBy: string;
    approvedAt: number;
    note?: string;
    digest: string;
}
export interface AutomationDispatch {
    token: string;
    workerId: string;
    leasedAt: number;
    leaseExpiresAt: number;
    attempt: number;
}
export interface AutomationStep {
    id: string;
    runId: string;
    index: number;
    title: string;
    action: string;
    input: AutomationJsonValue;
    dependsOn: string[];
    sideEffect: boolean;
    requiresApproval: boolean;
    maxAttempts: number;
    attemptCount: number;
    status: AutomationStepStatus;
    output?: AutomationJsonValue;
    error?: string;
    approval?: AutomationApproval;
    dispatch?: AutomationDispatch;
    startedAt?: number;
    finishedAt?: number;
    reusedFromRunId?: string;
}
export interface AutomationStepInput {
    id: string;
    title?: string;
    action: string;
    input?: AutomationJsonValue;
    dependsOn?: string[];
    sideEffect?: boolean;
    requiresApproval?: boolean;
    maxAttempts?: number;
}
export interface AutomationRun {
    id: string;
    name: string;
    description?: string;
    teamId?: string;
    status: AutomationRunStatus;
    priority: number;
    revision: number;
    createdAt: number;
    updatedAt: number;
    startedAt?: number;
    finishedAt?: number;
    createdBy: string;
    requestId?: string;
    triggerId?: string;
    triggerOccurrence?: string;
    parentRunId?: string;
    branchKind?: 'clone' | 'rerun_failed' | 'rerun_from';
    branchPointStepId?: string;
    approvalPolicy: AutomationApprovalPolicy;
    steps: AutomationStep[];
    github?: {
        eventId: string;
        kind: AutomationTriggerKind;
        repository: string;
        issueNumber: number;
        actor: string;
        assignedTo: string;
    };
}
export interface AutomationRunTemplate {
    name: string;
    description?: string;
    teamId?: string;
    priority?: number;
    approvalPolicy?: AutomationApprovalPolicy;
    steps: AutomationStepInput[];
}
export interface AutomationNormalizedRunTemplate {
    name: string;
    description?: string;
    teamId?: string;
    priority: number;
    approvalPolicy: AutomationApprovalPolicy;
    steps: AutomationStep[];
}
export interface AutomationScheduleTickResult {
    ok: true;
    now: number;
    createdRunIds: string[];
    processed: Array<{
        triggerId: string;
        count: number;
        nextRunAt: number;
    }>;
    skippedOccurrences: Array<{
        triggerId: string;
        skipped: number;
        nextRunAt: number;
    }>;
}
export interface CreateAutomationRunInput extends AutomationRunTemplate {
    staged?: boolean;
    triggerId?: string;
    triggerOccurrence?: string;
    parentRunId?: string;
    branchKind?: 'clone' | 'rerun_failed' | 'rerun_from';
    branchPointStepId?: string;
    github?: AutomationRun['github'];
}
export interface AutomationMutationOptions {
    actor?: string;
    now?: number;
    requestId?: string;
}
export interface AutomationRevisionOptions extends AutomationMutationOptions {
    expectedRevision: number;
}
export interface AutomationStepResultCompleted {
    status: 'completed';
    output?: AutomationJsonValue;
}
export interface AutomationStepResultFailed {
    status: 'failed';
    error?: string;
    retryable?: boolean;
}
export interface AutomationStepResultUnknown {
    status: 'unknown';
    error?: string;
}
export type AutomationStepResult = AutomationStepResultCompleted | AutomationStepResultFailed | AutomationStepResultUnknown;
export interface AutomationExecutionContext {
    readonly runId: string;
    readonly runName: string;
    readonly stepId: string;
    readonly step: Readonly<AutomationStep>;
    readonly run: Readonly<AutomationRun>;
    readonly attempt: number;
    readonly dispatchToken: string;
    readonly idempotencyKey: string;
    readonly now: number;
    readonly actor: string;
}
export type AutomationExecutor = (context: AutomationExecutionContext) => AutomationStepResult | Promise<AutomationStepResult>;
export interface AutomationEngineOptions {
    now?: () => number;
    executor?: AutomationExecutor;
}
export interface AutomationEvent {
    seq: number;
    at: number;
    action: string;
    actor: string;
    runId?: string;
    stepId?: string;
    triggerId?: string;
    details?: Record<string, string | number | boolean>;
}
export interface AutomationStepClaim {
    runId: string;
    stepId: string;
    attempt: number;
    token: string;
    idempotencyKey: string;
    run: AutomationRun;
    step: AutomationStep;
}
export interface AutomationTickOptions {
    now?: number;
    leaseMs?: number;
    executor?: AutomationExecutor;
    maxSteps?: number;
    actor?: string;
    processTriggers?: boolean;
}
export interface AutomationTickResult {
    workerId: string;
    now: number;
    processed: Array<{
        runId: string;
        stepId: string;
        attempt: number;
        status: AutomationStepStatus;
        idempotencyKey: string;
    }>;
    schedulesCreated: string[];
    recoveredSteps: Array<{
        runId: string;
        stepId: string;
        status: AutomationStepStatus;
    }>;
    errors: Array<{
        runId: string;
        stepId: string;
        code: string;
        message: string;
    }>;
}
export interface AutomationSchedule {
    intervalMs: number;
    nextRunAt: number;
}
export interface AutomationGitHubFilter {
    event: AutomationTriggerKind;
    repository?: string;
    actors?: string[];
    botLogin?: string;
    commandPrefix?: string;
    assignedTo?: string;
}
export interface AutomationTrigger {
    id: string;
    name: string;
    description?: string;
    type: AutomationTriggerType;
    enabled: boolean;
    revision: number;
    createdAt: number;
    updatedAt: number;
    createdBy: string;
    run: AutomationNormalizedRunTemplate;
    schedule?: AutomationSchedule;
    github?: AutomationGitHubFilter;
}
export interface SaveAutomationTriggerInput {
    id?: string;
    name: string;
    description?: string;
    type: AutomationTriggerType;
    enabled?: boolean;
    run: AutomationRunTemplate;
    intervalMs?: number;
    startAt?: number;
    github?: AutomationGitHubFilter;
}
export interface DeleteAutomationTriggerInput {
    expectedRevision: number;
}
export interface AutomationRunList {
    items: AutomationRun[];
    total: number;
    limit: number;
    offset: number;
}
export interface AutomationSnapshot {
    ok: true;
    schema: typeof AUTOMATION_SCHEMA;
    format: typeof AUTOMATION_FORMAT;
    generatedAt: number;
    config: AutomationConfig;
    revision: number;
    queue: string[];
    runs: AutomationRun[];
    triggers: AutomationTrigger[];
    events?: AutomationEvent[];
}
export interface AutomationRecoveryReport {
    ok: true;
    now: number;
    recoveredSteps: Array<{
        runId: string;
        stepId: string;
        status: AutomationStepStatus;
    }>;
    finalizedRuns: string[];
}
export interface AutomationRerunOptions extends AutomationMutationOptions {
    name?: string;
    description?: string;
    fromStepId?: string;
    staged?: boolean;
}
export interface AutomationCompareStep {
    stepId: string;
    title: string;
    baseStatus: AutomationStepStatus | 'missing';
    candidateStatus: AutomationStepStatus | 'missing';
    baseReused: boolean;
    candidateReused: boolean;
    outputChanged: boolean;
    sameOutcome: boolean;
}
export interface AutomationRunComparison {
    ok: true;
    schema: 'agent-teams-run-comparison';
    baseRunId: string;
    candidateRunId: string;
    generatedAt: number;
    baseStatus: AutomationRunStatus;
    candidateStatus: AutomationRunStatus;
    sameStatus: boolean;
    sameOutcome: boolean;
    steps: AutomationCompareStep[];
    completedBase: number;
    completedCandidate: number;
    failedBase: number;
    failedCandidate: number;
    changedSteps: string[];
    reusedStepsCandidate: string[];
}
export interface AutomationTriggerEventInput {
    eventId: string;
    kind: AutomationTriggerKind;
    repository: string;
    issueNumber: number;
    issueTitle?: string;
    actor: string;
    assignedTo: string;
    body: string;
    createdAt: string;
    trust: 'github-webhook-hmac-sha256' | 'github-authenticated-poll';
    untrustedContent: true;
}
export interface AutomationIngestResult {
    ok: true;
    eventId: string;
    duplicates: number;
    accepted: number;
    ignored: number;
    runIds: string[];
}
export declare function automationCanonicalJson(value: unknown): string;
export declare function automationDigest(value: unknown): string;
export declare class AutomationEngine {
    readonly stateRoot: string;
    readonly file: string;
    private readonly store;
    private readonly clock;
    private readonly executor;
    private closed;
    constructor(stateRoot: string, options?: AutomationEngineOptions);
    private ensureOpen;
    private nowOf;
    private meta;
    private setMeta;
    private configIn;
    private queueIn;
    private storeRun;
    private readRun;
    private allRuns;
    private appendEvent;
    private audit;
    private receipt;
    private requireRevision;
    private bump;
    private readyStep;
    private cancelOpenSteps;
    private refreshRun;
    private activeRuns;
    private normalizeCreate;
    private instantiateRun;
    private checkCapacity;
    private assertSerializableOutput;
    private tx;
    createRun(raw: CreateAutomationRunInput, options?: AutomationMutationOptions): AutomationRun & {
        replayed: boolean;
    };
    getRun(runId: unknown): AutomationRun;
    listRuns(options?: {
        status?: AutomationRunStatus;
        limit?: number;
        offset?: number;
    }): AutomationRunList;
    listEvents(options?: {
        afterSeq?: number;
        runId?: string;
        limit?: number;
    }): AutomationEvent[];
    snapshot(options?: {
        includeEvents?: boolean;
        eventLimit?: number;
        triggerLimit?: number;
        includeSteps?: boolean;
    }): AutomationSnapshot;
    setConfig(raw: unknown, options?: AutomationMutationOptions & {
        expectedRevision?: number;
    }): {
        ok: true;
        config: AutomationConfig;
        revision: number;
        replayed: boolean;
    };
    startRun(runId: unknown, options?: AutomationRevisionOptions & {
        front?: boolean;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
    };
    pauseRun(runId: unknown, options?: AutomationRevisionOptions & {
        reason?: string;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
        changed: boolean;
    };
    resumeRun(runId: unknown, options?: AutomationRevisionOptions & {
        front?: boolean;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
        changed: boolean;
    };
    cancelRun(runId: unknown, options?: AutomationRevisionOptions & {
        reason?: string;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
        changed: boolean;
    };
    reorderRun(runId: unknown, input: {
        expectedRevision: number;
        position?: number;
        beforeRunId?: string;
        afterRunId?: string;
    }, options?: AutomationMutationOptions): {
        ok: true;
        run: AutomationRun;
        queue: string[];
        replayed: boolean;
    };
    approveStep(runId: unknown, stepId: unknown, options?: AutomationRevisionOptions & {
        note?: string;
        approvalId?: string;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
    };
    resolveUnknownStep(runId: unknown, stepId: unknown, options?: AutomationRevisionOptions & {
        resolution: 'completed' | 'failed' | 'retry';
        output?: AutomationJsonValue;
        error?: string;
        note?: string;
    }): {
        ok: true;
        run: AutomationRun;
        replayed: boolean;
    };
    private applyStepResult;
    completeStep(token: unknown, result: AutomationStepResult, options?: {
        workerId?: string;
        now?: number;
    }): {
        ok: true;
        run: AutomationRun;
        step: AutomationStep;
    };
    heartbeat(token: unknown, workerId: unknown, options?: {
        now?: number;
        leaseMs?: number;
    }): {
        ok: true;
        runId: string;
        stepId: string;
        leaseExpiresAt: number;
    };
    private expireLeases;
    recover(options?: {
        now?: number;
    }): AutomationRecoveryReport;
    private claimNext;
    tick(workerId: string, options?: AutomationTickOptions): Promise<AutomationTickResult>;
    private downstreamClosure;
    private deriveRun;
    rerunRun(runId: unknown, options?: AutomationRerunOptions): AutomationRun & {
        replayed: boolean;
    };
    forkRun(runId: unknown, options?: AutomationRerunOptions & {
        mode?: 'clone' | 'rerun_failed' | 'rerun_from';
    }): AutomationRun & {
        replayed: boolean;
    };
    compareRuns(baseRunId: unknown, candidateRunId: unknown, options?: {
        now?: number;
    }): AutomationRunComparison;
    getTrigger(triggerId: unknown): AutomationTrigger;
    listTriggers(): AutomationTrigger[];
    saveTrigger(raw: SaveAutomationTriggerInput, options?: AutomationMutationOptions & {
        expectedRevision?: number;
    }): AutomationTrigger & {
        replayed: boolean;
        created: boolean;
    };
    deleteTrigger(triggerId: unknown, input: DeleteAutomationTriggerInput, options?: AutomationMutationOptions): {
        ok: true;
        triggerId: string;
        deleted: true;
        replayed: boolean;
    };
    fireTrigger(triggerId: unknown, options?: AutomationMutationOptions & {
        expectedRevision?: number;
    }): AutomationRun & {
        replayed: boolean;
    };
    materializeDueSchedules(options?: {
        now?: number;
        actor?: string;
        max?: number;
    }): AutomationScheduleTickResult;
    ingestGitHubEvent(raw: AutomationTriggerEventInput, options?: {
        now?: number;
        actor?: string;
    }): AutomationIngestResult;
    close(): void;
}
