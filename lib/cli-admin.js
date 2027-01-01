import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildRecordedRunReport, renderReport, REPORT_FORMATS } from "./report-runtime.js";
import { exportTemplatePackage, importTemplatePackage, listTemplates, resolveTemplateStorePath, TEMPLATE_IMPORT_COLLISION_MODES, } from "./team-templates.js";
import { CLI_EXIT, CliUsageError, buildContext, readJsonInput, parseMerged, specsFor, optStr, optInt, optBool, openEngine, helpResult, printLoopErrors, defaultWorkerId, executeLoop, } from "./cli.js";
const REPORT_FLAGS = {
    format: { type: 'string', key: 'format', choices: REPORT_FORMATS },
    out: { type: 'string', key: 'out' },
};
function writeOutputFile(target, content, label) {
    try {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
    }
    catch (error) {
        throw new Error('cannot write ' + label + ' to ' + target + ': ' + (error instanceof Error ? error.message : String(error)));
    }
}
export async function handleReport(global, rest, out, state) {
    const sub = rest[0];
    if (sub === undefined)
        throw new CliUsageError('usage: dsh-agent-teams report export <teamId> [--format markdown|json|view|export] [--out FILE]');
    if (sub === '--help' || sub === '-h')
        return helpResult(out);
    if (sub !== 'export')
        throw new CliUsageError('unknown report subcommand: ' + sub + ' (expected export)');
    const parsed = parseMerged(global, rest.slice(1), specsFor(REPORT_FLAGS), 'report export');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'report export';
    if (parsed.positionals.length !== 1)
        throw new CliUsageError('usage: dsh-agent-teams report export <teamId> [--format markdown|json|view|export] [--out FILE]');
    const teamId = parsed.positionals[0];
    const ctx = buildContext(parsed, out);
    const format = (optStr(parsed, 'format') ?? 'markdown');
    const outArg = optStr(parsed, 'out');
    const recorded = await buildRecordedRunReport(ctx.stateRoot, teamId);
    const rendered = renderReport(recorded.report, format);
    let content;
    let digest = rendered.digest;
    if (format === 'json') {
        content = recorded.serialized;
        digest = recorded.digest;
    }
    else if (format === 'view')
        content = JSON.stringify(rendered.view, null, 2) + '\n';
    else if (format === 'markdown')
        content = rendered.markdown ?? '';
    else {
        if (rendered.exports === undefined)
            throw new Error('report rendering returned no export bundle');
        content = rendered.exports.json;
        digest = rendered.exports.digest;
    }
    const pdf = rendered.pdf;
    if (outArg !== undefined && outArg !== '-') {
        const target = resolve(ctx.cwd, outArg);
        writeOutputFile(target, content, 'report');
        const bytes = Buffer.byteLength(content, 'utf8');
        out.result('report export', CLI_EXIT.ok, { teamId, format, out: target, bytes, digest, lifecycleState: recorded.lifecycleState, pdf });
        if (!out.json)
            out.info('report ' + teamId + ' exported format=' + format + ' bytes=' + String(bytes) + ' digest=' + digest.algorithm + ':' + digest.value + ' -> ' + target);
        return CLI_EXIT.ok;
    }
    if (out.json) {
        out.result('report export', CLI_EXIT.ok, { teamId, format, content, digest, lifecycleState: recorded.lifecycleState, pdf });
        return CLI_EXIT.ok;
    }
    process.stdout.write(content.endsWith('\n') ? content : content + '\n');
    return CLI_EXIT.ok;
}
const TEMPLATE_LIST_FLAGS = { store: { type: 'string', key: 'store' } };
const TEMPLATE_EXPORT_FLAGS = { store: { type: 'string', key: 'store' }, out: { type: 'string', key: 'out' } };
const TEMPLATE_IMPORT_FLAGS = {
    store: { type: 'string', key: 'store' }, 'on-collision': { type: 'string', key: 'onCollision', choices: TEMPLATE_IMPORT_COLLISION_MODES },
    name: { type: 'string', key: 'name' }, id: { type: 'string', key: 'id' },
};
export async function handleTemplate(global, rest, out, state) {
    const sub = rest[0];
    if (sub === undefined)
        throw new CliUsageError('usage: dsh-agent-teams template list|export|import ...');
    if (sub === '--help' || sub === '-h')
        return helpResult(out);
    const subRest = rest.slice(1);
    if (sub === 'list') {
        const parsed = parseMerged(global, subRest, specsFor(TEMPLATE_LIST_FLAGS), 'template list');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        state.label = 'template list';
        if (parsed.positionals.length !== 0)
            throw new CliUsageError('usage: dsh-agent-teams template list [--store FILE]');
        const ctx = buildContext(parsed, out);
        const storeRaw = optStr(parsed, 'store');
        const storePath = storeRaw !== undefined ? resolve(ctx.cwd, storeRaw) : undefined;
        const templates = await listTemplates(storePath !== undefined ? { path: storePath } : {});
        out.result('template list', CLI_EXIT.ok, { store: resolveTemplateStorePath(storePath), templates });
        if (!out.json) {
            if (templates.length === 0)
                out.info('no templates in ' + resolveTemplateStorePath(storePath));
            for (const template of templates)
                out.info('template ' + template.id + ' v' + String(template.version) + (template.builtin ? ' builtin' : ' custom') + (template.readOnly ? ' readOnly' : '') + ' name=' + JSON.stringify(template.name));
        }
        return CLI_EXIT.ok;
    }
    if (sub === 'export') {
        const parsed = parseMerged(global, subRest, specsFor(TEMPLATE_EXPORT_FLAGS), 'template export');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        state.label = 'template export';
        if (parsed.positionals.length !== 1)
            throw new CliUsageError('usage: dsh-agent-teams template export <templateId> [--out FILE] [--store FILE]');
        const ctx = buildContext(parsed, out);
        const templateId = parsed.positionals[0];
        const storeRaw = optStr(parsed, 'store');
        const storePath = storeRaw !== undefined ? resolve(ctx.cwd, storeRaw) : undefined;
        const pkg = await exportTemplatePackage(templateId, storePath !== undefined ? { path: storePath } : {});
        const content = JSON.stringify(pkg, null, 2) + '\n';
        const outArg = optStr(parsed, 'out');
        const summary = { id: pkg.template.id, version: pkg.template.version, redaction: pkg.redaction, warnings: pkg.warnings };
        if (outArg !== undefined && outArg !== '-') {
            const target = resolve(ctx.cwd, outArg);
            writeOutputFile(target, content, 'template package');
            const bytes = Buffer.byteLength(content, 'utf8');
            out.result('template export', CLI_EXIT.ok, { ...summary, out: target, bytes });
            if (!out.json) {
                out.info('template ' + pkg.template.id + ' exported kind=' + pkg.kind + ' packageVersion=' + String(pkg.packageVersion) + ' bytes=' + String(bytes) + ' -> ' + target);
                if (pkg.redaction.applied)
                    out.info('  redaction applied to: ' + pkg.redaction.fields.join(', '));
                for (const warning of pkg.warnings)
                    out.info('  warning [' + warning.code + ']: ' + warning.message);
            }
            return CLI_EXIT.ok;
        }
        if (out.json) {
            out.result('template export', CLI_EXIT.ok, { ...summary, package: pkg });
            return CLI_EXIT.ok;
        }
        process.stdout.write(content);
        return CLI_EXIT.ok;
    }
    if (sub === 'import') {
        const parsed = parseMerged(global, subRest, specsFor(TEMPLATE_IMPORT_FLAGS), 'template import');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        state.label = 'template import';
        if (parsed.positionals.length !== 1)
            throw new CliUsageError('usage: dsh-agent-teams template import <package.json|-> [--on-collision error|rename|overwrite|skip] [--name N] [--id ID] [--store FILE]');
        const ctx = buildContext(parsed, out);
        const value = readJsonInput(parsed.positionals[0], 'template package');
        const storeRaw = optStr(parsed, 'store');
        const storePath = storeRaw !== undefined ? resolve(ctx.cwd, storeRaw) : undefined;
        const onCollision = optStr(parsed, 'onCollision');
        const name = optStr(parsed, 'name');
        const id = optStr(parsed, 'id');
        const result = await importTemplatePackage(value, {
            ...(storePath !== undefined ? { path: storePath } : {}),
            ...(onCollision !== undefined ? { onCollision: onCollision } : {}),
            ...(name !== undefined ? { name } : {}), ...(id !== undefined ? { id } : {}),
        });
        out.result('template import', CLI_EXIT.ok, {
            action: result.action, collision: result.collision, template: result.template, ...(result.renamedFrom !== undefined ? { renamedFrom: result.renamedFrom } : {}),
            warnings: result.warnings, store: resolveTemplateStorePath(storePath),
        });
        if (!out.json) {
            out.info('template ' + result.template.id + ' ' + result.action + ' name=' + JSON.stringify(result.template.name) + ' version=' + String(result.template.version) + ' collision=' + String(result.collision));
            if (result.renamedFrom !== undefined)
                out.info('  renamed from ' + result.renamedFrom.id + ' (' + result.renamedFrom.name + ')');
            for (const warning of result.warnings)
                out.info('  warning: ' + warning);
        }
        return CLI_EXIT.ok;
    }
    throw new CliUsageError('unknown template subcommand: ' + sub + ' (expected list, export or import)');
}
const WORKER_FLAGS = {
    once: { type: 'bool', key: 'once' },
    ticks: { type: 'int', key: 'ticks', min: 1, max: 10_000_000 },
    follow: { type: 'bool', key: 'follow' },
    'interval-ms': { type: 'int', key: 'intervalMs', min: 100, max: 3_600_000 },
    'max-steps': { type: 'int', key: 'maxSteps', min: 1, max: 100_000 },
    'lease-ms': { type: 'int', key: 'leaseMs', min: 1000, max: 3_600_000 },
    'worker-id': { type: 'string', key: 'workerId' },
    'no-triggers': { type: 'bool', key: 'noTriggers' },
};
function workerIdOption(parsed) {
    const raw = optStr(parsed, 'workerId');
    if (raw === undefined)
        return defaultWorkerId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw))
        throw new CliUsageError('--worker-id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
    return raw;
}
export async function handleWorker(global, rest, out, state) {
    const parsed = parseMerged(global, rest, specsFor(WORKER_FLAGS), 'worker');
    if (optBool(parsed, 'help'))
        return helpResult(out);
    state.label = 'worker';
    if (parsed.positionals.length !== 0)
        throw new CliUsageError('usage: dsh-agent-teams worker [--once | --ticks N | --follow] [--interval-ms N] [--max-steps N] [--lease-ms N]');
    const once = optBool(parsed, 'once');
    const follow = optBool(parsed, 'follow');
    const ticks = optInt(parsed, 'ticks');
    if (once && (follow || ticks !== undefined))
        throw new CliUsageError('--once cannot be combined with --follow or --ticks');
    if (follow && ticks !== undefined)
        throw new CliUsageError('--follow cannot be combined with --ticks');
    const targetCycles = follow ? Number.POSITIVE_INFINITY : ticks !== undefined ? ticks : 1;
    const modeLabel = follow ? 'follow' : ticks !== undefined ? 'ticks' : 'once';
    const intervalMs = optInt(parsed, 'intervalMs') ?? 1000;
    const maxSteps = optInt(parsed, 'maxSteps') ?? 100;
    const leaseMs = optInt(parsed, 'leaseMs');
    const workerId = workerIdOption(parsed);
    const ctx = buildContext(parsed, out);
    const engine = openEngine(ctx);
    try {
        out.event({ type: 'worker.started', at: new Date().toISOString(), workerId, pid: process.pid, mode: modeLabel, cycles: Number.isFinite(targetCycles) ? targetCycles : null, intervalMs, maxSteps, ...(leaseMs !== undefined ? { leaseMs } : {}) });
        if (!out.json && follow)
            out.info('worker ' + workerId + ' following (intervalMs=' + String(intervalMs) + ', pid=' + String(process.pid) + '); press Ctrl+C to stop');
        const outcome = await executeLoop({
            engine, out, workspace: ctx.workspace, actor: ctx.actor, workerId, mode: 'worker', maxSteps, ...(leaseMs !== undefined ? { leaseMs } : {}), intervalMs, targetCycles, follow,
            timeoutMs: 0, processTriggers: !optBool(parsed, 'noTriggers'), ...(ctx.dshBin !== undefined ? { dshBin: ctx.dshBin } : {}),
        });
        out.event({ type: 'worker.finished', at: new Date().toISOString(), workerId, exitCode: outcome.exitCode, cycles: outcome.cycles, processed: outcome.processed, errors: outcome.errors.length, signal: outcome.signal, interrupted: outcome.signal !== null });
        if (!out.json) {
            out.info('worker ' + workerId + ' finished: cycles=' + String(outcome.cycles) + ' steps=' + String(outcome.processed) + ' errors=' + String(outcome.errors.length) + ' recovered=' + String(outcome.recoveredSteps.length) + ' schedulesCreated=' + String(outcome.schedulesCreated.length));
            printLoopErrors(outcome, out);
            if (outcome.signal !== null)
                out.info('stopped by ' + outcome.signal + ': durable runs were left as recorded and were not cancelled');
            if (outcome.leaseLost)
                out.info('lease lost: this worker stopped owning an in-flight step');
            if (outcome.timedOut)
                out.info('internal timeout flag set');
        }
        out.result('worker', outcome.exitCode, {
            workerId, cycles: outcome.cycles, ticks: outcome.tickCalls, processed: outcome.processed, errors: outcome.errors,
            ...(outcome.errorsTruncated ? { errorsTruncated: true } : {}), recoveredSteps: outcome.recoveredSteps, schedulesCreated: outcome.schedulesCreated,
            interrupted: outcome.signal !== null, signal: outcome.signal, leaseLost: outcome.leaseLost,
        });
        return outcome.exitCode;
    }
    finally {
        engine.close();
    }
}
