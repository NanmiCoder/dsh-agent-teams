#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutomationEngine, AutomationError, } from "./automation.js";
import { createCliExecutor } from "./cli-executor.js";
import { ReportRuntimeError } from "./report-runtime.js";
import { TeamTemplateError } from "./team-templates.js";
export const CLI_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, incomplete: 3, state: 4, internal: 5, sigint: 130, sigterm: 143 });
const VERSION = (() => {
    try {
        const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.version === 'string')
            return parsed.version;
    }
    catch { /* fall through to an explicit unknown version */ }
    return '0.0.0';
})();
const HELP_TEXT = [
    'dsh-agent-teams ' + VERSION + ' - headless CLI for durable AgentTeams automation',
    '',
    'USAGE',
    '  dsh-agent-teams [global options] <command> [options]',
    '  dsh-agent-teams run <template.json|-> [--no-wait] [--timeout-ms N] [--max-steps N]',
    '  dsh-agent-teams stage <template.json|->',
    '  dsh-agent-teams start|pause|resume|cancel <runId> [--revision N]',
    '  dsh-agent-teams status [runId] [--events] [--limit N] [--after-seq N]',
    '  dsh-agent-teams approve <runId> <stepId> [--revision N] [--note TEXT] [--approval-id ID]',
    '  dsh-agent-teams resolve <runId> <stepId> --resolution completed|failed|retry [--output JSON] [--error TEXT]',
    '  dsh-agent-teams worker [--once | --ticks N | --follow] [--interval-ms N] [--max-steps N] [--lease-ms N]',
    '  dsh-agent-teams queue list [--limit N] [--offset N]',
    '  dsh-agent-teams queue reorder <runId> (--position N | --before RUNID | --after RUNID)',
    '  dsh-agent-teams schedule list|save|delete|fire|enable|disable|tick ...',
    '  dsh-agent-teams report export <teamId> [--format markdown|json|view|export] [--out FILE]',
    '  dsh-agent-teams template list|export|import ...',
    '  dsh-agent-teams help | version',
    '',
    'GLOBAL OPTIONS',
    '  --workspace DIR      Workspace for the durable state and step working directories (default: current directory)',
    '  --state-root DIR     Override the state root (alias --root; default: <workspace>/.agent-teams)',
    '  --actor NAME         Audit identity for mutations and runs (default: cli:<os-user>)',
    '  --dsh-bin PATH       DSH CLI entry (lib/bin.js or native executable) for dsh.headless steps',
    '  --json               Emit newline-delimited JSON events/results on stdout; diagnostics stay on stderr',
    '  -h, --help           Show this help',
    '',
    'RUN EXECUTION',
    '  run creates the run from a template, promotes it to the front of the queue and drives the real scheduler',
    '  one step at a time with a heartbeat. --no-wait only queues it. stage only stores it as staged.',
    '  --max-steps N limits claimed steps per invocation (default for run 1000, for one worker cycle 100).',
    '  --timeout-ms N aborts in-flight work after N ms (run default 1800000, 0 disables). --lease-ms N sets the step lease.',
    '  The scheduler is shared: run may also advance other already-queued or running runs before its target settles.',
    '  Approval-gated steps wait for an explicit human approve; the runner never approves. After approval, run or worker continues.',
    '  Ctrl+C during run cancels its target run; Ctrl+C during worker only stops the worker and leaves durable runs intact.',
    '  worker modes: --once (default), --ticks N bounded cycles, --follow until signalled. --interval-ms default 1000.',
    '  --no-triggers disables due-schedule materialization for run/worker ticks.',
    '',
    'STEP ACTIONS (bounded executor)',
    '  exec          {"command":"node","args":["script.js"],"cwd":"optional/sub/dir","timeoutMs":120000}',
    '  dsh.headless  {"prompt":"...","profile":"headless","sessionId":"optional","dshHome":"optional","timeoutMs":600000}',
    '  Both accept env references as {"NAME":{"fromEnv":"SOURCE"}} (never literal secrets) and secretEnv:["NAME"].',
    '  inheritEnv defaults to true; inheritEnv:false forwards only a small allowlist (PATH, HOME, TEMP, ...).',
    '  No shell is used. cwd must stay inside the workspace. Non-zero exit fails the step; timeout/abort is retryable.',
    '  Explicit env values and secret-looking environment values are redacted from outputs and errors.',
    '',
    'QUEUE / SCHEDULE / REPORT / TEMPLATE',
    '  queue reorder --position 0 moves a queued run to the front. --request-id ID makes mutations idempotent.',
    '  schedule save FILE creates or updates a manual|schedule|github trigger; update without --revision uses its current revision.',
    '  schedule fire ID queues a manual trigger; schedule tick materializes due schedule triggers.',
    '  report export TEAMID writes markdown by default; --format export emits JSON, markdown and a PDF descriptor (no PDF binary).',
    '  template list | export ID [--out FILE] | import FILE [--on-collision error|rename|overwrite|skip] [--name N] [--id ID] [--store FILE]',
    '  Template store defaults to $DSH_HOME/agent-teams/templates.json (or ~/.dsh/agent-teams/templates.json), never the workspace.',
    '',
    'EXIT CODES',
    '  0 success (run completed / worker cycle clean)   1 run or step failed, cancelled, or tick errors',
    '  2 usage, validation or configuration error       3 incomplete: paused, awaiting approval, timeout or step budget',
    '  4 state conflict: stale revision, not found, lease lost, immutable/conflicting resource',
    '  5 internal error                                 130 SIGINT       143 SIGTERM',
    '',
    'NOTES',
    '  Runs use the existing AgentTeams automation SQLite store; provider credentials stay in the environment of the DSH profile.',
    '  dsh.headless needs an installed DSH CLI (@deepseek-ai/dsh) and a configured profile. This CLI does not create profiles or call model APIs itself.',
].join('\n');
class CliUsageError extends Error {
}
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const GLOBAL_FLAGS = {
    json: { type: 'bool', key: 'json' },
    workspace: { type: 'string', key: 'workspace' },
    'state-root': { type: 'string', key: 'stateRoot' },
    root: { type: 'string', key: 'stateRoot' },
    actor: { type: 'string', key: 'actor' },
    'dsh-bin': { type: 'string', key: 'dshBin' },
    help: { type: 'bool', key: 'help' },
};
const JSON_FLAG = { json: GLOBAL_FLAGS.json };
function specsFor(extra) { return { ...GLOBAL_FLAGS, ...extra }; }
function parseArgs(tokens, specs, label) {
    const options = {};
    const positionals = [];
    let literal = false;
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        index += 1;
        if (literal) {
            positionals.push(token);
            continue;
        }
        if (token === '--') {
            literal = true;
            continue;
        }
        if (token === '-h' || token === '--help') {
            options.help = true;
            continue;
        }
        if (token.startsWith('--')) {
            const body = token.slice(2);
            const eq = body.indexOf('=');
            const name = eq >= 0 ? body.slice(0, eq) : body;
            const inline = eq >= 0 ? body.slice(eq + 1) : undefined;
            const spec = specs[name];
            if (spec === undefined)
                throw new CliUsageError('unknown option for ' + label + ': --' + name);
            if (spec.type === 'bool') {
                if (inline !== undefined)
                    throw new CliUsageError('option --' + name + ' does not take a value');
                options[spec.key] = true;
                continue;
            }
            let value;
            if (inline !== undefined)
                value = inline;
            else {
                if (index >= tokens.length)
                    throw new CliUsageError('option --' + name + ' requires a value');
                value = tokens[index];
                index += 1;
            }
            if (spec.type === 'int') {
                if (!/^-?[0-9]+$/.test(value))
                    throw new CliUsageError('option --' + name + ' requires an integer');
                const numeric = Number(value);
                if (!Number.isSafeInteger(numeric) || (spec.min !== undefined && numeric < spec.min) || (spec.max !== undefined && numeric > spec.max))
                    throw new CliUsageError('option --' + name + ' is out of range');
                options[spec.key] = numeric;
            }
            else {
                if (spec.choices !== undefined && !spec.choices.includes(value))
                    throw new CliUsageError('option --' + name + ' must be one of: ' + spec.choices.join(', '));
                options[spec.key] = value;
            }
            continue;
        }
        if (token.startsWith('-') && token !== '-')
            throw new CliUsageError('unknown option for ' + label + ': ' + token);
        positionals.push(token);
    }
    return { options, positionals };
}
function splitCommand(argv) {
    let index = 0;
    const prefix = [];
    while (index < argv.length) {
        const token = argv[index];
        if (token === '--json' || token === '--help' || token === '-h') {
            prefix.push(token);
            index += 1;
            continue;
        }
        if (token.startsWith('--')) {
            const name = token.slice(2).split('=')[0];
            const spec = GLOBAL_FLAGS[name];
            if (spec === undefined || spec.type === 'bool')
                throw new CliUsageError('unknown option before command: ' + token);
            prefix.push(token);
            index += 1;
            if (!token.includes('=')) {
                if (index >= argv.length)
                    throw new CliUsageError('option --' + name + ' requires a value');
                prefix.push(argv[index]);
                index += 1;
            }
            continue;
        }
        break;
    }
    const global = parseArgs(prefix, GLOBAL_FLAGS, 'cli');
    if (index >= argv.length)
        return { command: global.options.help === true ? 'help' : '', rest: [], global };
    return { command: argv[index], rest: argv.slice(index + 1), global };
}
function optStr(parsed, key) {
    const value = parsed.options[key];
    return typeof value === 'string' ? value : undefined;
}
function optInt(parsed, key) {
    const value = parsed.options[key];
    return typeof value === 'number' ? value : undefined;
}
function optBool(parsed, key) { return parsed.options[key] === true; }
class CliOutput {
    json;
    constructor(json) { this.json = json; }
    event(payload) { if (this.json)
        process.stdout.write(JSON.stringify(payload) + '\n'); }
    info(line = '') { if (!this.json)
        process.stdout.write(line + '\n'); }
    warn(line) { process.stderr.write(line + '\n'); }
    result(command, exitCode, payload) {
        if (this.json)
            process.stdout.write(JSON.stringify({ type: 'result', command, ok: exitCode === 0, exitCode, ...payload }) + '\n');
    }
    error(command, exitCode, code, message, details) {
        if (this.json)
            process.stdout.write(JSON.stringify({ type: 'error', command: command.length > 0 ? command : 'cli', ok: false, exitCode, error: { code, message, ...(details !== undefined ? { details } : {}) } }) + '\n');
        else
            process.stderr.write('error: ' + message + '\n');
    }
}
function errorMessage(error) { return error instanceof Error ? error.message : String(error); }
function mapError(error) {
    if (error instanceof CliUsageError)
        return { exit: CLI_EXIT.usage, code: 'usage', message: error.message };
    if (error instanceof AutomationError) {
        const exit = error.status === 400 ? CLI_EXIT.usage : error.status === 404 || error.status === 409 || error.status === 403 ? CLI_EXIT.state : CLI_EXIT.internal;
        return { exit, code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) };
    }
    if (error instanceof TeamTemplateError) {
        const exit = error.code === 'invalid' ? CLI_EXIT.usage : error.code === 'io' ? CLI_EXIT.internal : CLI_EXIT.state;
        return { exit, code: error.code, message: error.message };
    }
    if (error instanceof ReportRuntimeError) {
        const exit = error.status === 400 ? CLI_EXIT.usage : error.status === 404 ? CLI_EXIT.state : CLI_EXIT.internal;
        return { exit, code: error.code, message: error.message };
    }
    return { exit: CLI_EXIT.internal, code: 'internal', message: 'internal error: ' + errorMessage(error) };
}
function defaultActor() {
    let name = '';
    try {
        name = userInfo().username;
    }
    catch {
        name = process.env.USERNAME ?? process.env.USER ?? '';
    }
    const cleaned = name.replace(/[^A-Za-z0-9_.:@/-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
    return cleaned.length > 0 ? ('cli:' + cleaned).slice(0, 128) : 'cli';
}
function buildContext(parsed, out, cwd = process.cwd()) {
    const workspaceRaw = optStr(parsed, 'workspace');
    const workspace = workspaceRaw !== undefined ? resolve(cwd, workspaceRaw) : cwd;
    const stateRaw = optStr(parsed, 'stateRoot');
    const stateRoot = stateRaw !== undefined ? resolve(cwd, stateRaw) : join(workspace, '.agent-teams');
    const actorRaw = optStr(parsed, 'actor');
    const actor = actorRaw !== undefined ? actorRaw.trim() : defaultActor();
    if (actor.length === 0)
        throw new CliUsageError('--actor must not be empty');
    const dshRaw = optStr(parsed, 'dshBin');
    return { cwd, workspace, stateRoot, actor, ...(dshRaw !== undefined ? { dshBin: resolve(cwd, dshRaw) } : {}) };
}
function requireWorkspace(ctx) {
    let ok = false;
    try {
        ok = statSync(ctx.workspace).isDirectory();
    }
    catch {
        ok = false;
    }
    if (!ok)
        throw new CliUsageError('workspace does not exist or is not a directory: ' + ctx.workspace);
}
function openEngine(ctx) {
    requireWorkspace(ctx);
    return new AutomationEngine(ctx.stateRoot);
}
function actorOptions(ctx, parsed) {
    const requestId = optStr(parsed, 'requestId');
    return { actor: ctx.actor, ...(requestId !== undefined ? { requestId } : {}) };
}
function iso(ms) { return ms === undefined ? '-' : new Date(ms).toISOString(); }
function oneLine(value, max = 400) {
    let text;
    try {
        text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    }
    catch {
        text = String(value);
    }
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, Math.max(0, max - 3)) + '...' : text;
}
function printRunDetail(run, out) {
    out.info('run ' + run.id + ' status=' + run.status + ' revision=' + String(run.revision) + ' priority=' + String(run.priority) + ' approvalPolicy=' + run.approvalPolicy);
    out.info('  name: ' + run.name);
    if (run.description !== undefined)
        out.info('  description: ' + oneLine(run.description, 500));
    out.info('  created=' + iso(run.createdAt) + ' updated=' + iso(run.updatedAt) + (run.startedAt !== undefined ? ' started=' + iso(run.startedAt) : '') + (run.finishedAt !== undefined ? ' finished=' + iso(run.finishedAt) : ''));
    for (const step of run.steps) {
        let line = '  step ' + step.id + ' status=' + step.status + ' attempt=' + String(step.attemptCount) + '/' + String(step.maxAttempts) + ' action=' + step.action + ' sideEffect=' + String(step.sideEffect);
        if (step.requiresApproval)
            line += ' requiresApproval=true';
        out.info(line);
        if (step.approval !== undefined)
            out.info('    approval: ' + step.approval.approvalId + ' by ' + step.approval.approvedBy + ' at ' + iso(step.approval.approvedAt));
        if (step.error !== undefined)
            out.info('    error: ' + oneLine(step.error, 1200));
        if (step.output !== undefined)
            out.info('    output: ' + oneLine(step.output, 600));
        if (step.status === 'awaiting_approval')
            out.info('    next: dsh-agent-teams approve ' + run.id + ' ' + step.id);
    }
    if (run.status === 'staged')
        out.info('  next: dsh-agent-teams start ' + run.id + ' ; then dsh-agent-teams worker --once');
    else if (run.status === 'queued' || run.status === 'running')
        out.info('  next: dsh-agent-teams worker --once');
    else if (run.status === 'paused')
        out.info('  next: dsh-agent-teams resume ' + run.id + ' ; then dsh-agent-teams worker --once');
    else if (run.status === 'waiting_approval')
        out.info('  next: dsh-agent-teams approve ' + run.id + ' <stepId> ; then dsh-agent-teams worker --once');
    else if (run.status === 'failed') {
        const unknown = run.steps.filter((step) => step.status === 'unknown');
        if (unknown.length > 0)
            out.info('  unresolved external outcome: ' + unknown.map((step) => step.id).join(', ') + ' ; verify the real system, then dsh-agent-teams resolve ' + run.id + ' <stepId> --resolution completed|failed|retry');
    }
}
function printTrigger(trigger, out) {
    let line = 'trigger ' + trigger.id + ' type=' + trigger.type + ' enabled=' + String(trigger.enabled) + ' revision=' + String(trigger.revision) + ' name=' + JSON.stringify(trigger.name);
    if (trigger.schedule !== undefined)
        line += ' intervalMs=' + String(trigger.schedule.intervalMs) + ' nextRunAt=' + iso(trigger.schedule.nextRunAt);
    if (trigger.github !== undefined)
        line += ' event=' + trigger.github.event;
    out.info(line);
}
function printEventLine(event, out) {
    let line = '  #' + String(event.seq) + ' ' + iso(event.at) + ' ' + event.action + ' actor=' + event.actor;
    if (event.runId !== undefined)
        line += ' run=' + event.runId;
    if (event.stepId !== undefined)
        line += ' step=' + event.stepId;
    if (event.triggerId !== undefined)
        line += ' trigger=' + event.triggerId;
    out.info(line);
}
function readJsonInput(target, label) {
    let text;
    try {
        text = target === '-' ? readFileSync(0, 'utf8') : readFileSync(target, 'utf8');
    }
    catch (error) {
        throw new CliUsageError('cannot read ' + label + ' ' + target + ': ' + errorMessage(error));
    }
    try {
        return JSON.parse(text);
    }
    catch (error) {
        throw new CliUsageError('invalid JSON in ' + label + ': ' + errorMessage(error));
    }
}
function parseMerged(global, rest, specs, label) {
    const parsed = parseArgs(rest, specs, label);
    return { options: { ...global.options, ...parsed.options }, positionals: parsed.positionals };
}
function helpResult(out) {
    if (out.json)
        out.result('help', CLI_EXIT.ok, { version: VERSION, help: HELP_TEXT });
    else
        process.stdout.write(HELP_TEXT + '\n');
    return CLI_EXIT.ok;
}
function delay(ms, signal) {
    return new Promise((resolveDelay) => {
        if (signal.aborted) {
            resolveDelay();
            return;
        }
        const onAbort = () => { clearTimeout(timer); resolveDelay(); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolveDelay(); }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
function defaultWorkerId() {
    let host = 'host';
    try {
        host = hostname();
    }
    catch {
        host = 'host';
    }
    const cleaned = (host.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 32) || 'host');
    return ('cli-' + cleaned + '-' + String(process.pid)).slice(0, 128);
}
const DEFAULT_RUN_MAX_STEPS = 1000;
const DEFAULT_WORKER_MAX_STEPS = 100;
const DEFAULT_RUN_TIMEOUT_MS = 1_800_000;
const MAX_RUN_TIMEOUT_MS = 86_400_000;
async function executeLoop(options) {
    const engine = options.engine;
    const out = options.out;
    const mode = options.mode;
    const targetRunId = mode === 'run' ? options.runId : undefined;
    if (mode === 'run' && targetRunId === undefined)
        throw new Error('run mode requires a runId');
    const controller = new AbortController();
    const signal = controller.signal;
    let receivedSignal = null;
    let overallTimedOut = false;
    let externalCancel = false;
    let leaseLost = false;
    let leaseEventEmitted = false;
    let inFlightRunId;
    let tickCalls = 0;
    let cycles = 0;
    let processed = 0;
    const errors = [];
    let errorsTruncated = false;
    const recoveredSteps = [];
    const schedulesCreated = [];
    const pushError = (entry) => {
        if (errors.length >= 100) {
            errorsTruncated = true;
            return;
        }
        errors.push({ runId: entry.runId, stepId: entry.stepId, code: entry.code, message: entry.message });
    };
    const cancelTarget = (reason) => {
        if (targetRunId === undefined)
            return;
        try {
            const current = engine.getRun(targetRunId);
            if (current.status === 'cancelled' || current.status === 'completed' || current.status === 'failed')
                return;
            engine.cancelRun(targetRunId, { expectedRevision: current.revision, reason, actor: options.actor });
        }
        catch { /* best-effort cleanup while handling a terminal signal */ }
    };
    const onSignal = (sig) => {
        if (receivedSignal !== null)
            return;
        receivedSignal = sig;
        if (mode === 'run')
            cancelTarget('cancelled by signal ' + sig);
        if (!signal.aborted)
            controller.abort(sig);
    };
    const onSigint = () => { onSignal('SIGINT'); };
    const onSigterm = () => { onSignal('SIGTERM'); };
    let overallTimer;
    const baseExecutor = createCliExecutor({ workspace: options.workspace, signal, ...(options.dshBin !== undefined ? { dshBin: options.dshBin } : {}) });
    const effectiveLeaseMs = options.leaseMs ?? engine.snapshot({ includeSteps: false }).config.defaultLeaseMs;
    const heartbeatMs = Math.max(250, Math.floor(effectiveLeaseMs / 3));
    // tick() never heartbeats while awaiting the executor; keep long steps leased here.
    const wrapped = async (context) => {
        out.event({ type: 'step.started', at: new Date().toISOString(), runId: context.runId, runName: context.runName, stepId: context.stepId, title: context.step.title, action: context.step.action, attempt: context.attempt, sideEffect: context.step.sideEffect });
        const beat = () => {
            try {
                engine.heartbeat(context.dispatchToken, options.workerId, options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {});
            }
            catch (error) {
                if (error instanceof AutomationError && (error.code === 'lease_lost' || error.code === 'lease_expired')) {
                    leaseLost = true;
                    if (!leaseEventEmitted) {
                        leaseEventEmitted = true;
                        out.event({ type: 'lease.lost', runId: context.runId, stepId: context.stepId, message: error.message });
                    }
                    if (!signal.aborted)
                        controller.abort('lease lost');
                }
            }
        };
        const beatTimer = setInterval(beat, heartbeatMs);
        inFlightRunId = context.runId;
        try {
            return await baseExecutor(context);
        }
        finally {
            clearInterval(beatTimer);
            inFlightRunId = undefined;
        }
    };
    try {
        process.on('SIGINT', onSigint);
        process.on('SIGTERM', onSigterm);
        if (mode === 'run' && options.timeoutMs > 0) {
            overallTimer = setTimeout(() => { overallTimedOut = true; if (!signal.aborted)
                controller.abort('timeout'); }, options.timeoutMs);
        }
        let firstTarget = true;
        while (true) {
            if (signal.aborted)
                break;
            if (mode === 'worker' && cycles >= options.targetCycles)
                break;
            if (mode === 'run' && targetRunId !== undefined) {
                const current = engine.getRun(targetRunId);
                if (current.status === 'cancelling' || current.status === 'cancelled')
                    externalCancel = true;
                if (current.status !== 'queued' && current.status !== 'running')
                    break;
                if (current.steps.some((step) => step.status === 'running')) {
                    await delay(150, signal);
                    continue;
                }
                // Approval-gated steps are not claimable, but one tick is still needed to activate
                // the queued run and reconcile it to waiting_approval (or another truthful state).
                if (current.status === 'queued') {
                    const queue = engine.snapshot({ includeSteps: false }).queue;
                    if (queue[0] !== targetRunId) {
                        // Another actor inserted a higher-priority run at the front before our target was activated.
                        try {
                            engine.reorderRun(targetRunId, { expectedRevision: current.revision, position: 0 }, { actor: options.actor });
                        }
                        catch { /* re-evaluate on the next loop */ }
                        await delay(25, signal);
                        continue;
                    }
                }
                void firstTarget;
                firstTarget = false;
            }
            let cycleProcessed = 0;
            while (true) {
                if (signal.aborted)
                    break;
                if (cycleProcessed >= options.maxSteps)
                    break;
                if (mode === 'run' && targetRunId !== undefined) {
                    const current = engine.getRun(targetRunId);
                    if (current.status !== 'queued' && current.status !== 'running')
                        break;
                    if (current.steps.some((step) => step.status === 'running')) {
                        await delay(150, signal);
                        continue;
                    }
                    // A tick with no claimable step still reconciles run status; the processed==0
                    // break below then ends the cycle without busy-looping.
                }
                const monitor = mode === 'run' && targetRunId !== undefined ? setInterval(() => {
                    try {
                        const status = engine.getRun(targetRunId).status;
                        if ((status === 'cancelling' || status === 'cancelled') && inFlightRunId === targetRunId && !signal.aborted) {
                            externalCancel = true;
                            controller.abort('cancelled');
                        }
                    }
                    catch { /* transient state read failure */ }
                }, 150) : undefined;
                let tick;
                try {
                    tick = await engine.tick(options.workerId, {
                        executor: wrapped, maxSteps: 1, processTriggers: options.processTriggers, actor: options.actor,
                        ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
                    });
                }
                finally {
                    if (monitor !== undefined)
                        clearInterval(monitor);
                }
                tickCalls += 1;
                for (const id of tick.schedulesCreated)
                    schedulesCreated.push(id);
                for (const recovered of tick.recoveredSteps)
                    recoveredSteps.push(recovered);
                if (tick.schedulesCreated.length > 0) {
                    out.event({ type: 'schedule.runs_created', runIds: tick.schedulesCreated });
                    if (!out.json)
                        out.info('  schedules created: ' + tick.schedulesCreated.join(', '));
                }
                if (tick.recoveredSteps.length > 0) {
                    out.event({ type: 'steps.recovered', steps: tick.recoveredSteps });
                    if (!out.json)
                        for (const recovered of tick.recoveredSteps)
                            out.info('  recovered: ' + recovered.runId + '/' + recovered.stepId + ' -> ' + recovered.status);
                }
                for (const entry of tick.errors) {
                    pushError(entry);
                    out.event({ type: 'tick.error', ...entry });
                    if (!out.json)
                        out.info('  error [' + entry.code + '] ' + (entry.runId.length > 0 ? 'run=' + entry.runId + ' ' : '') + (entry.stepId.length > 0 ? 'step=' + entry.stepId + ' ' : '') + entry.message);
                }
                for (const entry of tick.processed) {
                    cycleProcessed += 1;
                    processed += 1;
                    let errorText;
                    let exitCode;
                    try {
                        const fresh = engine.getRun(entry.runId);
                        const step = fresh.steps.find((candidate) => candidate.id === entry.stepId);
                        errorText = step?.error;
                        const output = step?.output;
                        if (output !== undefined && output !== null && typeof output === 'object' && !Array.isArray(output)) {
                            const code = output.exitCode;
                            if (typeof code === 'number')
                                exitCode = code;
                        }
                    }
                    catch { /* the run may have been pruned by another actor */ }
                    out.event({ type: 'step.finished', at: new Date().toISOString(), runId: entry.runId, stepId: entry.stepId, attempt: entry.attempt, status: entry.status, ...(exitCode !== undefined ? { exitCode } : {}), ...(errorText !== undefined ? { error: errorText } : {}) });
                    if (!out.json)
                        out.info('  step ' + entry.stepId + ' ' + entry.status + ' (run ' + entry.runId + ', attempt ' + String(entry.attempt) + ')' + (errorText !== undefined && entry.status !== 'completed' ? ': ' + oneLine(errorText, 400) : ''));
                }
                if (signal.aborted)
                    break;
                if (tick.processed.length === 0)
                    break;
            }
            cycles += 1;
            if (mode === 'run')
                break;
            if (signal.aborted)
                break;
            if (cycleProcessed === 0 && cycles < options.targetCycles)
                await delay(options.intervalMs, signal);
        }
    }
    finally {
        if (overallTimer !== undefined)
            clearTimeout(overallTimer);
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
    }
    if (mode === 'run' && targetRunId !== undefined) {
        const finalRun = engine.getRun(targetRunId);
        let exitCode;
        if (receivedSignal === 'SIGINT')
            exitCode = CLI_EXIT.sigint;
        else if (receivedSignal === 'SIGTERM')
            exitCode = CLI_EXIT.sigterm;
        else if (leaseLost)
            exitCode = CLI_EXIT.state;
        else if (finalRun.status === 'completed')
            exitCode = errors.length > 0 || errorsTruncated ? CLI_EXIT.failed : CLI_EXIT.ok;
        else if (finalRun.status === 'failed' || finalRun.status === 'cancelled')
            exitCode = CLI_EXIT.failed;
        else
            exitCode = CLI_EXIT.incomplete;
        return { exitCode, tickCalls, cycles, processed, errors, errorsTruncated, recoveredSteps, schedulesCreated, timedOut: overallTimedOut, cancelled: externalCancel, signal: receivedSignal, leaseLost, finalRun };
    }
    let exitCode = CLI_EXIT.ok;
    if (receivedSignal === 'SIGINT')
        exitCode = CLI_EXIT.sigint;
    else if (receivedSignal === 'SIGTERM')
        exitCode = CLI_EXIT.sigterm;
    else if (leaseLost)
        exitCode = CLI_EXIT.state;
    else if (errors.length > 0 || errorsTruncated)
        exitCode = CLI_EXIT.failed;
    return { exitCode, tickCalls, cycles, processed, errors, errorsTruncated, recoveredSteps, schedulesCreated, timedOut: overallTimedOut, cancelled: externalCancel, signal: receivedSignal, leaseLost };
}
function printLoopErrors(outcome, out) {
    if (outcome.errors.length === 0 && !outcome.errorsTruncated)
        return;
    out.info('  tick errors (' + String(outcome.errors.length) + (outcome.errorsTruncated ? '+' : '') + '):');
    for (const entry of outcome.errors)
        out.info('    [' + entry.code + '] ' + (entry.runId.length > 0 ? 'run=' + entry.runId + ' ' : '') + (entry.stepId.length > 0 ? 'step=' + entry.stepId + ' ' : '') + entry.message);
}
export { CliUsageError, buildContext, readJsonInput, parseMerged, specsFor, optStr, optInt, optBool, actorOptions, openEngine, helpResult, printRunDetail, printTrigger, printEventLine, printLoopErrors, defaultWorkerId, executeLoop, MAX_SAFE, MAX_RUN_TIMEOUT_MS, DEFAULT_RUN_MAX_STEPS, DEFAULT_WORKER_MAX_STEPS, DEFAULT_RUN_TIMEOUT_MS, CliOutput };
import { handleRun, handleStage, handleStatus, handleApprove, handleResolve, handleStart, handlePause, handleResume, handleCancel, handleQueue } from "./cli-commands.js";
import { handleSchedule } from "./cli-schedule.js";
import { handleReport, handleTemplate, handleWorker } from "./cli-admin.js";
async function dispatch(command, rest, global, out, state) {
    switch (command) {
        case 'help':
            state.label = 'help';
            return helpResult(out);
        case 'version':
            state.label = 'version';
            if (optBool(parseArgs(rest, JSON_FLAG, 'version'), 'help'))
                return helpResult(out);
            out.result('version', CLI_EXIT.ok, { version: VERSION });
            if (!out.json)
                process.stdout.write(VERSION + '\n');
            return CLI_EXIT.ok;
        case 'run': return handleRun(global, rest, out, state);
        case 'stage': return handleStage(global, rest, out, state);
        case 'status': return handleStatus(global, rest, out, state);
        case 'approve': return handleApprove(global, rest, out, state);
        case 'resolve': return handleResolve(global, rest, out, state);
        case 'start': return handleStart(global, rest, out, state);
        case 'pause': return handlePause(global, rest, out, state);
        case 'resume': return handleResume(global, rest, out, state);
        case 'cancel': return handleCancel(global, rest, out, state);
        case 'queue': return handleQueue(global, rest, out, state);
        case 'schedule': return handleSchedule(global, rest, out, state);
        case 'report': return handleReport(global, rest, out, state);
        case 'template': return handleTemplate(global, rest, out, state);
        case 'worker': return handleWorker(global, rest, out, state);
        default: throw new CliUsageError('unknown command: ' + command + ' (run dsh-agent-teams help for usage)');
    }
}
export async function main(argv = process.argv.slice(2)) {
    const out = new CliOutput(argv.includes('--json'));
    const state = { label: '' };
    try {
        const split = splitCommand(argv);
        if (split.command === '')
            return helpResult(out);
        if (split.global.options.help === true && split.command !== 'help' && split.command !== 'version')
            return helpResult(out);
        state.label = split.command;
        return await dispatch(split.command, split.rest, split.global, out, state);
    }
    catch (error) {
        const mapped = mapError(error);
        out.error(state.label, mapped.exit, mapped.code, mapped.message, mapped.details);
        return mapped.exit;
    }
}
export async function runCliEntry(argv = process.argv.slice(2)) {
    process.exitCode = await main(argv);
}
function isMainModule() {
    const entry = process.argv[1];
    if (entry === undefined)
        return false;
    try {
        return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return resolve(entry) === resolve(fileURLToPath(import.meta.url));
    }
}
if (isMainModule()) {
    runCliEntry().catch((error) => { process.stderr.write('fatal: ' + errorMessage(error) + '\n'); process.exitCode = CLI_EXIT.internal; });
}
