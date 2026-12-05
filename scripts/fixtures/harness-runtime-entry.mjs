import { executeTool } from './fixture-tools.mjs';
/** Published CLI + Loader entry benchmark. Only the LLM is deterministic.
 * Tests transport and business behavior; it does not measure model intent accuracy.
 */
import assert from 'node:assert/strict';
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
export const name = 'runtime-lab-progressive-entry';
export const inject = ['agents', 'sessions', 'commands', 'systemPrompt', 'tools'];
export function apply(ctx) {
    void (async () => {
        await ctx.get('loader').await();
        const trace = () => readFileSync(process.env.LAB_TRACE, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
        const create = async label => {
            const cwd = join(process.cwd(), label);
            mkdirSync(cwd, { recursive: true });
            const handle = await ctx.agents.create({ sessionId: 'session-' + randomUUID(), meta: { cwd }, agentOptions: { provider: 'runtime-lab', model: 'fixture-model' } });
            ctx.effect(() => () => handle.dispose());
            await handle.agent.whenIdle();
            return { agent: handle.agent, cwd };
        };
        const send = async (agent, text) => {
            agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
            await agent.whenIdle();
        };
        if (process.env.LAB_SCENARIO === 'auto-approval') {
            for (const [label, input] of [
                ['natural', 'Compare a shared calendar and a rotating checklist for a weekly handoff, and have the recommendation independently checked.'],
                ['command', '/agent-teams plan this task'],
            ]) {
                const { agent } = await create(label);
                if (label === 'command') {
                    const execution = await ctx.commands.execute(agent, input, [], new AbortController().signal);
                    assert.equal(execution?.result.kind, 'success');
                } else await send(agent, input);
                const events = () => trace().filter(x => x.sessionId === agent.id);
                // Status can kick the scheduler: wait for the real member report before inspecting.
                const deadline = Date.now() + 20000;
                while (!events().some(x => x.event === 'response' && x.text === 'AUTO_ENTRY_REPORTED')) {
                    assert.ok(Date.now() < deadline, label + ': no automatic member report');
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                await agent.whenIdle();
                const requests = events().filter(x => x.event === 'request' && !x.purpose);
                assert.ok(requests.some(x => x.called.includes('agent_teams_create')));
                assert.ok(requests.every(x => !x.called.includes('agent_teams_approve')));
                if (label === 'command') assert.ok(requests[0].userMessages.some(text => /create with approval="automatic" unless/.test(text)));
                const status = await executeTool(ctx.tools, { name: 'agent_teams_status', arguments: {},
                    callId: ToolCallId('auto-entry-status-' + label), agent, signal: new AbortController().signal });
                assert.equal(status.isError, false, JSON.stringify(status));
                const text = status.content.filter(x => x.type === 'text').map(x => x.text).join('\n');
                assert.match(text, /t1 \[completed\][^\n]*Entry task → worker/);
                assert.match(text, /output: MEMBER_TASK_DONE/);
                appendFileSync(process.env.LAB_TRACE, JSON.stringify({ event: 'auto-approval-entry-passed', label, captain: agent.id }) + '\n');
            }
            process.stdout.write('AUTO_APPROVAL_ENTRY_OK\n');
            ctx.get('appExit')(0);
            return;
        }
        const teamNames = async agent => (await ctx.systemPrompt.assemble({ agent, scope: agent })).tools.map(t => t.name).filter(n => n.startsWith('agent_teams_'));
        const measure = async (agent, role) => {
            const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent });
            const teamTools = assembly.tools.filter(t => t.name.startsWith('agent_teams_'));
            appendFileSync(process.env.LAB_TRACE, JSON.stringify({ event: 'exposure-budget', role,
                teamPromptBytes: Buffer.byteLength(assembly.sections.find(s => s.name === 'agent-teams:usage')?.text ?? ''),
                teamSchemaBytes: Buffer.byteLength(JSON.stringify(teamTools)), teamToolCount: teamTools.length }) + '\n');
        };
        const ordinary = await create('ordinary');
        await measure(ordinary.agent, 'captain-idle');
        for (const text of [
            'ENTRY_NO_ACTIVATION: What is 2 + 2?',
            'ENTRY_NO_ACTIVATION: Explain what AgentTeams means.',
            'ENTRY_NO_ACTIVATION: Do not use AgentTeams; answer directly.',
            'ENTRY_NO_ACTIVATION: Translate this quote: "use AgentTeams to research this".',
        ]) await send(ordinary.agent, text);
        assert.equal((await teamNames(ordinary.agent)).length, 14);
        assert.equal(existsSync(join(ordinary.cwd, '.agent-teams/runtime-lab/team.json')), false);
        const cases = [
            ['natural', 'Use AgentTeams to plan this task.', false],
            ['natural-zh', '请使用 Agent Teams 团队协作来规划这个任务。', false],
            ['raw-slash', '/agent-teams plan this task', false],
            ['command', '/agent-teams plan this task', true],
            ['profile-command', '/agent-teams-demo-profile plan this task', true],
            ['profile-raw', '/agent-teams --profile demo-profile plan this task', false],
        ];
        for (const [label, input, command] of cases) {
            const { agent, cwd } = await create(label);
            if (label === 'natural') for (let i = 0; i < 30; i++) await send(agent, `ENTRY_NO_ACTIVATION: Ordinary conversation turn ${i}.`);
            if (command) {
                const execution = await ctx.commands.execute(agent, input, [], new AbortController().signal);
                assert.equal(execution?.result.kind, 'success');
                await agent.whenIdle();
            } else await send(agent, input);
            const statePath = join(cwd, '.agent-teams/runtime-lab/team.json');
            const before = readFileSync(statePath, 'utf8'), staged = JSON.parse(before);
            assert.equal(staged.phase, 'staged');
            assert.equal(staged.tasks.length, 1);
            assert.equal(staged.members.length, 1);
            assert.ok(staged.members.every(m => !m.id));
            const requests = trace().filter(x => x.event === 'request' && !x.purpose && x.sessionId === agent.id).slice(label === 'natural' ? 30 : 0);
            assert.equal(requests[0].toolNames.filter(n => n.startsWith('agent_teams_')).length, 14);
            const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent });
            assert.match(assembly.sections.find(s => s.name === 'agent-teams:usage')?.text ?? '', /Tasks carry attempt_id/);
            assert.doesNotMatch(requests[1].lastToolText, /"instructions":/);
            assert.equal(requests[1].called[0], 'agent_teams_create');
            assert.ok(requests.every(request => !request.toolNames.includes('agent_teams_open')));
            assert.equal(requests[1].toolNames.filter(n => n.startsWith('agent_teams_')).length, 14);
            if (input.startsWith('/')) assert.ok(requests[0].userMessages.some(text => text.includes('Inspect existing team state with agent_teams_status')));
            assert.equal((await teamNames(ordinary.agent)).length, 14);
            await measure(agent, label.startsWith('profile') ? 'captain-profile' : 'captain');
            await send(agent, 'REOPEN_ENTRY: inspect the existing AgentTeams plan.');
            assert.equal(readFileSync(statePath, 'utf8'), before);
            await send(agent, 'APPROVE_ENTRY: I approve this plan. Start it now.');
            const completed = JSON.parse(readFileSync(statePath, 'utf8'));
            assert.equal(completed.phase, 'running');
            assert.equal(completed.tasks[0].status, 'completed');
            assert.ok(completed.members[0].id);
            const memberRequests = trace().filter(x => x.event === 'request' && !x.purpose && x.sessionId === completed.members[0].id);
            assert.ok(memberRequests.length > 0);
            assert.ok(trace().some(x => x.event === 'materialized-claim-passed' && x.sessionId === completed.members[0].id));
            for (const request of memberRequests) assert.deepEqual(request.toolNames.filter(n => n.startsWith('agent_teams_')).sort(), ['agent_teams_claim_task', 'agent_teams_send_message', 'agent_teams_status', 'agent_teams_update_task']);
            await send(agent, 'END_ENTRY: End and archive this team.');
            assert.equal(existsSync(statePath), false);
            await send(agent, 'ENTRY_NO_ACTIVATION: Back to ordinary conversation.');
            await send(agent, 'INSPECT_ENDED_ENTRY: Inspect whether any AgentTeams team remains.');
            assert.equal(existsSync(statePath), false);
            const budgets = trace().filter(x => x.event === 'request-budget' && !x.purpose && x.sessionId === agent.id);
            assert.ok(budgets.length > (label === 'natural' ? 35 : 5));
            assert.equal(new Set(budgets.map(x => x.systemSha256)).size, 1, `${label}: system prefix changed`);
            assert.equal(new Set(budgets.map(x => x.toolsSha256)).size, 1, `${label}: tools prefix changed`);
            appendFileSync(process.env.LAB_TRACE, JSON.stringify({ event: 'stable-prefix-passed', label, requests: budgets.length, precedingOrdinaryTurns: label === 'natural' ? 30 : 0, systemSha256: budgets[0].systemSha256, toolsSha256: budgets[0].toolsSha256 }) + '\n');
            appendFileSync(process.env.LAB_TRACE, JSON.stringify({ event: 'entry-case-passed', label, captain: agent.id, member: completed.members[0].id }) + '\n');
        }
        // #234: exercise the real tool schema and persistence boundary. A
        // materialized optional string must behave like an omitted field,
        // while required inputs and owner-declared policies stay validated.
        const optionalCases = [
            ['omitted', {}, false],
            ...['role', 'provider', 'model', 'reasoning_effort', 'tool_policy'].map(field => [`blank-${field}`, { [field]: '  ' }, false]),
            ['all-blank', { role: '', provider: '', model: '', reasoning_effort: '', tool_policy: '' }, false],
            ['explicit-route', { provider: 'runtime-lab', model: 'fixture-model', reasoning_effort: 'high' }, false],
            ['unknown-policy', { tool_policy: 'not-configured' }, true],
            ['provider-without-model', { provider: 'runtime-lab', model: '' }, true],
            ['blank-name', { name: '' }, true],
            ['wrong-type', { model: 23 }, true],
        ];
        const optionalObservations = [];
        let callSeq = 0;
        const execute = (agent, name, args) => executeTool(ctx.tools, { name: `agent_teams_${name}`, arguments: args,
            callId: ToolCallId(`optional-member-${++callSeq}`), agent, signal: new AbortController().signal });
        for (const [label, plan] of [
            ['empty-arrays', { members: [], tasks: [] }],
            ['blank-member', { members: [{ name: '', role: '', provider: '', model: '', reasoning_effort: '', tool_policy: '' }], tasks: [] }],
        ]) for (const profile of [undefined, 'demo-profile']) {
            const { agent, cwd } = await create(`shell-${label}-${profile ?? 'plain'}`);
            const result = await execute(agent, 'create', { name: 'shell', approval: 'required', ...(profile ? { profile } : {}), plan });
            assert.equal(result.isError, false, JSON.stringify(result));
            const state = JSON.parse(readFileSync(join(cwd, '.agent-teams/shell/team.json'), 'utf8'));
            assert.equal(state.phase, 'staged');
            assert.deepEqual(state.members.map(m => m.name), profile ? ['worker'] : []);
            assert.equal(state.profile?.name, profile);
            assert.equal(state.tasks.length, 0);
            appendFileSync(process.env.LAB_TRACE, JSON.stringify({ event: 'materialized-plan-passed', label, profile }) + '\n');
        }
        for (const mode of ['inline', 'add']) for (const [label, fields, expectedError] of optionalCases) {
            const { agent, cwd } = await create(`optional-${mode}-${label}`);
            const member = { name: 'worker', ...fields };
            const statePath = join(cwd, '.agent-teams/optional/team.json');
            if (mode === 'add') assert.equal((await execute(agent, 'create', { name: 'optional', approval: 'required' })).isError, false);
            const before = existsSync(statePath) ? readFileSync(statePath, 'utf8') : undefined;
            const result = await execute(agent, mode === 'inline' ? 'create' : 'add_member', mode === 'inline'
                ? { name: 'optional', approval: 'required', plan: { members: [member], tasks: [{ id: 'work', subject: 'Verify optional fields', assignee: 'worker' }] } }
                : member);
            const after = existsSync(statePath) ? readFileSync(statePath, 'utf8') : undefined;
            const state = after === undefined ? undefined : JSON.parse(after);
            const passed = result.isError === expectedError && (expectedError ? after === before
                : state?.phase === 'staged' && state.members.length === 1 && state.members[0].id === ''
                    && state.members[0].provider === 'runtime-lab' && state.members[0].model === 'fixture-model'
                    && state.members[0].toolPolicy === undefined
                    && (label !== 'explicit-route' || state.members[0].reasoningEffort === 'high'));
            const observation = { event: 'optional-member-input', mode, label, passed, expectedError, result };
            optionalObservations.push(observation);
            appendFileSync(process.env.LAB_TRACE, JSON.stringify(observation) + '\n');
        }
        const missing = await create('optional-missing-assignee');
        const missingResult = await execute(missing.agent, 'create', { name: 'optional', approval: 'required',
            plan: { members: [{ name: 'worker', model: '' }], tasks: [{ id: 'work', subject: 'Missing assignee' }] } });
        assert.equal(missingResult.isError, true);
        assert.match(JSON.stringify(missingResult), /missing an assignee/);
        assert.equal(existsSync(join(missing.cwd, '.agent-teams/optional/team.json')), false);
        assert.ok(optionalObservations.every(row => row.passed), JSON.stringify(optionalObservations.filter(row => !row.passed)));
        for (const agent of ctx.agents.list()) {
            await agent.whenIdle();
            // Best effort: a handle may close while this loop awaits an earlier
            // agent. Closing persists, so a closed handle needs no flush — and
            // the host rejects flushing one.
            try { if (ctx.sessions.get(agent.id) === agent.session) await ctx.sessions.flush(agent.session); }
            catch (error) { if (String(error?.name) !== 'SessionHandleClosedError') throw error; }
        }
        process.stdout.write('PROGRESSIVE_ENTRY_OK\n');
        ctx.get('appExit')(0);
    })().catch(error => { process.stderr.write(String(error.stack ?? error) + '\n'); ctx.get('appExit')(1); });
}
