/**
 * Monotonic delivery-bypass guard and active-team session registry.
 *
 * Prevents captains and members from bypassing `agent_teams_deliver` via direct
 * terminal commands (`git push`, `gh pr ...`, `gh api ...`, `dsh-push`,
 * scripting HTTP writes), `dsh-github-bot` tools (`pr_create`, `pr_merge`,
 * `pr_update`, `review_post`), MCP GitHub tools, or `run_code` while an
 * AgentTeams team is active.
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
const HTTP_FETCH_TOOL_NAMES = new Set([
    'web_fetch',
    'http_request',
    'fetch',
]);
const BYPASS_PR_TOOL_NAMES = new Set([
    // Live dsh-github-bot write tools
    'pr_create',
    'pr_merge',
    'pr_update',
    'review_post',
    // Standard / MCP GitHub write tools
    'create_pull_request',
    'merge_pull_request',
    'update_pull_request',
    'github_create_pr',
    'gh_pr_create',
    'agent_pr',
    'push_files',
    'create_or_update_file',
    'create_branch',
    'git_push',
    'create_ref',
    'update_ref',
]);
const BYPASS_TOOL_NAME_PATTERN = /(?:^|[_:/.-])(?:pr_create|pr_merge|pr_update|review_post|create_pull_request|merge_pull_request|update_pull_request|push_files|create_or_update_file|github_create_pr|gh_pr_create|agent_pr|create_branch|git_push|create_ref|update_ref)$/i;
const PTC_BYPASS_TOOL_PATTERN = /\btools\.(?:pr_create|pr_merge|pr_update|review_post|create_pull_request|merge_pull_request|update_pull_request|github_create_pr|gh_pr_create|agent_pr|push_files|create_or_update_file|create_branch|git_push|create_ref|update_ref)\s*\(/i;
const GIT_FLAGS_WITH_VALUE = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--exec-path',
    '--super-prefix',
    '--config-env',
]);
const GH_PR_WRITE_ACTIONS = new Set(['create', 'merge', 'ready', 'edit', 'review', 'comment', 'close', 'reopen']);
const GH_RELEASE_WRITE_ACTIONS = new Set(['create', 'upload', 'delete', 'edit']);
const GH_REPO_WRITE_ACTIONS = new Set(['sync', 'create', 'delete', 'edit']);
const GH_API_WRITE_PATH_PATTERN = /\/(?:pulls|git\/refs|git\/commits|git\/trees|git\/blobs|merges|contents|releases|branches)\b/i;
const GITHUB_API_HOST_PATTERN = /(?:api\.github\.com|uploads\.github\.com)/i;
const HTTP_MUTATING_METHOD_PATTERN = /\b(?:POST|PUT|PATCH|DELETE)\b/i;
const HTTP_CURL_MUTATING_FLAGS = /(?:^|\s)(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE)|--method(?:=|\s+)(?:POST|PUT|PATCH|DELETE)|-d\b|--data(?:-\w+)?\b|-F\b|--form\b)/i;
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
function tokenizeSegment(segment) {
    const tokens = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/gu) ?? [];
    return tokens.map((token) => ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))
        ? token.slice(1, -1)
        : token));
}
function stripLeadingEnvPrefix(tokens) {
    let idx = 0;
    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (tok === 'env' || tok === 'command' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
            idx += 1;
            continue;
        }
        break;
    }
    return tokens.slice(idx);
}
function detectGitHubOrPushBypassInCommand(text) {
    if (/\bdsh-push\b/i.test(text))
        return 'dsh-push';
    const segments = text.split(/(?:&&|\|\||;|\||\r?\n)/u);
    for (const rawSegment of segments) {
        const tokens = stripLeadingEnvPrefix(tokenizeSegment(rawSegment.trim()));
        if (tokens.length === 0)
            continue;
        const bin = tokens[0].split('/').pop()?.toLowerCase() ?? '';
        if (bin === 'git') {
            let i = 1;
            while (i < tokens.length) {
                const arg = tokens[i];
                if (GIT_FLAGS_WITH_VALUE.has(arg)) {
                    i += 2;
                    continue;
                }
                if (arg.startsWith('-')) {
                    i += 1;
                    continue;
                }
                const sub = arg.toLowerCase();
                if (sub === 'push' || sub === 'send-pack') {
                    return `git ${sub}`;
                }
                break;
            }
        }
        if (bin === 'gh') {
            const sub = tokens[1]?.toLowerCase() ?? '';
            const action = tokens[2]?.toLowerCase() ?? '';
            if (sub === 'pr' && GH_PR_WRITE_ACTIONS.has(action))
                return `gh pr ${action}`;
            if (sub === 'release' && GH_RELEASE_WRITE_ACTIONS.has(action))
                return `gh release ${action}`;
            if (sub === 'repo' && GH_REPO_WRITE_ACTIONS.has(action))
                return `gh repo ${action}`;
            if (sub === 'api') {
                const joined = tokens.slice(2).join(' ');
                if (GH_API_WRITE_PATH_PATTERN.test(joined))
                    return 'gh api write path';
                if (/\bgraphql\b/i.test(joined) && /\bmutation\b/i.test(joined))
                    return 'gh api graphql mutation';
                for (let i = 2; i < tokens.length; i += 1) {
                    const t = tokens[i];
                    if (t === '-f' || t === '-F' || t.startsWith('--field') || t.startsWith('--raw-field') || t.startsWith('--input')) {
                        return 'gh api write payload';
                    }
                    if (t === '-X' || t === '--method') {
                        const method = tokens[i + 1]?.toUpperCase() ?? '';
                        if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
                            return `gh api ${method}`;
                        }
                    }
                    else if (/^--method=(?:POST|PUT|PATCH|DELETE)$/i.test(t)) {
                        return 'gh api write method';
                    }
                }
            }
        }
    }
    if (GITHUB_API_HOST_PATTERN.test(text)) {
        if (HTTP_MUTATING_METHOD_PATTERN.test(text) || GH_API_WRITE_PATH_PATTERN.test(text) || HTTP_CURL_MUTATING_FLAGS.test(text) || /\bmutation\b/i.test(text)) {
            return 'HTTP GitHub API write';
        }
    }
    return undefined;
}
function detectHttpToolBypass(args) {
    if (typeof args !== 'object' || args === null)
        return undefined;
    const serialized = JSON.stringify(args);
    if (!/(?:api\.github\.com|uploads\.github\.com|github\.com)/i.test(serialized))
        return undefined;
    if (HTTP_MUTATING_METHOD_PATTERN.test(serialized) || GH_API_WRITE_PATH_PATTERN.test(serialized) || /\bmutation\b/i.test(serialized)) {
        return 'HTTP GitHub write request';
    }
    return undefined;
}
/**
 * Evaluate whether a tool call attempts to bypass `agent_teams_deliver`.
 * Returns a denial reason when blocked, or `undefined` when permitted.
 */
