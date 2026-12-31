import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readTeamSync } from "./state.js";
import { appendSecurityAudit, auditFilePath, readSecurityAudit, verifySecurityAudit, MAX_AUDIT_SEGMENTS, MAX_AUDIT_SEGMENT_BYTES, MAX_AUDIT_SNAPSHOT_EVENTS, } from "./security-audit.js";
import { buildApprovalPreview, formatApprovalPreview } from "./security-hardening-preview.js";
import { createNetworkEnforcementHook, NETWORK_POLICY_LIMITATIONS, parseNetworkPolicy, } from "./security-hardening-network.js";
import { assessHostSandbox, describeHostSandbox, } from "./security-hardening-sandbox.js";
import { issueSecretLease as issueBrokerLease, listSecretLeases as listBrokerLeases, registerSecretReference as registerBrokerReference, revokeSecretLease as revokeBrokerLease, summarizeSecretStore, useSecretLease as useBrokerLease, } from "./security-hardening-secrets.js";
export function parseTeamSecurityConfig(input) {
    const mode = input?.mode ?? 'standard';
    if (mode !== 'standard' && mode !== 'hardened')
        throw new Error(`agent-teams: invalid security.mode ${JSON.stringify(mode)}; expected "standard" or "hardened"`);
    const memberSandbox = input?.memberSandbox ?? 'workspace-write';
    if (memberSandbox !== 'read-only' && memberSandbox !== 'workspace-write' && memberSandbox !== 'danger-full-access') {
        throw new Error(`agent-teams: invalid security.memberSandbox ${JSON.stringify(memberSandbox)}; expected "read-only", "workspace-write" or "danger-full-access"`);
    }
    const requireHostSandbox = input?.requireHostSandbox;
    if (requireHostSandbox !== undefined) {
        if (requireHostSandbox !== 'confined' && requireHostSandbox !== 'full')
            throw new Error(`agent-teams: invalid security.requireHostSandbox ${JSON.stringify(requireHostSandbox)}; expected "confined" or "full"`);
        if (mode !== 'hardened')
            throw new Error('agent-teams: security.requireHostSandbox is only valid with security.mode "hardened"');
    }
    const networkPolicy = input?.networkPolicy === undefined ? undefined : parseNetworkPolicy(input.networkPolicy);
    return {
        mode, memberSandbox,
        ...requireHostSandbox === undefined ? {} : { requireHostSandbox },
        ...networkPolicy === undefined ? {} : { networkPolicy },
    };
}
export const DEFAULT_TEAM_SECURITY = { mode: 'standard', memberSandbox: 'workspace-write' };
const READ_ONLY_TOOLS = new Set([
    'read', 'read_file', 'read_image', 'glob', 'grep', 'file_search', 'ls', 'list_dir', 'list_files',
    'list_agents', 'get_goal', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'cache_search',
]);
const COMPOSITE_TOOLS = new Set(['run_code', 'execute_tool']);
const SHELL_PATTERN = /(^|[_\-.])(bash|sh|zsh|pwsh|powershell|shell|terminal|exec|exec_command|execute_command|run_command|run_shell|command|pty|process)($|[_\-.])/i;
const WRITE_PATTERN = /(^|[_\-.])(write|edit|apply_patch|patch|delete|remove|rename|move|copy|mkdir|create|truncate|touch|upload|download|save|append|replace|insert|notebook)($|[_\-.])/i;
const NETWORK_PATTERN = /(^|[_\-.])(web|web_search|web_fetch|http|https|fetch|curl|wget|browser|network|request|search|mcp)([_\-.]|$)|^mcp__/i;
/** Classify a tool for the hardened gate. Unknown tools are never assumed safe. */
export function classifyMemberTool(name) {
    const raw = String(name ?? '').trim();
    const lower = raw.toLowerCase();
    const base = lower.split(/[.:/]/).pop() ?? lower;
    if (lower.startsWith('agent_teams_') || base.startsWith('agent_teams_'))
        return 'coordination';
    if (COMPOSITE_TOOLS.has(lower) || COMPOSITE_TOOLS.has(base))
        return 'code_execution';
    // Remote MCP tools are network effects regardless of their verb (create_issue is not a local write).
    if (lower.startsWith('mcp__'))
        return 'network';
    if (SHELL_PATTERN.test(base))
        return 'shell';
    if (WRITE_PATTERN.test(base))
        return 'filesystem_write';
    // Local read-only lookups such as file_search/cache_search contain network-like
    // words but have no side effects. Web and MCP network tools are never in this set.
    if (READ_ONLY_TOOLS.has(base))
        return 'read_only';
    if (NETWORK_PATTERN.test(base))
        return 'network';
    return 'unknown';
}
function service(ctx, key) {
    try {
        const get = ctx.get;
        return typeof get === 'function' ? get.call(ctx, key) : undefined;
    }
    catch {
        return undefined;
    }
}
/** Install the member pre/post-execute hooks and expose read-only capability/audit snapshots. */
export function installTeamSecurity(ctx, config, stateDir) {
    const bindings = new Map();
    const pending = new Map();
    const sandboxed = new WeakSet();
    let activeNetworkPolicy = config.networkPolicy;
    let boundStateRoot;
    const warn = (message) => { try {
        ctx.logger.warn(message);
    }
    catch { /* logging must not break enforcement */ } };
    const bindTeam = (stateRoot, team) => {
        boundStateRoot = stateRoot;
        for (const member of team.members)
            bindings.set(member.id, { teamId: team.id, teamName: team.name, stateRoot, memberName: member.name, memberId: member.id });
    };
    const hostSandboxSurface = () => ({
        sandbox: service(ctx, 'sandbox'), sandboxPolicy: service(ctx, 'sandboxPolicy'),
        fs: service(ctx, 'fs'), shell: service(ctx, 'shell'),
    });
    const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
    const secretRootFor = (stateRoot, teamId) => {
        if (!TEAM_ID.test(teamId))
            throw new Error('agent-teams: invalid teamId for secret lease broker');
        return join(stateRoot, 'security-secrets', teamId);
    };
    const auditBroker = (stateRoot, teamId, type, actor, tool, extra) => {
        try {
            appendSecurityAudit(stateRoot, { type, mode: config.mode, teamId, memberName: actor, sessionId: '', callId: '', tool, ...extra });
            return true;
        }
        catch (error) {
            warn(`agent-teams: secret broker audit append failed: ${String(error)}`);
            return false;
        }
    };
    const findBinding = (agent) => {
        if (agent === undefined)
            return undefined;
        const direct = bindings.get(String(agent.id ?? ''));
        if (direct !== undefined)
            return direct;
        const chain = [];
        const seen = new Set();
        let current = agent;
        for (let depth = 0; depth < 32 && current !== undefined; depth += 1) {
            const id = String(current.id ?? '');
            if (id === '' || seen.has(id))
                break;
            seen.add(id);
            const known = bindings.get(id);
            if (known !== undefined)
                return known;
            const header = current.session?.header;
            chain.push({ id, ...header?.cwd === undefined ? {} : { cwd: header.cwd } });
            const parent = header?.parentSession;
            if (parent === undefined || parent === '')
                break;
            const agents = ctx.agents;
            current = agents.get?.(String(parent));
        }
        // Cold-resumed members may predate this process's in-memory bindings. Walk
        // the host-written parent chain and identify a registered member id from
        // durable team state in any ancestor's workspace.
        const roots = new Set();
        for (const row of chain)
            if (typeof row.cwd === 'string' && row.cwd !== '')
                roots.add(join(row.cwd, stateDir));
        for (const root of roots) {
            let names;
            try {
                names = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== 'archive').map(entry => entry.name);
            }
            catch {
                continue;
            }
            for (const teamId of names) {
                let team;
                try {
                    team = readTeamSync(root, teamId);
                }
                catch {
                    team = undefined;
                }
                if (team === undefined)
                    continue;
                for (const row of chain) {
                    const member = team.members.find(candidate => candidate.id === row.id && candidate.id !== '' && candidate.status !== 'removed');
                    if (member === undefined)
                        continue;
                    const binding = { teamId: team.id, teamName: team.name, stateRoot: root, memberName: member.name, memberId: member.id };
                    bindings.set(member.id, binding);
                    return binding;
                }
            }
        }
        return undefined;
    };
    const record = (binding, type, exec, extra = {}) => {
        try {
            appendSecurityAudit(binding.stateRoot, {
                type, mode: config.mode, teamId: binding.teamId, memberName: binding.memberName,
                sessionId: String(exec.agent?.id ?? ''), callId: String(exec.callId ?? ''), tool: String(exec.name ?? ''), ...extra,
            });
            return true;
        }
        catch (error) {
            warn(`agent-teams: security audit append failed: ${String(error)}`);
            return false;
        }
    };
    const keyOf = (exec) => `${String(exec.agent?.id ?? '')}|${String(exec.callId ?? '')}`;
    const setPending = (key, value) => {
        pending.set(key, value);
        if (pending.size > 1000) {
            const first = pending.keys().next().value;
            if (typeof first === 'string')
                pending.delete(first);
        }
    };
    const applyMemberSandbox = (agent) => {
        if (config.mode !== 'hardened' || agent === undefined)
            return false;
        const policy = service(ctx, 'sandboxPolicy');
        if (policy === undefined)
            return false;
        const live = agent;
        const session = live.session;
        if (session === undefined || sandboxed.has(session) || typeof session.append !== 'function')
            return false;
        try {
            session.append('sandbox/mode', { mode: config.memberSandbox });
            sandboxed.add(session);
            return true;
        }
        catch (error) {
            warn(`agent-teams: could not apply member sandbox mode: ${String(error)}`);
            return false;
        }
    };
    const pre = async (exec, next) => {
        const binding = findBinding(exec.agent);
        if (binding === undefined)
            return next();
        const risk = classifyMemberTool(String(exec.name ?? ''));
        const approvalRequired = config.mode === 'hardened' && risk !== 'read_only' && risk !== 'coordination';
        const key = keyOf(exec);
        const attempted = record(binding, 'tool_attempt', exec, { risk, approvalRequired });
        if (!attempted && config.mode === 'hardened') {
            return { kind: 'deny', reason: 'AgentTeams hardened security audit is unavailable; member tool calls are denied until audit persistence recovers.', info: { name: 'AgentTeamsSecurityError', code: 'AGENT_TEAMS_AUDIT_UNAVAILABLE' } };
        }
        if (config.mode === 'hardened')
            applyMemberSandbox(exec.agent);
        if (config.requireHostSandbox !== undefined) {
            // Opt-in fail-closed confinement gate: without positive evidence of every
            // host enforcement surface, no member call proceeds (not even read-only).
            const snapshot = await describeHostSandbox(hostSandboxSurface(), { configuredMemberMode: config.memberSandbox, signal: exec.signal });
            const assessment = assessHostSandbox(snapshot, config.requireHostSandbox);
            if (!assessment.satisfied) {
                const reason = `AgentTeams hardened security requires host sandbox enforcement "${config.requireHostSandbox}" for member "${binding.memberName}", but it is unavailable: ${assessment.code}: ${assessment.reason}`;
                record(binding, 'tool_denied', exec, { risk, approvalRequired, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason });
                setPending(key, { binding, risk, approvalRequired, outcomeLogged: true });
                return { kind: 'deny', reason, info: { name: 'AgentTeamsSandboxError', code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE' } };
            }
        }
        if (approvalRequired && risk === 'code_execution') {
            const reason = `AgentTeams hardened security refuses composite/code-execution tool "${String(exec.name ?? '')}" for member "${binding.memberName}": nested calls cannot be individually mediated.`;
            record(binding, 'tool_denied', exec, { risk, approvalRequired: true, code: 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED', reason });
            setPending(key, { binding, risk, approvalRequired, outcomeLogged: true });
            return { kind: 'deny', reason, info: { name: 'AgentTeamsSecurityError', code: 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED' } };
        }
        if (activeNetworkPolicy !== undefined && risk === 'network') {
            const networkDecision = createNetworkEnforcementHook(activeNetworkPolicy)({ toolName: String(exec.name ?? ''), arguments: exec.arguments });
            if (!networkDecision.allowed) {
                const reason = `AgentTeams network policy denied member "${binding.memberName}" tool "${String(exec.name ?? '')}": ${networkDecision.reason}`;
                record(binding, 'tool_denied', exec, { risk, approvalRequired, code: networkDecision.code ?? 'AGENT_TEAMS_NETWORK_DENIED', reason });
                setPending(key, { binding, risk, approvalRequired, outcomeLogged: true });
                return { kind: 'deny', reason, info: { name: 'AgentTeamsNetworkPolicyError', code: networkDecision.code ?? 'AGENT_TEAMS_NETWORK_DENIED' } };
            }
        }
        const decision = await next();
        if (decision.kind !== 'allow') {
            if (decision.kind === 'deny' || decision.kind === 'cancel')
                record(binding, 'tool_denied', exec, { risk, approvalRequired, code: decision.kind === 'cancel' ? 'PRE_EXECUTE_CANCELLED' : 'PRE_EXECUTE_DENIED' });
            return decision;
        }
        if (!approvalRequired) {
            setPending(key, { binding, risk, approvalRequired: false });
            return decision;
        }
        const approval = service(ctx, 'approval');
        if (approval === undefined || typeof approval !== 'object') {
            const reason = `AgentTeams hardened security requires approval for member "${binding.memberName}" to use "${String(exec.name ?? '')}" (${risk} risk), but the host approval service is unavailable.`;
            record(binding, 'approval_unavailable', exec, { risk, approvalRequired: true, code: 'APPROVAL_UNAVAILABLE' });
            record(binding, 'tool_denied', exec, { risk, approvalRequired: true, code: 'APPROVAL_UNAVAILABLE' });
            setPending(key, { binding, risk, approvalRequired, outcomeLogged: true });
            return { kind: 'deny', reason, info: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' } };
        }
        if (!record(binding, 'approval_requested', exec, { risk, approvalRequired: true, code: `RISK_${risk.toUpperCase()}` })) {
            const reason = 'AgentTeams hardened security audit is unavailable; approval request was not issued and the call is denied.';
            return { kind: 'deny', reason, info: { name: 'AgentTeamsSecurityError', code: 'AGENT_TEAMS_AUDIT_UNAVAILABLE' } };
        }
        setPending(key, { binding, risk, approvalRequired: true });
        const baseReason = `AgentTeams hardened security requires your approval for member "${binding.memberName}" to use "${String(exec.name ?? '')}" (${risk} risk).`;
        let reason = baseReason;
        try {
            // The host approval card renders this text verbatim: append a bounded,
            // redacted preview after the unchanged first sentence. The preview only
            // informs the human; it never approves and never reaches the audit log.
            const workspaceRoot = exec.agent?.session?.header?.cwd ?? binding.stateRoot;
            const preview = buildApprovalPreview({ toolName: String(exec.name ?? ''), arguments: exec.arguments, workspaceRoot });
            reason = `${baseReason}\n${formatApprovalPreview(preview)}`;
        }
        catch (error) {
            warn(`agent-teams: approval preview unavailable: ${String(error)}`);
        }
        return { kind: 'ask', reason };
    };
    const post = async (exec, result, next) => {
        const key = keyOf(exec);
        const call = pending.get(key);
        pending.delete(key);
        if (call !== undefined && call.outcomeLogged !== true) {
            const code = result.isError === true ? result.error?.info?.code : undefined;
            const approvalOutcome = code === 'APPROVAL_REJECTED' ? 'approval_rejected' : code === 'APPROVAL_CANCELLED' ? 'approval_cancelled' : code === 'APPROVAL_UNAVAILABLE' ? 'approval_unavailable' : undefined;
            if (approvalOutcome !== undefined) {
                record(call.binding, approvalOutcome, exec, { risk: call.risk, approvalRequired: call.approvalRequired, code });
                record(call.binding, 'tool_denied', exec, { risk: call.risk, approvalRequired: call.approvalRequired, code });
            }
            else {
                if (call.approvalRequired)
                    record(call.binding, 'approval_allowed', exec, { risk: call.risk, approvalRequired: true, code: 'ALLOWED_ONCE' });
                if (result.isError === true)
                    record(call.binding, 'tool_failed', exec, { risk: call.risk, approvalRequired: call.approvalRequired, ...code === undefined ? {} : { code } });
                else
                    record(call.binding, 'tool_allowed', exec, { risk: call.risk, approvalRequired: call.approvalRequired, ...call.approvalRequired ? { code: 'ALLOWED_ONCE' } : {} });
            }
        }
        return next();
    };
    try {
        const hostEvents = ctx;
        hostEvents.on('tools/pre-execute', pre);
        hostEvents.on('tools/post-execute', post);
    }
    catch (error) {
        // Standard mode keeps legacy behavior. Hardened mode must never start
        // without mediation: surface the host incompatibility instead of silently
        // running risky member tools without approvals or audit.
        warn(`agent-teams: tool security hooks unavailable: ${String(error)}`);
        if (config.mode === 'hardened')
            throw new Error('agent-teams: hardened security requires host tools/pre-execute and tools/post-execute hooks; refusing to start without enforcement', { cause: error });
    }
    const requireRoot = () => {
        if (boundStateRoot === undefined)
            throw new Error('agent-teams: secret lease broker requires a bound team state root; bindTeam has not run yet');
        return boundStateRoot;
    };
    return {
        config, bindTeam, applyMemberSandbox,
        configureNetworkPolicy(policy) {
            activeNetworkPolicy = policy === undefined ? undefined : parseNetworkPolicy(policy);
            return activeNetworkPolicy;
        },
        registerSecretReference(teamId, request) {
            const root = requireRoot();
            const reference = registerBrokerReference(secretRootFor(root, teamId), request);
            auditBroker(root, teamId, 'secret_reference_registered', reference.name, 'secret-broker', { code: `REFERENCE_${reference.provider.toUpperCase()}`, reason: `registered secret reference name=${reference.name} id=${reference.id}` });
            return reference;
        },
        issueSecretLease(teamId, request) {
            const root = requireRoot();
            const directory = secretRootFor(root, teamId);
            const lease = issueBrokerLease(directory, request);
            const recorded = auditBroker(root, teamId, 'secret_lease_issued', request.agentId, 'secret-broker', { code: 'LEASE_ISSUED', reason: `issued lease ${lease.leaseId} for secret ${lease.secretId} task=${lease.taskId ?? '(agent-wide)'} maxUses=${lease.maxUses} expiresAt=${lease.expiresAt}` });
            if (!recorded && config.mode === 'hardened') {
                try {
                    revokeBrokerLease(directory, lease.leaseId, { ...request.now === undefined ? {} : { now: request.now } });
                }
                catch { /* best-effort revoke */ }
                ;
                throw new Error('agent-teams: hardened security audit is unavailable; the secret lease was revoked and is not issued');
            }
            return lease;
        },
        useSecretLease(teamId, leaseId, request) {
            const root = requireRoot();
            const directory = secretRootFor(root, teamId);
            const result = useBrokerLease(directory, leaseId, request);
            if (result.ok) {
                const recorded = auditBroker(root, teamId, 'secret_lease_used', request.agentId, 'secret-broker', { code: 'LEASE_REDEEMED', reason: `redeemed lease ${leaseId} remainingUses=${result.remainingUses}` });
                if (!recorded && config.mode === 'hardened') {
                    try {
                        revokeBrokerLease(directory, leaseId);
                    }
                    catch { /* best-effort revoke */ }
                    ;
                    return { ok: false, code: 'LEASE_REVOKED', reason: 'secret lease was revoked because the hardened security audit could not record its use' };
                }
            }
            else
                auditBroker(root, teamId, 'secret_lease_denied', request.agentId, 'secret-broker', { code: result.code, reason: `denied lease ${leaseId}: ${result.reason}` });
            return result;
        },
        revokeSecretLease(teamId, leaseId, options = {}) {
            const root = requireRoot();
            const revoked = revokeBrokerLease(secretRootFor(root, teamId), leaseId, options);
            auditBroker(root, teamId, 'secret_lease_revoked', options.agentId ?? 'operator', 'secret-broker', { code: 'LEASE_REVOKED', reason: `revoked lease ${leaseId}` });
            return revoked;
        },
        listSecretLeases(teamId, options = {}) { return listBrokerLeases(secretRootFor(requireRoot(), teamId), options); },
        async snapshot(input) {
            const stateRoot = join(input.workspace, stateDir);
            boundStateRoot = stateRoot;
            const sandbox = await describeHostSandbox(hostSandboxSurface(), { configuredMemberMode: config.memberSandbox, ...input.signal === undefined ? {} : { signal: input.signal } });
            const assessment = assessHostSandbox(sandbox, config.requireHostSandbox ?? null);
            const audit = readSecurityAudit(stateRoot, { teamId: input.teamId, ...input.limit === undefined ? {} : { limit: input.limit } });
            const integrity = verifySecurityAudit(stateRoot);
            let secrets;
            try {
                const summary = summarizeSecretStore(secretRootFor(stateRoot, input.teamId));
                secrets = { ...summary, scope: 'team', status: 'ok', store: '<stateRoot>/security-secrets/<teamId>/security-secrets.json', note: 'Stores secret locator references and lease metadata only; plaintext secret values are never accepted, persisted, audited or returned. Resolving a locator to a value is outside this broker.' };
            }
            catch {
                secrets = { references: 0, leases: 0, active: 0, expired: 0, revoked: 0, exhausted: 0, plaintextValuesStored: false, scope: 'team', status: 'error', store: '<stateRoot>/security-secrets/<teamId>/security-secrets.json', note: 'The team secret lease store could not be read; lease operations fail closed until it is repaired.' };
            }
            return {
                ok: true, mode: config.mode, hardened: config.mode === 'hardened', sandbox,
                audit: {
                    retention: `${MAX_AUDIT_SEGMENTS} segments x ${MAX_AUDIT_SEGMENT_BYTES} bytes (drop-oldest rotation), snapshot max ${MAX_AUDIT_SNAPSHOT_EVENTS} events, ${auditFilePath(stateRoot).replace(stateRoot, '<stateRoot>')}`,
                    events: audit.events, stored: audit.stored, truncated: audit.truncated, teamOnly: true,
                },
                hardening: {
                    version: 1, requireHostSandbox: config.requireHostSandbox ?? null, hostSandbox: assessment,
                    previews: { fileChanges: 'sanitized_unified_diff_within_bounds', shell: 'bounded_redacted_command_with_risk_signals', autoApproval: false, note: 'Approval previews are redacted, bounded plain-text hints derived from parsed arguments. Shell risk signals are heuristics; a preview is not a sandbox and does not guarantee that a flagged or unflagged action is safe.' },
                    auditIntegrity: integrity, auditIntegrityNote: integrity.note,
                },
                network: { configured: activeNetworkPolicy !== undefined, policy: activeNetworkPolicy ?? null, enforcement: 'pre-execute-allowlist-for-network-classified-tools', limitations: NETWORK_POLICY_LIMITATIONS },
                secrets,
                limitations: [
                    'Trusted host assumption: the host, its tool registry, and host-written parentSession headers are trusted; deliberate host tampering is out of scope.',
                    'Only calls routed through the host tools/pre-execute pipeline are mediated. Direct OS I/O performed by a compromised process, a host plugin bypassing the registry, or tools spawned outside this registry are not intercepted.',
                    'In hardened mode composite tools such as run_code are denied rather than partially mediated. Unknown direct tools require approval (fail closed if approval is unavailable).',
                    'Approval identity, persistence of UI decisions and policy/never behavior belong to the host approval service; AgentTeams requests one approval per call and never synthesizes allowed-once. Previews never auto-approve.',
                    'Audit stores bounded metadata only, never tool arguments, results or prompts; redaction is defense-in-depth, not an invitation to log secrets. Approval previews are shown to the reviewer and are not written to the audit log.',
                    'Cross-process segment rotation is best-effort; append-only applies to retained segment contents.',
                    'Audit records are SHA-256 hash-chained with a local head anchor; this detects edits within retained segments but is not remote-attested WORM storage, and a local attacker who rewrites segments and anchor consistently can forge history.',
                    'Network policy is an argument-inspection allowlist for network-classified tools only; it performs no DNS resolution or packet filtering and does not sandbox shell-classified commands, whose egress remains governed by approval and the host environment.',
                    'Host sandbox guarantees are filesystem-only process confinement as described by the host provider; Windows ACL enforcement is partial and none of these controls isolate credentials held by the same user.',
                    'Secret lease broker stores locator references and leases only; it does not resolve or inject values, and compromised host memory or a resolver outside this broker is outside its control.',
                ],
            };
        },
    };
}
