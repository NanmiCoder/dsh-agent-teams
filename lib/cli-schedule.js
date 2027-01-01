import { AutomationError } from "./automation.js";
import { CLI_EXIT, CliUsageError, buildContext, readJsonInput, parseMerged, specsFor, optInt, optBool, actorOptions, openEngine, helpResult, printTrigger, } from "./cli.js";
import { credentialReferenceProblem } from "./cli-executor.js";
const REVISION_FLAG = { type: 'int', key: 'revision', min: 0, max: Number.MAX_SAFE_INTEGER };
const SCHEDULE_ID_FLAGS = { revision: REVISION_FLAG, 'request-id': { type: 'string', key: 'requestId' } };
export async function handleSchedule(global, rest, out, state) {
    const sub = rest[0];
    if (sub === undefined)
        throw new CliUsageError('usage: dsh-agent-teams schedule list|save|delete|fire|enable|disable|tick ...');
    if (sub === '--help' || sub === '-h')
        return helpResult(out);
    state.label = 'schedule ' + sub;
    const subRest = rest.slice(1);
    if (sub === 'save') {
        const parsed = parseMerged(global, subRest, specsFor(SCHEDULE_ID_FLAGS), 'schedule save');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        if (parsed.positionals.length !== 1)
            throw new CliUsageError('usage: dsh-agent-teams schedule save <trigger.json|-> [--revision N]');
        const ctx = buildContext(parsed, out);
        const raw = readJsonInput(parsed.positionals[0], 'trigger');
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            throw new CliUsageError('trigger must be a JSON object');
        const rawObject = raw;
        const credentialProblem = credentialReferenceProblem(rawObject, 'trigger');
        if (credentialProblem !== undefined)
            throw new CliUsageError(credentialProblem);
        const engine = openEngine(ctx);
        try {
            let expectedRevision = optInt(parsed, 'revision');
            if (expectedRevision === undefined && typeof rawObject.id === 'string' && rawObject.id.length > 0) {
                try {
                    expectedRevision = engine.getTrigger(rawObject.id).revision;
                }
                catch (error) {
                    if (error instanceof AutomationError && error.code === 'not_found')
                        expectedRevision = 0;
                    else
                        throw error;
                }
            }
            const saved = engine.saveTrigger(rawObject, { ...actorOptions(ctx, parsed), ...(expectedRevision !== undefined ? { expectedRevision } : {}) });
            const { replayed, created, ...trigger } = saved;
            out.result('schedule save', CLI_EXIT.ok, { trigger, created, replayed });
            if (!out.json) {
                out.info('trigger ' + trigger.id + ' ' + (created ? 'created' : 'updated'));
                printTrigger(trigger, out);
            }
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    if (sub === 'list') {
        const parsed = parseMerged(global, subRest, specsFor({}), 'schedule list');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        if (parsed.positionals.length !== 0)
            throw new CliUsageError('usage: dsh-agent-teams schedule list');
        const ctx = buildContext(parsed, out);
        const engine = openEngine(ctx);
        try {
            const triggers = engine.listTriggers();
            out.result('schedule list', CLI_EXIT.ok, { triggers });
            if (!out.json) {
                if (triggers.length === 0)
                    out.info('no triggers');
                for (const trigger of triggers)
                    printTrigger(trigger, out);
            }
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    if (sub === 'tick') {
        const parsed = parseMerged(global, subRest, specsFor({ max: { type: 'int', key: 'max', min: 1, max: 10_000 } }), 'schedule tick');
        if (optBool(parsed, 'help'))
            return helpResult(out);
        if (parsed.positionals.length !== 0)
            throw new CliUsageError('usage: dsh-agent-teams schedule tick [--max N]');
        const ctx = buildContext(parsed, out);
        const max = optInt(parsed, 'max');
        const engine = openEngine(ctx);
        try {
            const result = engine.materializeDueSchedules({ actor: ctx.actor, ...(max !== undefined ? { max } : {}) });
            out.result('schedule tick', CLI_EXIT.ok, { ...result });
            if (!out.json) {
                out.info('schedules materialized: createdRuns=' + String(result.createdRunIds.length) + ' processed=' + String(result.processed.length) + ' skippedOccurrences=' + String(result.skippedOccurrences.length));
                for (const id of result.createdRunIds)
                    out.info('  created run ' + id + ' (next: dsh-agent-teams worker --once)');
            }
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    if (sub === 'delete' || sub === 'fire' || sub === 'enable' || sub === 'disable') {
        const parsed = parseMerged(global, subRest, specsFor(SCHEDULE_ID_FLAGS), 'schedule ' + sub);
        if (optBool(parsed, 'help'))
            return helpResult(out);
        if (parsed.positionals.length !== 1)
            throw new CliUsageError('usage: dsh-agent-teams schedule ' + sub + ' <triggerId> [--revision N]');
        const ctx = buildContext(parsed, out);
        const triggerId = parsed.positionals[0];
        const engine = openEngine(ctx);
        try {
            if (sub === 'delete') {
                const revision = optInt(parsed, 'revision') ?? engine.getTrigger(triggerId).revision;
                const result = engine.deleteTrigger(triggerId, { expectedRevision: revision }, actorOptions(ctx, parsed));
                out.result('schedule delete', CLI_EXIT.ok, { ...result });
                if (!out.json)
                    out.info('trigger ' + triggerId + ' deleted');
                return CLI_EXIT.ok;
            }
            if (sub === 'fire') {
                const revision = optInt(parsed, 'revision');
                const fired = engine.fireTrigger(triggerId, { ...actorOptions(ctx, parsed), ...(revision !== undefined ? { expectedRevision: revision } : {}) });
                const { replayed, ...run } = fired;
                out.result('schedule fire', CLI_EXIT.ok, { run, replayed });
                if (!out.json) {
                    out.info('trigger ' + triggerId + ' fired: run ' + run.id + ' ' + run.status + ' revision=' + String(run.revision) + (replayed ? ' (replayed)' : ''));
                    out.info('  next: dsh-agent-teams worker --once');
                }
                return CLI_EXIT.ok;
            }
            const existing = engine.getTrigger(triggerId);
            const revision = optInt(parsed, 'revision') ?? existing.revision;
            const enabled = sub === 'enable';
            // getTrigger returns the normalized/runtime view. Save accepts only the template shape,
            // so rebuild it explicitly instead of echoing runtime step fields back into the store.
            const sourceRun = existing.run;
            const template = {
                name: sourceRun.name,
                ...(sourceRun.description !== undefined ? { description: sourceRun.description } : {}),
                ...(sourceRun.teamId !== undefined ? { teamId: sourceRun.teamId } : {}),
                priority: sourceRun.priority,
                approvalPolicy: sourceRun.approvalPolicy,
                steps: sourceRun.steps.map((step) => ({
                    id: step.id, title: step.title, action: step.action, input: step.input, dependsOn: [...step.dependsOn],
                    sideEffect: step.sideEffect, requiresApproval: step.requiresApproval, maxAttempts: step.maxAttempts,
                })),
            };
            const raw = {
                id: existing.id, name: existing.name, type: existing.type, enabled, run: template,
                ...(existing.description !== undefined ? { description: existing.description } : {}),
                ...(existing.type === 'schedule' && existing.schedule !== undefined ? { intervalMs: existing.schedule.intervalMs } : {}),
                ...(existing.type === 'github' && existing.github !== undefined ? { github: existing.github } : {}),
            };
            const existingCredentialProblem = credentialReferenceProblem(raw, 'trigger');
            if (existingCredentialProblem !== undefined)
                throw new CliUsageError(existingCredentialProblem);
            const saved = engine.saveTrigger(raw, { ...actorOptions(ctx, parsed), expectedRevision: revision });
            const { replayed, created, ...trigger } = saved;
            const view = trigger;
            out.result('schedule ' + sub, CLI_EXIT.ok, { trigger: view, replayed, created });
            if (!out.json)
                out.info('trigger ' + view.id + ' ' + (view.enabled ? 'enabled' : 'disabled') + ' revision=' + String(view.revision));
            return CLI_EXIT.ok;
        }
        finally {
            engine.close();
        }
    }
    throw new CliUsageError('unknown schedule subcommand: ' + sub + ' (expected list, save, delete, fire, enable, disable or tick)');
}
