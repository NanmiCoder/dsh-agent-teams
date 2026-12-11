/**
 * Monotonic delivery-bypass guard and active-team session registry.
 *
 * Prevents captains and members from bypassing `agent_teams_deliver` via direct
 * terminal commands (`git push`, `gh pr create/merge`, `gh api .../pulls`,
 * `dsh-push`) or alternative PR/push tools while an AgentTeams team is active.
 * @module dsh-agent-teams/delivery-guard
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const TERMINAL_TOOL_NAMES = new Set([
    'bash',
    'shell',
    'run_command',
    'terminal',
    'exec',
]);
const BYPASS_PR_TOOL_NAMES = new Set([
    'create_pull_request',
    'github_create_pr',
    'agent_pr',
    'push_files',
    'merge_pull_request',
    'gh_pr_create',
]);
const BYPASS_COMMAND_PATTERNS = [
    { pattern: /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b/i, label: 'git push' },
    { pattern: /\bgh\s+pr\s+(?:create|merge|ready)\b/i, label: 'gh pr create/merge' },
    { pattern: /\bgh\s+api\b[^\n]*(?:\/pulls\b|\/git\/refs\b)/i, label: 'gh api pull/ref mutation' },
    { pattern: /\b(?:curl|wget)\b[^\n]*api\.github\.com\/[^\n]*(?:\/pulls\b|\/git\/refs\b)/i, label: 'HTTP GitHub pull/ref mutation' },
    { pattern: /\bdsh-push\b/i, label: 'dsh-push' },
];
const PTC_BYPASS_TOOL_PATTERN = /\btools\.(?:create_pull_request|github_create_pr|agent_pr|push_files|merge_pull_request|gh_pr_create)\s*\(/i;
const activeSessions = new Set();
const retiredSessions = new Set();
/** Mark a captain or member session id as actively participating in a team. */
export function registerActiveTeamSession(sessionId) {
    if (sessionId === undefined || sessionId.trim() === '')
        return;
    retiredSessions.delete(sessionId);
    activeSessions.add(sessionId);
}
/** Remove session ids from the active-team registry after archive/delete. */
export function unregisterActiveTeamSessions(sessionIds) {
    for (const id of sessionIds) {
        if (id === undefined || id.trim() === '')
            continue;
        activeSessions.delete(id);
        retiredSessions.add(id);
    }
}
/** Synchronous check used by `ctx.tools.guard()` to detect active team participation. */
export function isActiveTeamSessionSync(sessionId, workspace, stateDir = '.agent-teams') {
    if (sessionId === undefined || sessionId.trim() === '')
        return false;
    if (activeSessions.has(sessionId))
        return true;
    if (retiredSessions.has(sessionId) || workspace === undefined || workspace.trim() === '')
        return false;
    try {
        const root = join(workspace, stateDir);
        for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name === 'archive')
                continue;
            const file = join(root, entry.name, 'team.json');
            try {
                const parsed = JSON.parse(readFileSync(file, 'utf8'));
                if (parsed.captainSessionId === sessionId) {
                    activeSessions.add(sessionId);
                    return true;
                }
                if (Array.isArray(parsed.members) && parsed.members.some(m => m?.id === sessionId && m?.status !== 'removed')) {
                    activeSessions.add(sessionId);
                    return true;
                }
            }
            catch {
                // Ignore unreadable or half-written entries during fast guard lookup.
            }
        }
    }
    catch {
        // Missing stateDir means no active teams in this workspace.
    }
    return false;
}
function extractCommandText(args) {
    if (typeof args === 'string')
        return args;
    if (typeof args !== 'object' || args === null || Array.isArray(args))
        return '';
    const rec = args;
    const parts = [];
    for (const key of ['command', 'cmd', 'script', 'code', 'CommandLine']) {
        const value = rec[key];
        if (typeof value === 'string' && value.trim() !== '')
            parts.push(value);
    }
    return parts.join('\n');
}
/**
 * Evaluate whether a tool call attempts to bypass `agent_teams_deliver`.
 * Returns a denial reason when blocked, or `undefined` when permitted.
 */
export function evaluateDeliveryBypass(toolName, args, activeTeam) {
    if (!activeTeam)
        return undefined;
    const normalizedName = toolName.trim().toLowerCase();
    if (BYPASS_PR_TOOL_NAMES.has(normalizedName)) {
        return `direct delivery tool "${toolName}" is blocked during an active team; use agent_teams_deliver so delivery gates, repository audit, and verified commit checks run first`;
    }
    if (TERMINAL_TOOL_NAMES.has(normalizedName)) {
        const text = extractCommandText(args);
        for (const rule of BYPASS_COMMAND_PATTERNS) {
            if (rule.pattern.test(text)) {
                return `direct delivery command (${rule.label}) via "${toolName}" is blocked during an active team; use agent_teams_deliver instead`;
            }
        }
    }
    if (normalizedName === 'run_code') {
        const text = extractCommandText(args);
        if (PTC_BYPASS_TOOL_PATTERN.test(text)) {
            return 'direct PR/push tool inside run_code is blocked during an active team; use agent_teams_deliver instead';
        }
        for (const rule of BYPASS_COMMAND_PATTERNS) {
            if (rule.pattern.test(text)) {
                return `direct delivery command (${rule.label}) inside run_code is blocked during an active team; use agent_teams_deliver instead`;
            }
        }
    }
    return undefined;
}