export function evaluateDeliveryBypass(toolName, args, activeTeam) {
    if (!activeTeam)
        return undefined;
    const normalizedName = toolName.trim().toLowerCase();
    if (BYPASS_PR_TOOL_NAMES.has(normalizedName) || BYPASS_TOOL_NAME_PATTERN.test(normalizedName)) {
        return `direct delivery tool "${toolName}" is blocked during an active team; use agent_teams_deliver so delivery gates, repository audit, and verified commit checks run first`;
    }
    if (HTTP_FETCH_TOOL_NAMES.has(normalizedName)) {
        const reason = detectHttpToolBypass(args);
        if (reason !== undefined) {
            return `direct delivery channel (${reason}) via "${toolName}" is blocked during an active team; use agent_teams_deliver instead`;
        }
    }
    if (TERMINAL_TOOL_NAMES.has(normalizedName)) {
        const text = extractCommandText(args);
        const reason = detectGitHubOrPushBypassInCommand(text);
        if (reason !== undefined) {
            return `direct delivery command (${reason}) via "${toolName}" is blocked during an active team; use agent_teams_deliver instead`;
        }
    }
    if (normalizedName === 'run_code') {
        const text = extractCommandText(args);
        if (PTC_BYPASS_TOOL_PATTERN.test(text)) {
            return 'direct PR/push tool inside run_code is blocked during an active team; use agent_teams_deliver instead';
        }
        const reason = detectGitHubOrPushBypassInCommand(text);
        if (reason !== undefined) {
            return `direct delivery command (${reason}) inside run_code is blocked during an active team; use agent_teams_deliver instead`;
        }
    }
    return undefined;
}
