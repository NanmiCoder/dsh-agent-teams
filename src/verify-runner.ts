/**
 * Deterministic server-side verification command runner.
 *
 * Runs declared `verify` commands inside the isolated worktree with live/prod
 * database and release credentials stripped, computes stdout/stderr SHA-256
 * digests, detects skipped or NOT_RUN mandatory tests, and caches clean-commit
 * passes by `(command, commitSha)`.
 * @module dsh-agent-teams/verify-runner
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { CommandResult } from './types.ts'

const STRIPPED_ENV_KEYS = new Set([
  'DATABASE_URL',
  'PROD_DATABASE_URL',
  'LIVE_DATABASE_URL',
  'MYSQL_PROD_URL',
  'PG_PROD_URL',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
])

const STRIPPED_ENV_PATTERNS: readonly RegExp[] = [
  /^(?:PROD|LIVE)_.*(?:DB|DATABASE|MYSQL|PG|MARIADB|SQL|TOKEN|KEY|SECRET|PASSWORD)/iu,
  /^(?:MYSQL|PG|MARIADB)_PROD_/iu,
]

const NOT_RUN_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bNOT_RUN\b/i,
  /\bENV_BLOCKED\b/i,
  /\bMTSF_TEST_DATABASE_URL\b[^\n]*(?:not set|missing|unset)/i,
  /\btest environment (?:is )?not available\b/i,
  /\bno test files found\b/i,
]

/** Strip live/prod DB and release credentials from verify subprocess env. */
export function sanitizeVerifyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (STRIPPED_ENV_KEYS.has(key)) continue
    if (STRIPPED_ENV_PATTERNS.some(pattern => pattern.test(key))) continue
    sanitized[key] = value
  }
  return sanitized
}

function parseSkippedCount(output: string): number | undefined {
  const patterns = [
    /\b(\d+)\s+skipped\b/i,
    /\bskipped\s*[:=]\s*(\d+)\b/i,
    /^#\s*skipped\s+(\d+)\b/im,
  ]
  for (const pattern of patterns) {
    const match = output.match(pattern)
    if (match?.[1] !== undefined) {
      const count = Number(match[1])
      if (Number.isSafeInteger(count) && count >= 0) return count
    }
  }
  return undefined
}

function parsePassedCount(output: string): number | undefined {
  const patterns = [
    /\b(\d+)\s+passed\b/i,
    /\bpass(?:ed)?\s*[:=]\s*(\d+)\b/i,
    /^#\s*pass\s+(\d+)\b/im,
  ]
  for (const pattern of patterns) {
    const match = output.match(pattern)
    if (match?.[1] !== undefined) {
      const count = Number(match[1])
      if (Number.isSafeInteger(count) && count >= 0) return count
    }
  }
  return undefined
}

function compactOutputSummary(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').trim()
  if (combined === '') return '(no output)'
  return combined.length <= 600 ? combined : `...${combined.slice(-597)}`
}

async function execVerifyShell(
  cwd: string,
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-lc', command], {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) })
        return
      }
      const code = typeof (error as { code?: unknown }).code === 'number'
        ? (error as { code: number }).code
        : 1
      resolve({
        exitCode: code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr || error.message || ''),
      })
    })
  })
}

export interface VerifyRunnerOptions {
  headSha?: string
  cleanWorktree?: boolean
  priorRuns?: readonly CommandResult[]
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Execute mandatory verification commands server-side in the isolated worktree.
 * Cached clean-commit passes are reused without re-running on identical commits.
 */
export async function runTaskVerifyCommands(
  worktreePath: string,
  commands: readonly string[],
  options: VerifyRunnerOptions = {},
): Promise<CommandResult[]> {
  const env = sanitizeVerifyEnv(options.env)
  const timeoutMs = options.timeoutMs ?? 120_000
  const results: CommandResult[] = []

  for (const command of commands) {
    if (options.headSha !== undefined && options.cleanWorktree === true && options.priorRuns !== undefined) {
      const hit = options.priorRuns.find((entry) => (
        entry.command === command
        && entry.commitSha === options.headSha
        && entry.serverVerified === true
        && entry.status === 'passed'
      ))
      if (hit !== undefined) {
        results.push({ ...hit, cached: true })
        continue
      }
    }

    const run = await execVerifyShell(worktreePath, command, env, timeoutMs)
    const combined = `${run.stdout}\n${run.stderr}`
    const outputSha256 = createHash('sha256').update(combined, 'utf8').digest('hex')
    const skippedTests = parseSkippedCount(combined)
    const passedTests = parsePassedCount(combined)
    const notRunSignal = NOT_RUN_OUTPUT_PATTERNS.some(pattern => pattern.test(combined))
      || (skippedTests !== undefined && skippedTests > 0 && (passedTests === undefined || passedTests === 0))

    let status: CommandResult['status']
    if (run.exitCode === 0) {
      status = notRunSignal ? 'not_run' : 'passed'
    } else {
      status = notRunSignal ? 'not_run' : 'failed'
    }

    results.push({
      command,
      status,
      exitCode: run.exitCode,
      evidence: compactOutputSummary(run.stdout, run.stderr),
      outputSha256,
      ...options.headSha === undefined ? {} : { commitSha: options.headSha },
      serverVerified: true,
      cached: false,
      ...skippedTests === undefined ? {} : { skippedTests },
      executedAt: Date.now(),
    })
  }

  return results
}
