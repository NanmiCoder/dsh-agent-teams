import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
/** Bounded built-in actions for the headless CLI runner. No shell is ever used to start a child. */
export const CLI_EXEC_ACTION = 'exec';
export const CLI_DSH_HEADLESS_ACTION = 'dsh.headless';
export const CLI_DEFAULT_EXEC_TIMEOUT_MS = 120_000;
export const CLI_DEFAULT_DSH_TIMEOUT_MS = 600_000;
export const CLI_MAX_TIMEOUT_MS = 3_600_000;
export const CLI_DEFAULT_OUTPUT_BYTES = 16_384;
export const CLI_MIN_OUTPUT_BYTES = 256;
export const CLI_MAX_OUTPUT_BYTES = 49_152;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_ENV_NAME = /(key|token|secret|passw|credential|auth|cookie|private)/i;
const DSH_PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_ENV_NAMES = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'TERM', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'NODE_ENV'];
const EXEC_KEYS = ['command', 'args', 'cwd', 'env', 'secretEnv', 'inheritEnv', 'timeoutMs', 'maxOutputBytes'];
const DSH_KEYS = ['prompt', 'profile', 'sessionId', 'dshHome', 'dshBin', 'cwd', 'env', 'secretEnv', 'inheritEnv', 'timeoutMs', 'maxOutputBytes'];
class InputError extends Error {
}
export function isPlainRecord(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
export function createRedactor(values) {
    const secrets = [...new Set(values.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
    if (secrets.length === 0)
        return (text) => text;
    return (text) => {
        let output = text;
        for (const secret of secrets) {
            if (output.includes(secret))
                output = output.split(secret).join('[REDACTED]');
        }
        return output;
    };
}
function abortReasonOf(signal) {
    const reason = signal.reason;
    if (typeof reason === 'string' && reason.length > 0)
        return reason;
    if (reason instanceof Error && reason.message.length > 0)
        return reason.message;
    return 'aborted';
}
function integerIn(value, name, min, max) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
        throw new InputError(name + ' must be an integer between ' + String(min) + ' and ' + String(max));
    return value;
}
function expectOnly(value, allowed, label) {
    for (const key of Object.keys(value))
        if (!allowed.includes(key))
            throw new InputError(label + ' has an unsupported field: ' + key);
}
function requireString(value, name, min, max) {
    if (typeof value !== 'string' || value.length < min || value.length > max)
        throw new InputError(name + ' must be a string of ' + String(min) + '..' + String(max) + ' characters');
    if (value.includes('\u0000'))
        throw new InputError(name + ' must not contain NUL characters');
    return value;
}
function optionalString(value, name, min, max) {
    if (value === undefined)
        return undefined;
    return requireString(value, name, min, max);
}
function optionalBoolean(value, name, fallback) {
    if (value === undefined)
        return fallback;
    if (typeof value !== 'boolean')
        throw new InputError(name + ' must be a boolean');
    return value;
}
function parseTimeout(value, fallback) {
    if (value === undefined)
        return fallback;
    return integerIn(value, 'timeoutMs', 100, CLI_MAX_TIMEOUT_MS);
}
function parseMaxOutput(value, fallback) {
    if (value === undefined)
        return fallback;
    return integerIn(value, 'maxOutputBytes', CLI_MIN_OUTPUT_BYTES, CLI_MAX_OUTPUT_BYTES);
}
function resolveWorkspaceCwd(workspace, value) {
    const root = resolve(workspace);
    const raw = optionalString(value, 'cwd', 1, 4096);
    if (raw === undefined)
        return root;
    const cwd = resolve(root, raw);
    const rel = relative(root, cwd);
    if (rel.startsWith('..') || isAbsolute(rel))
        throw new InputError('cwd must stay inside the workspace');
    let directory = false;
    try {
        directory = statSync(cwd).isDirectory();
    }
    catch {
        directory = false;
    }
    if (!directory)
        throw new InputError('cwd does not exist or is not a directory inside the workspace');
    return cwd;
}
function prepareEnvironment(input, baseEnv, extra = {}) {
    const inherit = optionalBoolean(input.inheritEnv, 'inheritEnv', true);
    const env = {};
    if (inherit) {
        for (const [name, value] of Object.entries(baseEnv))
            if (typeof value === 'string')
                env[name] = value;
    }
    else {
        for (const name of SAFE_ENV_NAMES) {
            const value = baseEnv[name];
            if (typeof value === 'string')
                env[name] = value;
        }
    }
    const secrets = new Set();
    if (input.env !== undefined) {
        if (!isPlainRecord(input.env))
            throw new InputError('env must be an object of {NAME: {fromEnv: "SOURCE"}} secret references');
        const entries = Object.entries(input.env);
        if (entries.length > 64)
            throw new InputError('env accepts at most 64 references');
        for (const [name, reference] of entries) {
            if (!ENV_NAME.test(name))
                throw new InputError('env name is not a valid environment variable name: ' + name);
            if (!isPlainRecord(reference))
                throw new InputError('env.' + name + ' must be {fromEnv: "SOURCE"}; literal secret values are not accepted in templates');
            expectOnly(reference, ['fromEnv'], 'env.' + name);
            const sourceName = requireString(reference.fromEnv, 'env.' + name + '.fromEnv', 1, 128);
            if (!ENV_NAME.test(sourceName))
                throw new InputError('env.' + name + '.fromEnv is not a valid environment variable name');
            const sourceValue = baseEnv[sourceName];
            if (typeof sourceValue !== 'string' || sourceValue.length === 0)
                throw new InputError('required environment variable is not set: ' + sourceName);
            env[name] = sourceValue;
            secrets.add(sourceValue);
        }
    }
    let referenced = [];
    if (input.secretEnv !== undefined) {
        if (!Array.isArray(input.secretEnv) || input.secretEnv.length > 64)
            throw new InputError('secretEnv must be an array of at most 64 environment variable names');
        referenced = input.secretEnv;
        for (const item of referenced) {
            const name = requireString(item, 'secretEnv[]', 1, 128);
            if (!ENV_NAME.test(name))
                throw new InputError('secretEnv contains an invalid environment variable name: ' + name);
            const value = env[name];
            if (typeof value === 'string' && value.length > 0)
                secrets.add(value);
        }
    }
    for (const [name, value] of Object.entries(env))
        if (SECRET_ENV_NAME.test(name) && value.length >= 4)
            secrets.add(value);
    for (const [name, value] of Object.entries(extra))
        env[name] = value;
    return { env, secrets: [...secrets] };
}
/** Preflight credential references for CLI-owned exec/dsh.headless steps before anything is persisted or echoed. */
export function credentialReferenceProblem(raw, label = 'run') {
    if (!isPlainRecord(raw))
        return undefined;
    const steps = raw.steps !== undefined ? raw.steps : isPlainRecord(raw.run) ? raw.run.steps : undefined;
    if (!Array.isArray(steps))
        return undefined;
    for (let index = 0; index < steps.length; index++) {
        const step = steps[index];
        if (!isPlainRecord(step) || !isPlainRecord(step.input) || step.input.env === undefined)
            continue;
        if (step.action !== CLI_EXEC_ACTION && step.action !== CLI_DSH_HEADLESS_ACTION)
            continue;
        const field = label + '.steps[' + String(index) + '].input.env';
        const env = step.input.env;
        if (!isPlainRecord(env))
            return field + ' must be an object of {NAME: {fromEnv: "SOURCE"}} references; literal secret values are not accepted in templates';
        for (const [name, reference] of Object.entries(env)) {
            if (!isPlainRecord(reference) || Object.keys(reference).some((key) => key !== 'fromEnv') || typeof reference.fromEnv !== 'string' || reference.fromEnv.length === 0) {
                return field + '.' + name + ' must be {fromEnv: "SOURCE"}; literal secret values are not accepted in templates';
            }
        }
    }
    return undefined;
}
/** Resolve the real DSH CLI entry. Explicit values are authoritative and fail closed when missing. */
export function resolveDshBin(options = {}) {
    const base = options.workspace === undefined ? process.cwd() : resolve(options.workspace);
    const explicit = options.input ?? options.cli ?? options.env?.DSH_BIN;
    let candidate;
    let origin;
    if (explicit !== undefined && explicit.trim().length > 0) {
        candidate = resolve(base, explicit.trim());
        origin = 'configured DSH CLI entry';
    }
    else {
        try {
            const require = createRequire(import.meta.url);
            const pkg = require.resolve('@deepseek-ai/dsh/package.json');
            candidate = resolve(dirname(pkg), 'lib', 'bin.js');
            origin = 'resolved @deepseek-ai/dsh package';
        }
        catch {
            throw new InputError('cannot locate the DSH CLI entry (lib/bin.js); pass --dsh-bin, set DSH_BIN, or declare @deepseek-ai/dsh');
        }
    }
    if (/\.(?:cmd|bat|ps1)$/i.test(candidate))
        throw new InputError('the DSH CLI entry must be a JavaScript file (lib/bin.js) or native executable, not a shell shim');
    let isFile = false;
    try {
        isFile = existsSync(candidate) && statSync(candidate).isFile();
    }
    catch {
        isFile = false;
    }
    if (!isFile)
        throw new InputError(origin + ' was not found: ' + candidate);
    return candidate;
}
function runChild(spec) {
    return new Promise((resolveOutcome) => {
        const signal = spec.signal;
        if (signal.aborted) {
            resolveOutcome({ code: null, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: true, abortReason: abortReasonOf(signal) });
            return;
        }
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let abortReason;
        let spawnError;
        let child;
        let timer;
        let killFallback;
        let forceKillTimer;
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutSize = 0;
        let stderrSize = 0;
        let stdoutTruncated = false;
        let stderrTruncated = false;
        const finish = (code, sig) => {
            if (settled)
                return;
            settled = true;
            if (timer !== undefined)
                clearTimeout(timer);
            if (killFallback !== undefined)
                clearTimeout(killFallback);
            if (forceKillTimer !== undefined)
                clearTimeout(forceKillTimer);
            signal.removeEventListener('abort', onAbort);
            resolveOutcome({
                code, signal: sig,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'),
                stdoutTruncated, stderrTruncated, timedOut, aborted, ...(abortReason !== undefined ? { abortReason } : {}),
                ...(spawnError !== undefined ? { spawnError } : {}),
            });
        };
        const terminate = () => {
            if (child === undefined)
                return;
            try {
                if (child.exitCode === null && child.signalCode === null) {
                    if (process.platform === 'win32' && child.pid !== undefined) {
                        try {
                            const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                            killer.on('error', () => { try {
                                child?.kill();
                            }
                            catch { /* ignore */ } });
                        }
                        catch {
                            try {
                                child.kill();
                            }
                            catch { /* ignore */ }
                        }
                        try {
                            child.kill();
                        }
                        catch { /* ignore */ }
                    }
                    else {
                        try {
                            child.kill('SIGTERM');
                        }
                        catch { /* ignore */ }
                        forceKillTimer = setTimeout(() => { try {
                            if (child !== undefined && child.exitCode === null)
                                child.kill('SIGKILL');
                        }
                        catch { /* ignore */ } }, 2000);
                        forceKillTimer.unref?.();
                    }
                }
            }
            catch { /* ignore */ }
            if (killFallback === undefined) {
                killFallback = setTimeout(() => {
                    try {
                        child?.stdout?.destroy();
                    }
                    catch { /* ignore */ }
                    try {
                        child?.stderr?.destroy();
                    }
                    catch { /* ignore */ }
                    if (child !== undefined)
                        finish(child.exitCode, child.signalCode);
                }, 8000);
                killFallback.unref?.();
            }
        };
        const onAbort = () => { aborted = true; abortReason = abortReasonOf(signal); terminate(); };
        try {
            child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        }
        catch (error) {
            spawnError = error instanceof Error ? error : new Error(String(error));
            finish(null, null);
            return;
        }
        const collect = (stream, chunks, truncated, sizeOf, grow) => {
            if (stream === null)
                return;
            stream.on('data', (chunk) => {
                const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                const remaining = spec.maxOutputBytes - sizeOf();
                if (remaining <= 0) {
                    truncated(true);
                    return;
                }
                let slice = buffer;
                if (slice.length > remaining) {
                    truncated(true);
                    slice = slice.subarray(0, remaining);
                }
                if (slice.length > 0) {
                    chunks.push(Buffer.from(slice));
                    grow(slice.length);
                }
            });
        };
        collect(child.stdout, stdoutChunks, (value) => { stdoutTruncated = value; }, () => stdoutSize, (by) => { stdoutSize += by; });
        collect(child.stderr, stderrChunks, (value) => { stderrTruncated = value; }, () => stderrSize, (by) => { stderrSize += by; });
        child.stdin?.on('error', () => { });
        try {
            child.stdin?.end(spec.stdin, 'utf8');
        }
        catch { /* ignore */ }
        child.once('error', (error) => { spawnError = error; finish(null, null); });
        child.once('close', (code, sig) => { finish(code, sig); });
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => { timedOut = true; terminate(); }, spec.timeoutMs);
    });
}
function tail(text, max) {
    const trimmed = text.trim();
    return trimmed.length > max ? '...' + trimmed.slice(-max) : trimmed;
}
function describeFailure(prefix, outcome, redact) {
    if (outcome.spawnError !== undefined)
        return redact(prefix + ' failed to start: ' + outcome.spawnError.message);
    if (outcome.aborted)
        return redact('interrupted (' + (outcome.abortReason ?? 'aborted') + ')');
    if (outcome.timedOut)
        return redact(prefix + ' timed out');
    const how = outcome.code !== null ? 'exited with code ' + String(outcome.code) : 'terminated by signal ' + String(outcome.signal ?? 'unknown');
    const detail = tail(redact(outcome.stderr), 1200);
    return redact(prefix + ' ' + how + (detail.length > 0 ? ': ' + detail : ''));
}
function completedOutput(outcome, redact, extra = {}) {
    return {
        ...extra,
        exitCode: outcome.code ?? -1,
        signal: outcome.signal,
        stdout: redact(outcome.stdout),
        stderr: redact(outcome.stderr),
        truncated: { stdout: outcome.stdoutTruncated, stderr: outcome.stderrTruncated },
    };
}
async function executeExec(context, options, baseEnv) {
    const raw = context.step.input === undefined || context.step.input === null ? {} : context.step.input;
    if (!isPlainRecord(raw))
        throw new InputError('input must be a JSON object');
    expectOnly(raw, EXEC_KEYS, 'exec input');
    const workspace = resolve(options.workspace);
    const command = requireString(raw.command, 'command', 1, 1024);
    if (command.trim().length === 0)
        throw new InputError('command must not be empty');
    const args = [];
    if (raw.args !== undefined) {
        if (!Array.isArray(raw.args) || raw.args.length > 256)
            throw new InputError('args must be an array of at most 256 strings');
        let total = 0;
        for (const item of raw.args) {
            const arg = requireString(item, 'args[]', 0, 32_768);
            total += arg.length;
            args.push(arg);
        }
        if (total > 131_072)
            throw new InputError('args are too long');
    }
    const cwd = resolveWorkspaceCwd(workspace, raw.cwd);
    const timeoutMs = parseTimeout(raw.timeoutMs, options.defaultTimeoutMs ?? CLI_DEFAULT_EXEC_TIMEOUT_MS);
    const maxOutputBytes = parseMaxOutput(raw.maxOutputBytes, options.maxOutputBytes ?? CLI_DEFAULT_OUTPUT_BYTES);
    const prepared = prepareEnvironment(raw, baseEnv);
    const redact = createRedactor(prepared.secrets);
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted)
        return { status: 'failed', error: redact('interrupted (' + abortReasonOf(signal) + ') before start'), retryable: true };
    const outcome = await runChild({ command, args, cwd, env: prepared.env, timeoutMs, maxOutputBytes, signal, stdin: '' });
    if (outcome.spawnError !== undefined || outcome.aborted || outcome.timedOut || outcome.code !== 0) {
        const message = describeFailure('command', outcome, redact);
        return { status: 'failed', error: outcome.timedOut && !outcome.aborted && outcome.spawnError === undefined ? message + ' after ' + String(timeoutMs) + 'ms' : message, retryable: outcome.aborted || outcome.timedOut };
    }
    return { status: 'completed', output: completedOutput(outcome, redact) };
}
async function executeDshHeadless(context, options, baseEnv) {
    const raw = context.step.input === undefined || context.step.input === null ? {} : context.step.input;
    if (!isPlainRecord(raw))
        throw new InputError('input must be a JSON object');
    expectOnly(raw, DSH_KEYS, 'dsh.headless input');
    const workspace = resolve(options.workspace);
    const prompt = requireString(raw.prompt, 'prompt', 1, 200_000);
    if (prompt.trim().length === 0)
        throw new InputError('prompt must not be empty');
    const profile = optionalString(raw.profile, 'profile', 1, 64) ?? 'headless';
    if (!DSH_PROFILE.test(profile))
        throw new InputError('profile must match ' + String(DSH_PROFILE));
    const sessionId = optionalString(raw.sessionId, 'sessionId', 1, 128);
    if (sessionId !== undefined && !SESSION_ID.test(sessionId))
        throw new InputError('sessionId must match ' + String(SESSION_ID));
    const dshHomeRaw = optionalString(raw.dshHome, 'dshHome', 1, 4096);
    const cwd = resolveWorkspaceCwd(workspace, raw.cwd);
    const timeoutMs = parseTimeout(raw.timeoutMs, options.defaultDshTimeoutMs ?? CLI_DEFAULT_DSH_TIMEOUT_MS);
    const maxOutputBytes = parseMaxOutput(raw.maxOutputBytes, options.maxOutputBytes ?? CLI_DEFAULT_OUTPUT_BYTES);
    const extra = {};
    if (dshHomeRaw !== undefined)
        extra.DSH_HOME = resolve(workspace, dshHomeRaw);
    const prepared = prepareEnvironment(raw, baseEnv, extra);
    const redact = createRedactor(prepared.secrets);
    const inputBin = optionalString(raw.dshBin, 'dshBin', 1, 4096);
    const cliBin = options.dshBin === undefined ? undefined : optionalString(options.dshBin, 'dshBin', 1, 4096);
    const entry = resolveDshBin({ ...(inputBin !== undefined ? { input: resolve(workspace, inputBin) } : {}), ...(cliBin !== undefined ? { cli: resolve(workspace, cliBin) } : {}), env: baseEnv, workspace });
    const dshArgs = ['--profile', profile, ...(sessionId !== undefined ? ['--session-id', sessionId] : []), '-'];
    const isScript = /\.(?:js|mjs|cjs)$/i.test(entry);
    const command = isScript ? process.execPath : entry;
    const args = isScript ? [entry, ...dshArgs] : dshArgs;
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted)
        return { status: 'failed', error: redact('interrupted (' + abortReasonOf(signal) + ') before start'), retryable: true };
    const outcome = await runChild({ command, args, cwd, env: prepared.env, timeoutMs, maxOutputBytes, signal, stdin: prompt });
    if (outcome.spawnError !== undefined || outcome.aborted || outcome.timedOut || outcome.code !== 0) {
        const message = describeFailure('dsh headless', outcome, redact);
        return { status: 'failed', error: outcome.timedOut && !outcome.aborted && outcome.spawnError === undefined ? message + ' after ' + String(timeoutMs) + 'ms' : message, retryable: outcome.aborted || outcome.timedOut };
    }
    return { status: 'completed', output: completedOutput(outcome, redact, { action: CLI_DSH_HEADLESS_ACTION, profile }) };
}
/**
 * Create the explicit bounded executor used by the CLI worker. Supported actions are exactly
 * 'exec' (spawn without a shell, cwd confined to the workspace) and 'dsh.headless' (one
 * non-interactive DSH profile run). Secrets never appear in returned results or errors:
 * explicitly referenced env values and secret-looking environment variables are redacted.
 */
export function createCliExecutor(options) {
    const baseEnv = options.env ?? process.env;
    return async (context) => {
        try {
            if (context.step.action === CLI_EXEC_ACTION)
                return await executeExec(context, options, baseEnv);
            if (context.step.action === CLI_DSH_HEADLESS_ACTION)
                return await executeDshHeadless(context, options, baseEnv);
            return { status: 'failed', error: 'unsupported action: ' + context.step.action, retryable: false };
        }
        catch (error) {
            if (error instanceof InputError)
                return { status: 'failed', error: 'invalid input for ' + context.step.action + ': ' + error.message, retryable: false };
            const message = error instanceof Error ? error.message : String(error);
            return { status: 'failed', error: 'executor setup failed: ' + message, retryable: false };
        }
    };
}
