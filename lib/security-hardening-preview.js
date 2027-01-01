/** Human-reviewable, bounded and redacted approval previews. A preview never approves, executes or authorizes anything by itself. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { redactSecrets } from "./security-audit.js";
import { isPrivateOrSpecialAddress } from "./security-hardening-network.js";
export const MAX_PREVIEW_CHARS = 1800;
export const MAX_PREVIEW_LINES = 36;
export const MAX_PREVIEW_LINE_LENGTH = 160;
const MAX_SOURCE_BYTES = 262_144;
const MAX_DIFF_CELLS = 400_000;
function asRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function firstString(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string')
            return { key, value };
    }
    return undefined;
}
function cleanSingleLine(value, max) {
    const safe = redactSecrets(value);
    const flat = safe.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    const text = flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat;
    return { text, redacted: safe !== value || flat !== safe.trim() };
}
function sanitizeDiffLine(line, maxLineLength) {
    const safe = redactSecrets(line).replace(/\r$/, '').replace(/\u0000/g, '');
    // Redaction can widen a line; bound it so a single minified line cannot dominate the prompt.
    const text = safe.length > maxLineLength ? `${safe.slice(0, maxLineLength - 1)}…` : safe;
    return { text, redacted: safe !== line };
}
function isProbablyBinary(text) { return text.includes('\u0000'); }
function computeLineDiff(oldText, newText) {
    const a = oldText.split('\n');
    const b = newText.split('\n');
    const n = a.length;
    const m = b.length;
    if (n * m > MAX_DIFF_CELLS)
        return undefined;
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            table[i * width + j] = a[i] === b[j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push({ type: 'equal', line: a[i] ?? '', oldIndex: i, newIndex: j });
            i += 1;
            j += 1;
        }
        else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
            ops.push({ type: 'del', line: a[i] ?? '', oldIndex: i, newIndex: j });
            i += 1;
        }
        else {
            ops.push({ type: 'add', line: b[j] ?? '', oldIndex: i, newIndex: j });
            j += 1;
        }
    }
    while (i < n) {
        ops.push({ type: 'del', line: a[i] ?? '', oldIndex: i, newIndex: j });
        i += 1;
    }
    while (j < m) {
        ops.push({ type: 'add', line: b[j] ?? '', oldIndex: i, newIndex: j });
        j += 1;
    }
    return ops;
}
function unifiedDiff(displayPath, oldText, newText, limits) {
    const out = [`--- ${oldText === undefined ? '/dev/null' : `a/${displayPath}`}`, `+++ ${newText === undefined ? '/dev/null' : `b/${displayPath}`}`];
    let truncated = false;
    let redacted = false;
    const push = (line, prefix = '') => {
        if (out.length >= limits.maxLines) {
            truncated = true;
            return false;
        }
        const clean = sanitizeDiffLine(line, limits.maxLineLength);
        if (clean.redacted)
            redacted = true;
        out.push(`${prefix}${clean.text}`);
        return true;
    };
    if ((oldText !== undefined && isProbablyBinary(oldText)) || (newText !== undefined && isProbablyBinary(newText)))
        return { lines: out, truncated: false, redacted: false, note: 'binary content omitted from preview' };
    if (oldText === undefined && newText === undefined)
        return { lines: out, truncated: false, redacted: false, note: 'no textual content available for preview' };
    if (oldText === undefined) {
        const added = (newText ?? '').split('\n');
        push(`@@ -0,0 +1,${added.length} @@`);
        for (const line of added)
            if (!push(line, '+'))
                break;
        return { lines: out, truncated, redacted };
    }
    if (newText === undefined) {
        const removed = oldText.split('\n');
        push(`@@ -1,${removed.length} +0,0 @@`);
        for (const line of removed)
            if (!push(line, '-'))
                break;
        return { lines: out, truncated, redacted };
    }
    const ops = computeLineDiff(oldText, newText);
    if (ops === undefined)
        return { lines: out, truncated: false, redacted: false, note: 'file is too large for a line diff preview' };
    const context = 3;
    const changed = ops.map((op, index) => op.type === 'equal' ? -1 : index).filter(index => index >= 0);
    if (changed.length === 0)
        return { lines: out, truncated: false, redacted: false, note: 'no textual change detected' };
    const ranges = [];
    for (const index of changed) {
        const start = Math.max(0, index - context);
        const end = Math.min(ops.length - 1, index + context);
        const last = ranges[ranges.length - 1];
        if (last !== undefined && start <= last[1] + 1)
            last[1] = Math.max(last[1], end);
        else
            ranges.push([start, end]);
    }
    for (const [start, end] of ranges) {
        const slice = ops.slice(start, end + 1);
        const oldStart = (slice[0]?.oldIndex ?? 0) + 1;
        const newStart = (slice[0]?.newIndex ?? 0) + 1;
        const oldCount = slice.filter(op => op.type !== 'add').length;
        const newCount = slice.filter(op => op.type !== 'del').length;
        if (out.length >= limits.maxLines) {
            truncated = true;
            break;
        }
        out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (const op of slice) {
            if (!push(op.line, op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '))
                break;
        }
    }
    return { lines: out, truncated, redacted };
}
function readBoundedText(path) {
    try {
        if (!existsSync(path) || !statSync(path).isFile())
            return {};
        const size = statSync(path).size;
        if (size > MAX_SOURCE_BYTES)
            return { note: `existing file is ${size} bytes; old content omitted from preview` };
        return { text: readFileSync(path, 'utf8') };
    }
    catch {
        return { note: 'existing file content could not be read for preview' };
    }
}
function displayPath(raw, workspaceRoot) {
    const clean = cleanSingleLine(raw.replace(/\\/g, '/'), 200).text || '(unnamed path)';
    let outside = false;
    if (workspaceRoot !== undefined && raw !== '') {
        try {
            const rel = resolve(workspaceRoot, raw);
            const root = resolve(workspaceRoot);
            outside = !(rel === root || rel.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`));
        }
        catch {
            outside = true;
        }
    }
    return { path: clean, outsideWorkspace: outside };
}
const SENSITIVE_PATH = /(^|\/)(\.env(\.|$)|id_rsa|id_ed25519|\.ssh|\.aws|\.npmrc|\.pypirc|\.git-credentials|credentials(\..*)?$)|(^|\/)\.git\/(hooks|config)|(^|\/)\.github\/workflows|security-(audit|hardening)|team-security/i;
const DELETE_OR_RENAME = /(delete|remove|rename|move)/i;
function parseApplyPatch(input, limits) {
    const out = [];
    let current;
    let truncated = false;
    let redacted = false;
    const flush = () => {
        if (current === undefined)
            return;
        const display = current.path.replace(/\\/g, '/');
        const header = [`--- ${current.kind === 'add' ? '/dev/null' : `a/${display}`}`, `+++ ${current.kind === 'delete' ? '/dev/null' : `b/${display}`}`];
        const body = [];
        for (const raw of current.lines) {
            if (body.length >= limits.maxLines - header.length - 1) {
                truncated = true;
                break;
            }
            const marked = raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' ');
            const prefix = marked ? raw[0] ?? ' ' : '+';
            const clean = sanitizeDiffLine(marked ? raw.slice(1) : raw, limits.maxLineLength);
            if (clean.redacted)
                redacted = true;
            body.push(`${prefix}${clean.text}`);
        }
        out.push({ kind: current.kind, path: display, diff: header.length + 1 + body.length <= limits.maxLines ? [...header, '@@ patch @@', ...body] : header });
    };
    for (const raw of input.split(/\r?\n/)) {
        if (raw.startsWith('*** Begin Patch') || raw.startsWith('*** End Patch') || raw.startsWith('*** End of File')) {
            flush();
            current = undefined;
            continue;
        }
        const file = /^\*\*\* (Add File|Update File|Delete File):\s*(.+?)\s*$/.exec(raw);
        if (file !== null) {
            flush();
            current = { kind: file[1] === 'Add File' ? 'add' : file[1] === 'Delete File' ? 'delete' : 'update', path: file[2] ?? '', lines: [], hunks: 0 };
            continue;
        }
        if (current === undefined)
            continue;
        const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(raw);
        if (move !== null) {
            current.kind = 'update';
            current.path = `${current.path} -> ${move[1] ?? ''}`;
            continue;
        }
        if (raw.startsWith('@@') || raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' '))
            current.lines.push(raw);
    }
    flush();
    return { ops: out, truncated, redacted };
}
function parseRawUnifiedDiff(input, limits) {
    const lines = [];
    let truncated = false;
    let redacted = false;
    for (const raw of input.split(/\r?\n/)) {
        if (!/^(---|\+\+\+|@@|[+-])/.test(raw))
            continue;
        if (lines.length >= limits.maxLines) {
            truncated = true;
            break;
        }
        const clean = sanitizeDiffLine(raw, limits.maxLineLength);
        if (clean.redacted)
            redacted = true;
        lines.push(clean.text);
    }
    return { lines, truncated, redacted };
}
function analyseFileChange(args, toolName, workspaceRoot, limits) {
    const ops = [];
    const signals = [];
    const notes = [];
    let truncated = false;
    let redacted = false;
    const pathValue = firstString(args, ['file_path', 'filePath', 'path', 'target_file', 'filename', 'file'])?.value;
    const head = args.input ?? args.patch;
    const patchString = typeof head === 'string' ? head : undefined;
    if (patchString !== undefined && (patchString.startsWith('*** Begin Patch') || /\.(patch|diff)$/.test(pathValue ?? '') || (toolName.toLowerCase().includes('patch') && patchString.length > 0))) {
        const parsed = parseApplyPatch(patchString, limits);
        if (parsed.ops.length === 0)
            return undefined;
        for (const op of parsed.ops) {
            const shown = displayPath(op.path, workspaceRoot);
            ops.push({ ...op, path: shown.path });
            if (op.kind === 'delete' || op.path.includes(' -> '))
                signals.push('file_delete_or_rename');
            if (shown.outsideWorkspace)
                signals.push('outside_workspace');
            if (SENSITIVE_PATH.test(op.path))
                signals.push('sensitive_path');
        }
        if (parsed.ops.length > 1)
            signals.push('multiple_files');
        return { ops, truncated: parsed.truncated, redacted: parsed.redacted, signals: [...new Set(signals)], notes };
    }
    if (typeof args.diff === 'string' && args.diff.startsWith('---')) {
        const parsed = parseRawUnifiedDiff(args.diff, limits);
        return { ops: [{ kind: 'update', path: displayPath(pathValue ?? '(patch)', workspaceRoot).path, diff: parsed.lines }], truncated: parsed.truncated, redacted: parsed.redacted, signals, notes };
    }
    const oldKey = firstString(args, ['old_string', 'oldText', 'old_text', 'oldString', 'old_str']);
    const newKey = firstString(args, ['new_string', 'newText', 'new_text', 'newString', 'new_str']);
    const contentKey = firstString(args, ['content', 'file_text', 'fileText', 'text', 'contents']);
    const isEditPair = oldKey !== undefined && newKey !== undefined;
    const isContentWrite = contentKey !== undefined && oldKey === undefined;
    const isRemoval = oldKey !== undefined && newKey === undefined && contentKey === undefined;
    const isPureAddition = newKey !== undefined && oldKey === undefined && contentKey === undefined;
    if (!isEditPair && !isContentWrite && !isRemoval && !isPureAddition)
        return undefined;
    if (isEditPair || isRemoval) {
        const shown = displayPath(pathValue ?? '(replacement span)', workspaceRoot);
        if (pathValue !== undefined) {
            if (SENSITIVE_PATH.test(shown.path))
                signals.push('sensitive_path');
            if (shown.outsideWorkspace)
                signals.push('outside_workspace');
        }
        if (isRemoval || DELETE_OR_RENAME.test(toolName))
            signals.push('possible_deletion_or_truncation');
        const previous = oldKey?.value ?? '';
        const next = newKey?.value ?? '';
        const header = pathValue === undefined ? ['--- (previous text)', '+++ (replacement text)', '@@ @@'] : [`--- a/${shown.path}`, `+++ b/${shown.path}`, '@@ @@'];
        const oldLines = previous.split('\n');
        const newLines = next.split('\n');
        if (isProbablyBinary(previous) || isProbablyBinary(next)) {
            signals.push('binary_content_omitted');
            return { ops: [{ kind: 'update', path: shown.path, diff: [...header.slice(0, 2), ' (binary content omitted)'] }], truncated: false, redacted: false, signals: [...new Set(signals)], notes };
        }
        const body = [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)];
        const clean = [];
        for (const line of body) {
            if (clean.length >= limits.maxLines - header.length) {
                truncated = true;
                break;
            }
            const item = sanitizeDiffLine(line, limits.maxLineLength);
            if (item.redacted)
                redacted = true;
            clean.push(item.text);
        }
        return { ops: [{ kind: 'update', path: shown.path, diff: [...header, ...clean] }], truncated, redacted, signals: [...new Set(signals)], notes };
    }
    // Whole-content write / create / str_replace_editor create: diff against the bounded on-disk original when one exists.
    if (pathValue === undefined)
        return undefined;
    const shown = displayPath(pathValue, workspaceRoot);
    if (shown.outsideWorkspace)
        signals.push('outside_workspace');
    if (SENSITIVE_PATH.test(shown.path))
        signals.push('sensitive_path');
    const next = contentKey?.value ?? newKey?.value ?? '';
    const resolved = resolve(workspaceRoot ?? process.cwd(), pathValue);
    let oldText;
    try {
        if (!isAbsolute(pathValue) && workspaceRoot === undefined && process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(pathValue)) { /* resolved against process.cwd() as documented fallback */ }
        const existing = readBoundedText(resolved);
        if (existing.text !== undefined) {
            oldText = existing.text;
            signals.push('overwrite_existing');
        }
        if (existing.note !== undefined)
            notes.push(existing.note);
    }
    catch {
        notes.push('existing file content could not be read for preview');
    }
    if (isProbablyBinary(next)) {
        signals.push('binary_content_omitted');
        notes.push('binary content omitted from preview');
    }
    const diff = unifiedDiff(shown.path, oldText, next, limits);
    redacted = redacted || diff.redacted;
    truncated = truncated || diff.truncated;
    if (diff.note !== undefined)
        notes.push(diff.note);
    return { ops: [{ kind: oldText === undefined ? 'add' : 'update', path: shown.path, diff: diff.lines, ...diff.note === undefined ? {} : { note: diff.note } }], truncated, redacted, signals: [...new Set(signals)], notes };
}
const SHELL_TOOL = /(^|[_:\-.])(bash|pwsh|powershell|shell|sh|zsh|cmd|exec|execute|terminal|command|run_command|run_shell_command)($|[_:\-.])/i;
const SHELL_RISK_RULES = [
    ['pipe_to_shell', /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|\n]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell|iex|invoke-expression|node|python[23]?|cmd)\b/i, 'high'],
    ['download_and_execute', /\b(curl|wget|iwr|irm|downloadstring|downloadfile|bitsadmin|certutil)\b/i, 'high'],
    ['encoded_command', /(?:^|\s)-(?:enc|encodedcommand|e|ec|ea)\s+[A-Za-z0-9+/=]{12,}|frombase64string|base64\s+(?:-d|--decode)/i, 'high'],
    ['recursive_delete', /(?:\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r)[a-z]*\s|\brmdir\s+\/s\b|\bremove-item\b[^\n]*-recurse\b|\bdel\s+\/s\b|\bshutil\.rmtree\b|\brmSync\b[^\n]*recursive|\bRemove-Item\b[^\n]*-Force)/i, 'high'],
    ['privilege_escalation', /\b(sudo|runas|takeown|set-executionpolicy\s+(?:-executionpolicy\s+)?(?:unrestricted|bypass)|icacls\s+\S+\s+\/grant|chmod\s+(?:-[a-z]+\s+)?(?:777|4755|u\+s))\b|start-process\b[^\n]*-verb\s+runas/i, 'high'],
    ['credential_access', /(\.ssh[\\/]id_|id_rsa\b|id_ed25519\b|\/etc\/shadow\b|\.aws[\\/]credentials|\.npmrc\b|\.git-credentials|\.env\b|Login Data|\bcmdkey\b|Get-Credential|find-generic-password|\bsecurity\s+dump-keychain\b|\bprintenv\b|\$env:[A-Z_]*(?:TOKEN|SECRET|KEY|PASSWORD)|process\.env\b)/i, 'high'],
    ['destructive_git', /\bgit\s+(?:push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\s+-[a-z]*f|filter-branch|reflog\s+expire)\b/i, 'high'],
    ['obfuscated_or_hidden', /(-windowstyle\s+hidden\b|-w\s+hidden\b|Invoke-Obfuscation|\[char\]\d+|\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){3,})/i, 'high'],
    ['dynamic_execution', /\b(eval|exec|invoke-expression|iex|child_process|subprocess|os\.system|Start-Process|system\()\b/i, 'medium'],
    ['network_egress', /\b(curl|wget|nc|netcat|ncat|ssh|scp|sftp|ftp|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|npm\s+publish|git\s+push|Send-MailMessage|bitsadmin)\b|https?:\/\//i, 'medium'],
    ['system_path_write', /\b(?:C:\\Windows|System32|\/etc\/|\/usr\/bin|\/usr\/local\/bin|\/bin\/)/i, 'medium'],
    ['compound_or_multiline_command', /(&&|\|\||;|\r?\n)/, 'medium'],
    ['background_or_detached', /(&\s*$|\bnohup\b|\bstart\s+\/b\b|\bStart-Job\b|\bTmux\b)/i, 'medium'],
];
const RISK_ORDER = { low: 0, medium: 1, high: 2 };
function wrapPreviewLines(text, prefix, maxLineLength) {
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
        const clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\r/g, '');
        if (clean.length === 0) {
            out.push(prefix);
            continue;
        }
        for (let offset = 0; offset < clean.length; offset += maxLineLength)
            out.push(`${offset === 0 ? prefix : `${prefix}  `}${clean.slice(offset, offset + maxLineLength)}`);
    }
    return out;
}
function boundPreview(preview, limits, maxChars) {
    const out = [];
    let used = 0;
    let truncated = preview.truncated;
    for (const line of preview.preview) {
        if (out.length >= limits.maxLines) {
            truncated = true;
            break;
        }
        const clean = sanitizeDiffLine(line, limits.maxLineLength).text;
        if (used + clean.length + 1 > maxChars) {
            truncated = true;
            break;
        }
        out.push(clean);
        used += clean.length + 1;
    }
    if (out.length === 0 && truncated)
        out.push('(preview omitted: content exceeds preview bounds)');
    return { ...preview, preview: out, truncated };
}
const PREVIEW_URL_PATTERN = /\b(?:https?|wss?|ftp):\/\/[^\s'"<>\x60)\]}]+/gi;
const PREVIEW_HOST_KEYS = new Set(['host', 'hostname', 'server', 'domain', 'endpoint', 'baseurl', 'base_url']);
const PREVIEW_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$/;
const MAX_PREVIEW_NETWORK_TARGETS = 8;
function looksPrivatePreviewHost(host) {
    const bare = host.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    return isPrivateOrSpecialAddress(bare) || bare.endsWith('.local') || bare.endsWith('.internal') || bare.endsWith('.home.arpa');
}
/** Extract sanitized origins (scheme + host + port, no path/query/credentials) from parsed arguments. Pure inspection. */
function extractPreviewNetworkTargets(value) {
    const targets = [];
    let hasPrivate = false;
    const seen = new Set();
    const add = (target, host) => {
        if (targets.length >= MAX_PREVIEW_NETWORK_TARGETS || seen.has(target))
            return;
        seen.add(target);
        targets.push(target.slice(0, 160));
        if (host !== undefined && looksPrivatePreviewHost(host))
            hasPrivate = true;
    };
    let visited = 0;
    const walk = (node, depth, keyHint) => {
        if (depth > 6 || visited > 120 || targets.length >= MAX_PREVIEW_NETWORK_TARGETS)
            return;
        visited += 1;
        if (typeof node === 'string') {
            const bounded = node.slice(0, 32_768);
            for (const match of bounded.matchAll(PREVIEW_URL_PATTERN)) {
                const raw = (match[0] ?? '').replace(/[.,;:!?]+$/, '');
                if (raw === '')
                    continue;
                try {
                    const url = new URL(raw);
                    if (!['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol) || url.hostname === '')
                        continue;
                    const port = url.port !== '' ? `:${url.port}` : '';
                    add(`${url.protocol}//${url.hostname.toLowerCase()}${port}`, url.hostname);
                }
                catch { /* not a URL */ }
            }
            const hint = keyHint?.toLowerCase();
            const trimmed = bounded.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
            if (hint !== undefined && PREVIEW_HOST_KEYS.has(hint) && trimmed.length <= 260 && !/\s/.test(trimmed) && !trimmed.includes('@') && !trimmed.includes('/')) {
                const hostMatch = PREVIEW_HOST_PATTERN.exec(trimmed);
                if (hostMatch !== null && (trimmed.includes('.') || trimmed.includes(':') || trimmed.toLowerCase() === 'localhost'))
                    add(`host:${trimmed.toLowerCase()}`, trimmed.split(':')[0]);
            }
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node.slice(0, 40))
                walk(item, depth + 1, keyHint);
            return;
        }
        if (node !== null && typeof node === 'object')
            for (const [key, item] of Object.entries(node).slice(0, 80))
                walk(item, depth + 1, key);
    };
    walk(value, 0);
    return { targets, hasPrivate };
}
/** Build a bounded, redacted, plain-text approval preview from a parsed tool call. Pure inspection: reads at most one bounded existing file for overwrite context. */
export function buildApprovalPreview(input, options = {}) {
    const limits = { maxLines: Math.max(4, Math.min(MAX_PREVIEW_LINES, options.maxLines ?? MAX_PREVIEW_LINES)), maxLineLength: Math.max(40, Math.min(MAX_PREVIEW_LINE_LENGTH + 40, options.maxLineLength ?? MAX_PREVIEW_LINE_LENGTH)) };
    const maxChars = Math.max(200, Math.min(3200, options.maxChars ?? 1500));
    const args = asRecord(input.arguments);
    const toolName = cleanSingleLine(input.toolName, 80).text;
    if (args === undefined) {
        return boundPreview({ kind: 'generic', riskLevel: 'medium', riskSignals: ['arguments_unavailable'], summary: `${toolName || 'tool'} request (arguments are not inspectable text)`, preview: ['(arguments unavailable)'], networkTargets: [], truncated: false, redactions: 0 }, limits, maxChars);
    }
    const fileChange = analyseFileChange(args, input.toolName, input.workspaceRoot, limits);
    if (fileChange !== undefined && fileChange.ops.length > 0) {
        const previewLines = [];
        let omittedLines = false;
        let total = 0;
        for (const op of fileChange.ops) {
            const remaining = limits.maxLines - previewLines.length;
            if (remaining <= 2) {
                omittedLines = true;
                break;
            }
            previewLines.push(...op.diff.slice(0, remaining));
            if (op.diff.length > remaining)
                omittedLines = true;
            if (op.note !== undefined) {
                previewLines.push(`# ${op.note}`);
                total += 1;
            }
            total += op.diff.length;
        }
        const signals = [...new Set(fileChange.signals)];
        const high = signals.some(signal => ['file_delete_or_rename', 'sensitive_path', 'outside_workspace', 'possible_deletion_or_truncation'].includes(signal));
        const riskLevel = high ? 'high' : fileChange.ops.every(op => op.kind === 'add') ? 'low' : 'medium';
        const names = fileChange.ops.map(op => op.path).slice(0, 3).join(', ') + (fileChange.ops.length > 3 ? `, +${fileChange.ops.length - 3} more` : '');
        const summary = `${fileChange.ops.length} file change${fileChange.ops.length === 1 ? '' : 's'}: ${names}`;
        return boundPreview({ kind: 'file_change', riskLevel, riskSignals: signals, summary, preview: previewLines, networkTargets: [], truncated: fileChange.truncated || omittedLines || total > limits.maxLines, redactions: fileChange.redacted ? 1 : 0 }, limits, maxChars);
    }
    const command = firstString(args, ['command', 'cmd', 'script', 'commandLine', 'command_line', 'code']) ?? (typeof args.cmd === 'string' ? undefined : undefined);
    const looksLikeShell = command !== undefined && (SHELL_TOOL.test(input.toolName) || Object.keys(args).some(key => ['command', 'cmd', 'script', 'commandLine', 'command_line'].includes(key)));
    if (command !== undefined && looksLikeShell) {
        const safeCommand = redactSecrets(command.value).replace(/\r\n/g, '\n');
        const redacted = safeCommand !== command.value;
        const signals = [];
        let riskLevel = 'low';
        for (const [name, pattern, level] of SHELL_RISK_RULES) {
            if (!pattern.test(safeCommand))
                continue;
            if (name === 'download_and_execute' && !/(\|\s*(sh|bash|zsh|pwsh|powershell|iex|node|python)|&&\s*(sh|bash|pwsh|iex)|;\s*(sh|bash|pwsh|iex)|iex\b|invoke-expression\b|start-process\b|\.\s*\S+\.ps1|\.\s*\S+\.sh)/i.test(safeCommand))
                continue;
            signals.push(name);
            if (RISK_ORDER[level] > RISK_ORDER[riskLevel])
                riskLevel = level;
        }
        if (signals.length === 0)
            signals.push('no_known_high_risk_pattern');
        const targets = extractPreviewNetworkTargets(args);
        if (targets.targets.length > 0) {
            if (!signals.includes('network_egress'))
                signals.push('network_egress');
            if (targets.hasPrivate) {
                if (!signals.includes('private_or_special_network_target'))
                    signals.push('private_or_special_network_target');
                riskLevel = 'high';
            }
        }
        const firstLine = cleanSingleLine(safeCommand, 110).text || '(empty command)';
        const summary = `${firstLine}${safeCommand.length > 110 ? ' …' : ''}`;
        const wrapped = wrapPreviewLines(safeCommand, '$ ', limits.maxLineLength - 2);
        const preview = wrapped.slice(0, limits.maxLines);
        return boundPreview({ kind: 'command', riskLevel, riskSignals: signals, summary, preview, networkTargets: targets.targets, truncated: wrapped.length > limits.maxLines, redactions: redacted ? 1 : 0 }, limits, maxChars);
    }
    // Generic fallback: show only top-level scalar fields, never raw nested arguments or (by default) large content.
    const preview = [];
    for (const [key, value] of Object.entries(args).slice(0, 16)) {
        if (typeof value === 'string') {
            const clean = cleanSingleLine(value, 180);
            preview.push(`${key.replace(/[^A-Za-z0-9_.-]/g, '_')}: ${clean.text}`);
        }
        else if (typeof value === 'number' || typeof value === 'boolean')
            preview.push(`${key.replace(/[^A-Za-z0-9_.-]/g, '_')}: ${String(value)}`);
        else
            preview.push(`${key.replace(/[^A-Za-z0-9_.-]/g, '_')}: [${Array.isArray(value) ? `array(${value.length})` : 'object'}]`);
    }
    if (preview.length === 0)
        preview.push('(no arguments)');
    const genericTargets = extractPreviewNetworkTargets(args);
    const genericSignals = ['generic_arguments_preview'];
    if (genericTargets.targets.length > 0)
        genericSignals.push('network_targets_declared');
    if (genericTargets.hasPrivate)
        genericSignals.push('private_or_special_network_target');
    return boundPreview({ kind: 'generic', riskLevel: genericTargets.hasPrivate ? 'high' : 'medium', riskSignals: genericSignals, summary: `${toolName || 'tool'} request — arguments shown as bounded scalar fields only`, preview, networkTargets: genericTargets.targets, truncated: Object.keys(args).length > 16, redactions: 0 }, limits, maxChars);
}
/** Render a preview as the plain-text suffix of an approval reason. The output is bounded and contains no markup. */
export function formatApprovalPreview(preview) {
    const lines = [`Risk: ${preview.riskLevel}${preview.riskSignals.length > 0 ? ` (${preview.riskSignals.join(', ')})` : ''}`, `Summary: ${preview.summary}`];
    if (preview.networkTargets.length > 0)
        lines.push(`Network targets: ${preview.networkTargets.join(', ')}`);
    if (preview.preview.length > 0) {
        lines.push(preview.truncated ? 'Preview (truncated):' : 'Preview:');
        lines.push(...preview.preview);
    }
    else if (preview.truncated)
        lines.push('Preview: (omitted; content exceeds preview bounds)');
    return lines.join('\n');
}
