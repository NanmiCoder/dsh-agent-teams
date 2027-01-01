/**
 * Deterministic PTC-only regression fixture for the DEFAULT DSH 0.4.1 tool registry.
 *
 * The real Harness receives only `run_code`; every product action below is a
 * real `tools.agent_teams_*` SDK sub-call made inside that program. The fixture
 * never mounts or presents a registry itself, and it does not edit the app or profile.
 * Only the model is scripted: captain + two distinct real member sessions.
 */
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
let seq = 0;
const delayedMembers = new Set();
const capturedRequests = new Set();
const TEAM_FILE = join('.agent-teams', 'runtime-lab', 'team.json');
const MEMBERS = ['alpha', 'beta'];
const model = { provider: 'runtime-lab', id: 'fixture-model', name: 'Deterministic PTC fixture', context: { contextWindow: 262144 }, defaultMaxTokens: 8192, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'low' } };
function record(data) { appendFileSync(process.env.LAB_TRACE, JSON.stringify({ ...data, time: Date.now() }) + '\n'); }
function textChunks(text) { return [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }, { type: 'finish', reason: { kind: 'stop' } }]; }
function rawCall(name, args) { const id = ToolCallId('ptc-' + Date.now().toString(36) + '-' + (++seq)), arguments_ = JSON.stringify(args); return [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: arguments_ }, { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: arguments_ } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }, { type: 'finish', reason: { kind: 'tool-calls' } }]; }
/** A real model-resident program: invoke one product binding and print its text for the model. */
function callBusiness(name, args) {
    // The real 0.4.1 PTC flavor is a statement list (top-level return is rejected).
    const code = `const value = await tools.${name}(${JSON.stringify(args)}); console.log(typeof value === 'string' ? value : JSON.stringify(value));`;
    return rawCall('run_code', { code, description: `PTC regression: ${name}` });
}
function history(options) { return options.messages.flatMap(m => m.role === 'tool' ? [{ type: 'tool-result', content: m.content, isError: m.isError, toolCallId: m.toolCallId }] : m.content ?? []); }
/** Decode the model-authored PTC programs without touching any tool result. */
function businessCalls(blocks) {
    return blocks.filter(b => b.type === 'tool-call' && b.name === 'run_code').flatMap(b => {
        let program;
        try { program = JSON.parse(b.arguments); } catch { return []; }
        const match = /await tools\.(agent_teams_[a-z_]+)\(/.exec(program.code ?? '');
        if (!match) return [];
        const result = blocks.find(x => x.type === 'tool-result' && x.toolCallId === b.id);
        const text = result?.content?.filter(t => t.type === 'text').map(t => t.text).join('') ?? '';
        return [{ id: b.id, name: match[1], code: program.code, result, text }];
    });
}
function state() { try { return JSON.parse(readFileSync(join(process.cwd(), TEAM_FILE), 'utf8')); } catch { return undefined; } }
function memberName(system) { return /^You are ([a-z0-9_-]+), a member of the multi-agent team/m.exec(system ?? '')?.[1]; }
function readAttempt(claim) {
    // A tool binding returns its normal model-visible text; JSON or plain text is accepted.
    const match = /attempt_id(?:[\\"'\s:=]+)([0-9a-f]{8}-[0-9a-f-]{27,})/i.exec(claim?.text ?? '');
    if (!match) throw Error('PTC fixture could not read the model-visible claim capability: ' + JSON.stringify(claim));
    return match[1];
}
class PtcFixtureAdapter extends LlmAdapter {
    async listModels() { return [model]; }
    async resolveModel(provider, id) { return { ...model, provider, id }; }
    async *stream(options) {
        const system = options.system ?? options.messages.filter(m => m.role === 'system').flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text)).join('\n');
        const blocks = history(options);
        const userText = options.messages.filter(m => m.role === 'user').flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text)).join('\n');
        const member = memberName(system);
        const isMember = member !== undefined;
        const calls = businessCalls(blocks);
        const names = calls.map(c => c.name);
        const failedCall = calls.find(c => c.result?.isError);
        if (failedCall) throw Error(`PTC business call failed (${failedCall.name}): ${failedCall.text}`);
        const requestTools = (options.tools ?? []).map(t => t.name);
        const requestKey = JSON.stringify([options.purpose, member ?? 'captain', requestTools]);
        if (!capturedRequests.has(requestKey)) {
            capturedRequests.add(requestKey);
            record({ event: 'request-snapshot', purpose: options.purpose, member: member ?? 'captain', isMember, system, tools: options.tools, messages: options.messages });
        }
        record({ event: 'request', sessionId: options.sessionId, purpose: options.purpose, isMember, member: member ?? 'captain', toolNames: requestTools, called: names, calls: calls.map(c => ({ name: c.name, code: c.code, text: c.text.slice(-4000) })), systemSha256: createHash('sha256').update(system ?? '').digest('hex'), userText: userText.slice(-8000), fullUserText: userText });
        let chunks;
        let action;
        const emit = (name, args) => { action = { name, args }; chunks = callBusiness(name, args); };
        const finish = (text) => { action = { text }; chunks = textChunks(text); };
        if (options.purpose) finish('Runtime lab');
        else if (!process.env.LAB_TEAMS) finish('HARNESS_PRODUCT_TURN_OK');
        else if (isMember) {
            if (!delayedMembers.has(options.sessionId)) {
                delayedMembers.add(options.sessionId);
                await new Promise(r => setTimeout(r, 1000));
            }
            // Assignment mail can be folded away from the newest user turn once tool results arrive.
            // Reconstruct this member's work from its own recorded calls as well as the initial prompt.
            const taskIdInCall = (name) => {
                const call = calls.findLast(c => c.name === name);
                const args = call?.code.match(/agent_teams_\w+\((\{.*\})\);/s)?.[1];
                try { return args ? JSON.parse(args).task_id : undefined; } catch { return undefined; }
            };
            const prompted = userText.includes('AgentTeams automatic task assignment');
            const taskId = taskIdInCall('agent_teams_claim_task') ?? taskIdInCall('agent_teams_update_task') ?? (prompted ? [...new Set([...userText.matchAll(/Task: (t\d+)/g)].map(m => m[1]))][0] : undefined);
            if (taskId === undefined) finish('MEMBER_READY');
            else {
                const claims = calls.filter(c => c.name === 'agent_teams_claim_task' && c.code.includes(`"task_id":"${taskId}"`));
                const updates = calls.filter(c => c.name === 'agent_teams_update_task' && c.code.includes(`"task_id":"${taskId}"`));
                const marker = `PTC_MEMBER_REPORT_OK:${member}:${taskId}`;
                if (claims.length === 0) emit('agent_teams_claim_task', { task_id: taskId });
                else if (updates.length < 2) {
                    const attempt = readAttempt(claims.at(-1));
                    emit('agent_teams_update_task', { task_id: taskId, status: updates.length === 0 ? 'in_progress' : 'completed', output: `PTC_MEMBER_TASK_DONE:${member}:${taskId}`, attempt_id: attempt });
                } else if (!calls.some(c => c.name === 'agent_teams_send_message' && c.code.includes(marker))) emit('agent_teams_send_message', { to: 'captain', content: marker });
                else finish('MEMBER_FIRST_TURN_OK');
            }
        } else {
            if (!names.includes('agent_teams_create')) emit('agent_teams_create', { name: 'runtime-lab', description: 'Default PTC transport regression with two real members', approval: 'automatic' });
            else if (!names.includes('agent_teams_add_member') || calls.filter(c => c.name === 'agent_teams_add_member').length < 2)
                emit('agent_teams_add_member', { name: MEMBERS[calls.filter(c => c.name === 'agent_teams_add_member').length], role: 'MEMBER_FIXTURE', executionPrompt: 'MEMBER_FIXTURE: complete the assigned task and report.', reasoning_effort: 'high' });
            else if (!names.includes('agent_teams_create_task') || calls.filter(c => c.name === 'agent_teams_create_task').length < 2) {
                const index = calls.filter(c => c.name === 'agent_teams_create_task').length;
                emit('agent_teams_create_task', { subject: `PTC runtime task ${MEMBERS[index]}`, description: 'MEMBER_FIXTURE: complete deterministic task', assignee: MEMBERS[index] });
            } else {
                const captainVisible = () => (calls.map(c => c.text).join('\n') + '\n' + userText);
                const reports = MEMBERS.map(name => captainVisible().includes(`PTC_MEMBER_REPORT_OK:${name}:${name === 'alpha' ? 't1' : 't2'}`));
                if (!reports.every(Boolean)) {
                    const deadline = Date.now() + 20000;
                    while (Date.now() < deadline) {
                        options.signal?.throwIfAborted();
                        const s = state();
                        if (s?.tasks?.filter(t => t.id === 't1' || t.id === 't2').every(t => t.status === 'completed')) break;
                        await new Promise(r => setTimeout(r, 10));
                    }
                    // A fresh request after the messages are delivered re-evaluates reports.
                    finish('CAPTAIN_YIELDED_WAITING_FOR_MEMBERS');
                } else if (!names.includes('agent_teams_status')) emit('agent_teams_status', {});
                else {
                    const failed = calls.find(c => c.result?.isError);
                    if (failed) throw Error('PTC agent_teams call failed: ' + JSON.stringify(failed));
                    finish('AGENTTEAMS_PTC_PRODUCT_TURN_OK');
                }
            }
        }
        record({ event: 'response', sessionId: options.sessionId, isMember, member: member ?? 'captain', action });
        for (const chunk of chunks) {
            options.signal?.throwIfAborted();
            if (chunk.type === 'block-end' && chunk.block.type === 'tool-call' && !(options.tools ?? []).some(t => t.name === chunk.block.name))
                throw Error('Fixture attempted a tool absent from the model request: ' + chunk.block.name);
            yield chunk;
        }
    }
}
export const name = 'runtime-lab-fixture';
export const inject = ['llm'];
export function apply(ctx) { ctx.llm.registerAdapter(['runtime-lab'], new PtcFixtureAdapter()); record({ event: 'fixture-activated', transport: 'ptc-default' }); }
