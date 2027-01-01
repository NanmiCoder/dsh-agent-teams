import { CLI_EXIT, CliUsageError, buildContext, readJsonInput, parseMerged, specsFor, optStr, optInt, optBool, actorOptions, openEngine, helpResult, printRunDetail, printTrigger, printEventLine, printLoopErrors, defaultWorkerId, executeLoop, DEFAULT_RUN_MAX_STEPS, DEFAULT_RUN_TIMEOUT_MS, } from "./cli.js";
import { credentialReferenceProblem } from "./cli-executor.js";
function printRunExitNote(outcome, run, out, timeoutMs) {
    if (outcome.signal === 'SIGINT')
        out.info('interrupted by SIGINT: cancellation requested for ' + run.id);
    else if (outcome.signal === 'SIGTERM')
        out.info('interrupted by SIGTERM: cancellation requested for ' + run.id);
    else if (outcome.timedOut)
        out.info('timeout after ' + String(timeoutMs) + 'ms: in-flight work was aborted; the durable run was not cancelled (status=' + run.status + ')');
    else if (outcome.leaseLost)
        out.info('lease lost: this worker no longer owns its in-flight step; durable state was not finalized by this invocation');
    else if (outcome.cancelled)
        out.info('run was cancelled by another actor');
    else if (run.status === 'waiting_approval')
        out.info('waiting for explicit approval; nothing was auto-approved');
    else if (run.status === 'paused')
        out.info('run is paused; resume it before continuing');
    else if (run.status === 'completed')
        out.info('result: completed');
    else if (run.status === 'failed')
        out.info('result: failed');
    else if (run.status === 'cancelled')
        out.info('result: cancelled');
    else if (run.status === 'queued' || run.status === 'running')
        out.info('step budget reached with work remaining (status=' + run.status + ')');
}
const RUN_FLAGS = {
    'no-wait': { type: 'bool', key: 'noWait' },
    'timeout-ms': { type: 'int', key: 'timeoutMs', min: 0, max: 86_400_000 },
    'max-steps': { type: 'int', key: 'maxSteps', min: 1, max: 100_000 },
    'lease-ms': { type: 'int', key: 'leaseMs', min: 1000, max: 3_600_000 },
    'worker-id': { type: 'string', key: 'workerId' },
    'request-id': { type: 'string', key: 'requestId' },
    'no-triggers': { type: 'bool', key: 'noTriggers' },
};
function parseWorkerId(parsed) {
    const raw = optStr(parsed, 'workerId');
    if (raw === undefined)
        return defaultWorkerId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw))
        throw new CliUsageError('--worker-id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
    return raw;
}
export async function handleRun(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor(RUN_FLAGS), 'run');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'run';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams run <template.json|-> [--no-wait] [--timeout-ms N] [--max-steps N]');
    const ctx = buildContext(parsed, out);
    const raw = readJsonInput(parsed.positionals[0], 'run template');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new CliUsageError('run template must be a JSON object with name and steps');
    const credentialProblem = credentialReferenceProblem(raw, 'run');
    if (credentialProblem !== undefined)
        throw new CliUsageError(credentialProblem);
    const noWait = optBool(parsed, 'noWait');
    const ctxActor = actorOptions(ctx, parsed);
    const engine = openEngine(ctx);
    try {
        const created = engine.createRun({ ...raw, staged: !noWait }, ctxActor);
        const { replayed: createdReplayed, ...runFields } = created;
        let run = runFields;
        if (noWait) {
            out.result('run', CLI_EXIT.ok, { run, replayed: createdReplayed, queued: run.status === 'queued' });
            if (!out.json) {
                out.info('run ' + run.id + ' ' + run.status + ' revision=' + String(run.revision) + ' name=' + JSON.stringify(run.name));
                out.info('  next: dsh-agent-teams worker --once');
            }
            return CLI_EXIT.ok;
        }
        let startedNow = false;
        if (!(createdReplayed && created.status !== 'staged')) {
            const started = engine.startRun(run.id, { expectedRevision: run.revision, front: true, actor: ctx.actor });
            run = started.run;
            startedNow = true;
        }
        out.event({ type: 'run.created', at: new Date().toISOString(), runId: run.id, name: run.name, status: createdReplayed ? created.status : 'staged', revision: created.revision, stepCount: run.steps.length, replayed: createdReplayed });
        if (startedNow)
            out.event({ type: 'run.started', at: new Date().toISOString(), runId: run.id, status: run.status, revision: run.revision });
        if (!out.json)
            out.info('run ' + run.id + ' ' + run.status + (startedNow ? ' revision=' + String(run.revision) : ' (replayed)') + ' name=' + JSON.stringify(run.name));
        const maxSteps = optInt(parsed, 'maxSteps') ?? DEFAULT_RUN_MAX_STEPS;
        const leaseMs = optInt(parsed, 'leaseMs');
        const timeoutMs = optInt(parsed, 'timeoutMs') ?? DEFAULT_RUN_TIMEOUT_MS;
        const outcome = await executeLoop({
            engine, out, workspace: ctx.workspace, actor: ctx.actor, workerId: parseWorkerId(parsed), mode: 'run', runId: run.id,
            maxSteps, ...(leaseMs !== undefined ? { leaseMs } : {}), intervalMs: 1000, targetCycles: 1, follow: false, timeoutMs,
            processTriggers: !optBool(parsed, 'noTriggers'), ...(ctx.dshBin !== undefined ? { dshBin: ctx.dshBin } : {}),
        });
        const finalRun = outcome.finalRun ?? engine.getRun(run.id);
        out.event({ type: 'run.finished', at: new Date().toISOString(), runId: finalRun.id, status: finalRun.status, revision: finalRun.revision, exitCode: outcome.exitCode, ...(outcome.signal !== null ? { signal: outcome.signal } : {}), timedOut: outcome.timedOut, cancelled: outcome.cancelled });
        if (!out.json) {
            printRunDetail(finalRun, out);
            printLoopErrors(outcome, out);
            printRunExitNote(outcome, finalRun, out, timeoutMs);
        }
        out.result('run', outcome.exitCode, {
            run: finalRun, replayed: createdReplayed, ticks: outcome.tickCalls, processed: outcome.processed, errors: outcome.errors,
            ...(outcome.errorsTruncated ? { errorsTruncated: true } : {}), recoveredSteps: outcome.recoveredSteps, schedulesCreated: outcome.schedulesCreated,
            timedOut: outcome.timedOut, cancelled: outcome.cancelled, signal: outcome.signal, leaseLost: outcome.leaseLost,
        });
        return outcome.exitCode;
    }
    finally {
        engine.close();
    }
}
export async function handleStage(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ 'request-id': { type: 'string', key: 'requestId' } }), 'stage');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'stage';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams stage <template.json|->');
    const ctx = buildContext(parsed, out);
    const raw = readJsonInput(parsed.positionals[0], 'run template');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new CliUsageError('run template must be a JSON object with name and steps');
    const credentialProblem = credentialReferenceProblem(raw, 'run');
    if (credentialProblem !== undefined)
        throw new CliUsageError(credentialProblem);
    const engine = openEngine(ctx);
    try {
        const created = engine.createRun({ ...raw, staged: true }, actorOptions(ctx, parsed));
        const { replayed, ...run } = created;
        out.result('stage', CLI_EXIT.ok, { run, replayed });
        if (!out.json) {
            out.info('run ' + run.id + ' staged revision=' + String(run.revision) + ' name=' + JSON.stringify(run.name));
            out.info('  next: dsh-agent-teams start ' + run.id + ' ; then dsh-agent-teams worker --once');
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
const STATUS_FLAGS = {
    events: { type: 'bool', key: 'events' },
    limit: { type: 'int', key: 'limit', min: 1, max: 2000 },
    'after-seq': { type: 'int', key: 'afterSeq', min: 0, max: Number.MAX_SAFE_INTEGER },
};
export async function handleStatus(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor(STATUS_FLAGS), 'status');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'status';
    if (parsed.positionals.length > 1)
        throw new CliUsageError('usage: dsh-agent-teams status [runId] [--events] [--limit N] [--after-seq N]');
    const ctx = buildContext(parsed, out);
    const engine = openEngine(ctx);
    try {
        const runId = parsed.positionals[0];
        const wantEvents = optBool(parsed, 'events');
        const limit = optInt(parsed, 'limit');
        const afterSeq = optInt(parsed, 'afterSeq');
        if (runId !== undefined) {
            const run = engine.getRun(runId);
            let events;
            if (wantEvents)
                events = engine.listEvents({ runId, ...(afterSeq !== undefined ? { afterSeq } : {}), ...(limit !== undefined ? { limit } : {}) });
            out.result('status', CLI_EXIT.ok, { run, ...(events !== undefined ? { events } : {}) });
            if (!out.json) {
                printRunDetail(run, out);
                if (events !== undefined) {
                    out.info('events: ' + String(events.length));
                    for (const event of events)
                        printEventLine(event, out);
                }
            }
            return CLI_EXIT.ok;
        }
        if (afterSeq !== undefined)
            throw new CliUsageError('--after-seq requires a runId');
        const snapshot = engine.snapshot({ includeEvents: wantEvents, includeSteps: false, ...(wantEvents && limit !== undefined ? { eventLimit: limit } : {}) });
        out.result('status', CLI_EXIT.ok, { ...snapshot });
        if (!out.json) {
            out.info('automation revision=' + String(snapshot.revision) + ' runs=' + String(snapshot.runs.length) + ' queued=' + String(snapshot.queue.length) + ' triggers=' + String(snapshot.triggers.length));
            out.info('config maxConcurrentRuns=' + String(snapshot.config.maxConcurrentRuns) + ' defaultLeaseMs=' + String(snapshot.config.defaultLeaseMs) + ' maxCatchUpOccurrences=' + String(snapshot.config.maxCatchUpOccurrences));
            out.info('queue: ' + (snapshot.queue.length > 0 ? snapshot.queue.join(', ') : '(empty)'));
            for (const run of snapshot.runs)
                out.info('  ' + run.id + ' ' + run.status + ' rev=' + String(run.revision) + ' priority=' + String(run.priority) + ' name=' + JSON.stringify(run.name));
            if (snapshot.runs.length === 0)
                out.info('  (no runs)');
            for (const trigger of snapshot.triggers)
                printTrigger(trigger, out);
            if (snapshot.events !== undefined) {
                out.info('events: ' + String(snapshot.events.length));
                for (const event of snapshot.events)
                    printEventLine(event, out);
            }
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
const REVISION_FLAG = { type: 'int', key: 'revision', min: 0, max: Number.MAX_SAFE_INTEGER };
const REQUEST_ID_FLAG = { type: 'string', key: 'requestId' };
function revisionFor(engine, parsed, runId) {
    const explicit = optInt(parsed, 'revision');
    return explicit !== undefined ? explicit : engine.getRun(runId).revision;
}
function noteFor(result, verb, out) {
    out.info(verb + ' run ' + result.run.id + ' status=' + result.run.status + ' revision=' + String(result.run.revision));
    if (result.run.status === 'queued' || result.run.status === 'running')
        out.info('  next: dsh-agent-teams worker --once');
    else if (result.run.status === 'staged')
        out.info('  next: dsh-agent-teams start ' + result.run.id);
    else if (result.run.status === 'paused')
        out.info('  next: dsh-agent-teams resume ' + result.run.id);
    else if (result.run.status === 'waiting_approval')
        out.info('  next: approve the awaiting step, then run the worker');
}
export async function handleApprove(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, note: { type: 'string', key: 'note' }, 'approval-id': { type: 'string', key: 'approvalId' } }), 'approve');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'approve';
    if (parsed.positionals.length !== 2)
        throw new CliUsageError('usage: dsh-agent-teams approve <runId> <stepId> [--revision N] [--note TEXT] [--approval-id ID]');
    const ctx = buildContext(parsed, out);
    const [runId, stepId] = [parsed.positionals[0], parsed.positionals[1]];
    const note = optStr(parsed, 'note');
    const approvalId = optStr(parsed, 'approvalId');
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.approveStep(runId, stepId, { expectedRevision: revision, ...(note !== undefined ? { note } : {}), ...(approvalId !== undefined ? { approvalId } : {}), ...actorOptions(ctx, parsed) });
        out.result('approve', CLI_EXIT.ok, { run: result.run, replayed: result.replayed });
        if (!out.json) {
            out.info('approved step ' + stepId + ' of run ' + runId + ' by ' + ctx.actor + '; run status=' + result.run.status + ' revision=' + String(result.run.revision));
            if (result.run.status === 'queued' || result.run.status === 'running')
                out.info('  next: dsh-agent-teams worker --once');
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
export async function handleResolve(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({
        revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, resolution: { type: 'string', key: 'resolution', choices: ['completed', 'failed', 'retry'] },
        output: { type: 'string', key: 'output' }, error: { type: 'string', key: 'error' }, note: { type: 'string', key: 'note' },
    }), 'resolve');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'resolve';
    if (parsed.positionals.length !== 2)
        throw new CliUsageError('usage: dsh-agent-teams resolve <runId> <stepId> --resolution completed|failed|retry [--output JSON] [--error TEXT] [--note TEXT]');
    const resolutionRaw = optStr(parsed, 'resolution');
    if (resolutionRaw === undefined)
        throw new CliUsageError('--resolution is required (completed, failed or retry)');
    const resolution = resolutionRaw;
    const outputText = optStr(parsed, 'output');
    let outputValue;
    if (outputText !== undefined) {
        if (resolution !== 'completed')
            throw new CliUsageError('--output is only valid with --resolution completed');
        try {
            outputValue = JSON.parse(outputText);
        }
        catch (error) {
            throw new CliUsageError('--output must be valid JSON: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    const errorText = optStr(parsed, 'error');
    if (errorText !== undefined && resolution !== 'failed')
        throw new CliUsageError('--error is only valid with --resolution failed');
    const note = optStr(parsed, 'note');
    const ctx = buildContext(parsed, out);
    const [runId, stepId] = [parsed.positionals[0], parsed.positionals[1]];
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.resolveUnknownStep(runId, stepId, {
            expectedRevision: revision, resolution, ...(outputValue !== undefined ? { output: outputValue } : {}), ...(errorText !== undefined ? { error: errorText } : {}),
            ...(note !== undefined ? { note } : {}), ...actorOptions(ctx, parsed),
        });
        out.result('resolve', CLI_EXIT.ok, { run: result.run, replayed: result.replayed });
        if (!out.json) {
            out.info('resolved step ' + stepId + ' of run ' + runId + ' as ' + resolution + ' by ' + ctx.actor + '; run status=' + result.run.status + ' revision=' + String(result.run.revision));
            if (result.run.status === 'queued' || result.run.status === 'running')
                out.info('  next: dsh-agent-teams worker --once');
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
export async function handleStart(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, front: { type: 'bool', key: 'front' } }), 'start');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'start';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams start <runId> [--revision N] [--front]');
    const ctx = buildContext(parsed, out);
    const runId = parsed.positionals[0];
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.startRun(runId, { expectedRevision: revision, front: optBool(parsed, 'front'), ...actorOptions(ctx, parsed) });
        out.result('start', CLI_EXIT.ok, { run: result.run, replayed: result.replayed });
        if (!out.json)
            noteFor(result, 'started', out);
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
export async function handlePause(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, reason: { type: 'string', key: 'reason' } }), 'pause');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'pause';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams pause <runId> [--revision N] [--reason TEXT]');
    const ctx = buildContext(parsed, out);
    const runId = parsed.positionals[0];
    const reason = optStr(parsed, 'reason');
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.pauseRun(runId, { expectedRevision: revision, ...(reason !== undefined ? { reason } : {}), ...actorOptions(ctx, parsed) });
        out.result('pause', CLI_EXIT.ok, { run: result.run, changed: result.changed, replayed: result.replayed });
        if (!out.json) {
            noteFor(result, 'paused', out);
            out.info('  changed=' + String(result.changed) + ' (an in-flight step is not aborted by pause)');
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
export async function handleResume(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, front: { type: 'bool', key: 'front' } }), 'resume');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'resume';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams resume <runId> [--revision N] [--front]');
    const ctx = buildContext(parsed, out);
    const runId = parsed.positionals[0];
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.resumeRun(runId, { expectedRevision: revision, front: optBool(parsed, 'front'), ...actorOptions(ctx, parsed) });
        out.result('resume', CLI_EXIT.ok, { run: result.run, changed: result.changed, replayed: result.replayed });
        if (!out.json) {
            noteFor(result, 'resumed', out);
            out.info('  changed=' + String(result.changed));
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
export async function handleCancel(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor({ revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG, reason: { type: 'string', key: 'reason' } }), 'cancel');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'cancel';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams cancel <runId> [--revision N] [--reason TEXT]');
    const ctx = buildContext(parsed, out);
    const runId = parsed.positionals[0];
    const reason = optStr(parsed, 'reason');
    const engine = openEngine(ctx);
    try {
        const revision = revisionFor(engine, parsed, runId);
        const result = engine.cancelRun(runId, { expectedRevision: revision, ...(reason !== undefined ? { reason } : {}), ...actorOptions(ctx, parsed) });
        out.result('cancel', CLI_EXIT.ok, { run: result.run, changed: result.changed, replayed: result.replayed });
        if (!out.json) {
            noteFor(result, 'cancel requested for', out);
            out.info('  changed=' + String(result.changed) + (result.run.status === 'cancelling' ? ' (waiting for the in-flight step to settle; a running CLI worker aborts it)' : ''));
        }
        return CLI_EXIT.ok;
    }
    finally {
        engine.close();
    }
}
const QUEUE_LIST_FLAGS = {
    limit: { type: 'int', key: 'limit', min: 1, max: 2000 },
    offset: { type: 'int', key: 'offset', min: 0, max: Number.MAX_SAFE_INTEGER },
};
const QUEUE_REORDER_FLAGS = {
    revision: REVISION_FLAG, 'request-id': REQUEST_ID_FLAG,
    position: { type: 'int', key: 'position', min: 0, max: Number.MAX_SAFE_INTEGER },
    before: { type: 'string', key: 'before' }, after: { type: 'string', key: 'after' },
};
export async function handleQueue(global, rest, out, state) {
    const sub = rest[0];
    if (sub === undefined)
        throw new CliUsageError('usage: dsh-agent-teams queue list|reorder ...');
    if (sub === '--help' || sub === '-h')
        return helpResult(out);
    const subRest = rest.slice(1);
    if (sub === 'list') {
        const parsed = parseMerged(global, subRest, specsFor(QUEUE_LIST_FLAGS), 'queue list');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        state.label = 'queue list';
        if (parsed.positionals.length !== 0)
            throw new CliUsageError('usage: dsh-agent-teams queue list [--limit N] [--offset N]');
        const ctx = buildContext(parsed, out);
        const limit = optInt(parsed, 'limit') ?? 100;
        const offset = optInt(parsed, 'offset') ?? 0;
        const engine = openEngine(ctx);
        try {
            const snapshot = engine.snapshot({ includeSteps: false, includeEvents: false });
            const byId = new Map(snapshot.runs.map((run) => [run.id, run]));
            const ordered = snapshot.queue.map((id) => byId.get(id)).filter((run) => run !== undefined);
            const page = ordered.slice(offset, offset + limit);
            out.result('queue list', CLI_EXIT.ok, { total: ordered.length, limit, offset, queue: page.map((run) => run.id), runs: page });
            if (!out.json) {
                if (ordered.length === 0)
                    out.info('queue is empty');
                else
                    page.forEach((run, index) => out.info('  #' + String(offset + index + 1) + ' ' + run.id + ' status=' + run.status + ' revision=' + String(run.revision) + ' priority=' + String(run.priority) + ' name=' + JSON.stringify(run.name)));
            }
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    if (sub === 'reorder') {
        const parsed = parseMerged(global, subRest, specsFor(QUEUE_REORDER_FLAGS), 'queue reorder');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        state.label = 'queue reorder';
        if (parsed.positionals.length !== 1)
            throw new CliUsageError('usage: dsh-agent-teams queue reorder <runId> (--position N | --before RUNID | --after RUNID) [--revision N]');
        const runId = parsed.positionals[0];
        const position = optInt(parsed, 'position');
        const before = optStr(parsed, 'before');
        const after = optStr(parsed, 'after');
        if (position === undefined && before === undefined && after === undefined)
            throw new CliUsageError('queue reorder requires --position, --before or --after');
        const ctx = buildContext(parsed, out);
        const engine = openEngine(ctx);
        try {
            const revision = revisionFor(engine, parsed, runId);
            const result = engine.reorderRun(runId, { expectedRevision: revision, ...(position !== undefined ? { position } : {}), ...(before !== undefined ? { beforeRunId: before } : {}), ...(after !== undefined ? { afterRunId: after } : {}) }, actorOptions(ctx, parsed));
            out.result('queue reorder', CLI_EXIT.ok, { run: result.run, queue: result.queue, replayed: result.replayed });
            if (!out.json)
                out.info('run ' + runId + ' moved; queue: ' + (result.queue.length > 0 ? result.queue.join(', ') : '(empty)'));
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    throw new CliUsageError('unknown queue subcommand: ' + sub + ' (expected list or reorder)');
}
