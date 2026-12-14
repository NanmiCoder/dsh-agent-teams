import { execFile } from 'node:child_process'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { canDeclareDelivery, classifyChangedPath, normalizeWorkspacePath, taskKindOf, type DeliveryAudit } from './quality-gates.ts'
import type { RepositoryBase, TaskRepository, TeamState, TeamTask } from './types.ts'

const FULL_SHA = /^[0-9a-f]{40}$/u

export interface RepositoryAudit {
  ok: boolean
  blockers: string[]
  baseSha: string
  headSha: string
  commitCount: number
  actualChangedPaths: string[]
}

async function git(root: string, args: readonly string[]): Promise<string> {
  return new Promise((done, reject) => {
    execFile('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error !== null) {
        const detail = String(stderr || stdout || error.message).trim()
        reject(new Error(`git ${args.join(' ')} failed in ${root}: ${detail}`))
        return
      }
      done(stdout.trim())
    })
  })
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned === '' ? 'task' : cleaned.slice(0, 80)
}

function nullSeparated(value: string): string[] {
  return value.split('\0').map(item => item.trim()).filter(item => item !== '')
}

function sortedUnique(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort((left, right) => left.localeCompare(right))
}

/** DSH runtime/state/configuration must never become customer-repository content. */
export function isDshInfrastructurePath(path: string): boolean {
  const normalized = normalizeWorkspacePath(path)
  if (normalized === undefined) return true
  const segments = normalized.split('/')
  const base = segments[segments.length - 1] ?? ''
  if (segments.some(segment => ['.agent-teams', '.dsh', '.code-security', '.worktree', '.wip-backups'].includes(segment))) return true
  if (['cordis.yml', 'cordis.yaml', 'cordis.patch.yml', 'cordis.patch.yaml'].includes(base.toLowerCase())) return true
  if (/^dsh[.-](?:config|patch|profile|state)/iu.test(base)) return true
  if (/^(?:DSH|AGENT[-_]TEAMS)[-_].*\.md$/u.test(base)) return true
  const joined = segments.join('/')
  return joined.includes('node_modules/@deepseek-ai/') || joined.includes('node_modules/@nanmicoder/dsh-')
}

/**
 * Resolve a base ref to a full commit without trusting a member-supplied SHA.
 * The repository root and captain workspace offset are retained so declarations
 * remain workspace-relative even when the captain starts in a subdirectory.
 */
export async function resolveRepositoryBase(workspace: string, baseRef: string): Promise<RepositoryBase> {
  return resolveRepositoryBaseAt(workspace, baseRef, workspace)
}

/**
 * Resolve the git worktree root of `repositoryPath` and `baseRef^{commit}` to a
 * full 40-char SHA. When `workspace` is inside the root, `workspaceRelative` is
 * the relative POSIX path; otherwise it is `''`. This lets a team bind a
 * repository the captain's session workspace is not inside.
 */
export async function resolveRepositoryBaseAt(repositoryPath: string, baseRef: string, workspace: string): Promise<RepositoryBase> {
  const ref = baseRef.trim()
  if (ref === '') throw new Error('base_ref must not be empty')
  if (ref.startsWith('-') || ref.includes('\0')) throw new Error('base_ref is not a safe Git ref')
  const root = await realpath(await git(repositoryPath, ['rev-parse', '--show-toplevel']))
  const baseSha = await git(root, ['rev-parse', '--verify', `${ref}^{commit}`])
  if (!FULL_SHA.test(baseSha)) throw new Error(`base_ref ${ref} did not resolve to a full commit SHA`)
  let workspaceRelative = ''
  try {
    const workspaceReal = await realpath(workspace)
    const resolvedRelative = relative(root, workspaceReal).split(/\\/gu).join('/')
    if (resolvedRelative !== '..' && !resolvedRelative.startsWith('../') && resolve(root, resolvedRelative) === workspaceReal) {
      workspaceRelative = resolvedRelative
    }
  } catch {
    // Workspace outside the root: leave workspaceRelative empty.
  }
  return { root, workspaceRelative, baseRef: ref, baseSha }
}

export function worktreeRootFor(team: TeamState, task: TeamTask, root = process.env.DSH_AGENT_TEAMS_WORKTREE_ROOT ?? join(tmpdir(), 'dsh-agent-teams-worktrees')): string {
  return join(root, `${safeName(team.id)}-${team.createdAt}`, safeName(task.id))
}

/** Create or reattach one implementation branch at the exact verified base SHA. */
export async function prepareTaskWorktree(
  team: TeamState,
  task: TeamTask,
  root?: string,
): Promise<TaskRepository> {
  const base = team.repository
  if (base === undefined) {
    throw new Error(`task ${task.id} needs isolated repository work: recreate the team with base_ref so DSH can verify the base SHA`)
  }
  if (task.repository !== undefined) {
    const existing = task.repository
    if (existing.baseSha !== base.baseSha || existing.root !== base.root) {
      throw new Error(`task ${task.id} worktree base differs from the team's verified base`)
    }
    const actualRoot = await realpath(await git(existing.worktreeRoot, ['rev-parse', '--show-toplevel']))
    if (actualRoot !== await realpath(existing.worktreeRoot)) throw new Error(`task ${task.id} worktree root is not canonical`)
    await git(existing.worktreeRoot, ['merge-base', '--is-ancestor', base.baseSha, 'HEAD'])
    return existing
  }

  const worktreeRoot = worktreeRootFor(team, task, root)
  const branch = `agent-teams/${safeName(team.id)}/${safeName(task.id)}`
  const worktreePath = join(worktreeRoot, base.workspaceRelative)
  try {
    const info = await stat(worktreeRoot)
    if (!info.isDirectory()) throw new Error(`task ${task.id} worktree path is not a directory`)
    throw new Error(`task ${task.id} worktree path already exists without a durable binding; refusing to adopt or delete it`)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(worktreeRoot), { recursive: true })
  let branchExists = true
  try {
    await git(base.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  } catch {
    branchExists = false
  }
  if (branchExists) {
    await git(base.root, ['merge-base', '--is-ancestor', base.baseSha, branch])
    await git(base.root, ['worktree', 'add', worktreeRoot, branch])
  } else {
    await git(base.root, ['worktree', 'add', '-b', branch, worktreeRoot, base.baseSha])
  }
  const headSha = await git(worktreeRoot, ['rev-parse', 'HEAD'])
  if (headSha !== base.baseSha) {
    throw new Error(`task ${task.id} new worktree HEAD ${headSha} is not verified base ${base.baseSha}`)
  }
  return { ...base, worktreeRoot, worktreePath, branch }
}

/** Reuse the implementation worktree for repair; reviewers/testers read the same bytes. */
export function inheritedTaskRepository(team: TeamState, task: TeamTask): TaskRepository | undefined {
  const sourceId = task.sourceTaskId ?? task.reviewedTaskId ?? task.findingSourceTaskIds?.[0]
  if (sourceId === undefined) return undefined
  const source = team.tasks.find(candidate => candidate.id === sourceId)
  return source?.repository === undefined ? undefined : { ...source.repository }
}

/** Single source of truth for auditing/verdict binding: isolated worktree first, workspace fallback. */
export function resolveAuditRoot(workspace: string, team: TeamState, task?: TeamTask): string {
  if (task?.repository?.worktreePath !== undefined && task.repository.worktreePath !== '') {
    return task.repository.worktreePath
  }
  if (task !== undefined) {
    const inherited = inheritedTaskRepository(team, task)
    if (inherited?.worktreePath !== undefined && inherited.worktreePath !== '') {
      return inherited.worktreePath
    }
  }
  const bound = team.tasks.find(item => item.repository?.worktreePath !== undefined && item.repository.worktreePath !== '')
  return bound?.repository?.worktreePath ?? workspace
}

function workspacePath(repository: TaskRepository, repoPath: string): string | undefined {
  const normalized = normalizeWorkspacePath(repoPath)
  if (normalized === undefined) return undefined
  const prefix = repository.workspaceRelative
  if (prefix === '') return normalized
  if (normalized === prefix) return ''
  if (!normalized.startsWith(`${prefix}/`)) return undefined
  return normalized.slice(prefix.length + 1)
}

/** Pure declaration/diff/scope comparison, shared by completion and delivery. */
export function compareRepositoryChanges(
  repository: TaskRepository,
  actualRepoPaths: readonly string[],
  declaredWorkspacePaths: readonly string[],
  inScope: readonly string[] = [],
  outOfScope: readonly string[] = [],
): { blockers: string[]; actualChangedPaths: string[] } {
  const blockers: string[] = []
  const actual: string[] = []
  for (const repoPath of actualRepoPaths) {
    if (isDshInfrastructurePath(repoPath)) blockers.push(`DSH infrastructure path is forbidden in a customer change: ${repoPath}`)
    const path = workspacePath(repository, repoPath)
    if (path === undefined || path === '') {
      blockers.push(`change is outside the task workspace: ${repoPath}`)
      continue
    }
    actual.push(path)
    if (isDshInfrastructurePath(path)) blockers.push(`DSH infrastructure path is forbidden in a customer change: ${path}`)
    const classification = classifyChangedPath(path, inScope, outOfScope)
    if (classification !== 'in_scope') blockers.push(`actual Git path ${path} is ${classification.replaceAll('_', ' ')}`)
  }
  const normalizedDeclared = declaredWorkspacePaths.map(path => normalizeWorkspacePath(path))
  if (normalizedDeclared.some(path => path === undefined)) blockers.push('declared changedPaths contain an invalid path')
  const declared = sortedUnique(normalizedDeclared.filter((path): path is string => path !== undefined))
  const observed = sortedUnique(actual)
  const missing = observed.filter(path => !declared.includes(path))
  const invented = declared.filter(path => !observed.includes(path))
  if (missing.length > 0) blockers.push(`declared changedPaths omit actual Git changes: ${missing.join(', ')}`)
  if (invented.length > 0) blockers.push(`declared changedPaths are absent from the real Git diff: ${invented.join(', ')}`)
  return { blockers: sortedUnique(blockers), actualChangedPaths: observed }
}

/**
 * Compute committed + staged + unstaged + untracked changes against baseSha.
 * No report text, declared commit count, or artifact digest is trusted as a
 * substitute for this server-side Git query.
 */
export async function auditTaskWorktree(
  task: TeamTask,
  declaredWorkspacePaths: readonly string[] = task.changedPaths ?? [],
): Promise<RepositoryAudit> {
  const repository = task.repository
  if (repository === undefined) throw new Error(`task ${task.id} has no isolated worktree binding`)
  const root = repository.worktreeRoot
  const headSha = await git(root, ['rev-parse', 'HEAD'])
  if (!FULL_SHA.test(headSha)) throw new Error(`task ${task.id} HEAD is not a full SHA`)
  await git(root, ['merge-base', '--is-ancestor', repository.baseSha, headSha])
  const committedAndWorking = nullSeparated(await git(root, ['diff', '--name-only', '-z', repository.baseSha, '--']))
  const untracked = nullSeparated(await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
  const actualRepoPaths = sortedUnique([...committedAndWorking, ...untracked])
  const comparison = compareRepositoryChanges(repository, actualRepoPaths, declaredWorkspacePaths, task.inScope, task.outOfScope)
  const commitCount = Number(await git(root, ['rev-list', '--count', `${repository.baseSha}..HEAD`]))
  if (!Number.isSafeInteger(commitCount) || commitCount < 0) throw new Error(`task ${task.id} commit count is invalid`)
  const blockers = [...comparison.blockers]
  if (repository.headSha !== undefined && repository.headSha !== headSha) {
    blockers.push(`HEAD changed after the recorded repository audit (${repository.headSha} -> ${headSha})`)
  }
  if (repository.commitCount !== undefined && repository.commitCount !== commitCount) {
    blockers.push(`commit count changed after the recorded repository audit (${repository.commitCount} -> ${commitCount})`)
  }
  return {
    ok: blockers.length === 0,
    blockers: sortedUnique(blockers),
    baseSha: repository.baseSha,
    headSha,
    commitCount,
    actualChangedPaths: comparison.actualChangedPaths,
  }
}

const WRITE_KINDS = new Set(['implementation', 'repair'])
const READ_KINDS = new Set(['review', 'verification', 'requirements', 'repair'])

/**
 * Bind an isolated worktree when the team has a verified base.
 * Repair and review reuse the source task's worktree; implementation creates one.
 * Teams without `repository` are unchanged.
 */
export async function ensureTaskWorktree(team: TeamState, task: TeamTask): Promise<void> {
  const kind = task.kind ?? 'work'
  if (team.repository === undefined && task.repository === undefined) return
  if (task.repository === undefined && READ_KINDS.has(kind)) {
    const inherited = inheritedTaskRepository(team, task)
    if (inherited !== undefined) task.repository = inherited
  }
  if (!WRITE_KINDS.has(kind) || team.repository === undefined) return
  task.repository = await prepareTaskWorktree(team, task)
}

/** Re-audit every completed implementation/repair before claiming delivery. */
export async function auditTeamRepositories(team: TeamState): Promise<string[]> {
  const blockers: string[] = []
  for (const task of team.tasks) {
    if (task.status !== 'completed' || (task.kind !== 'implementation' && task.kind !== 'repair')) continue
    if (task.repository === undefined) {
      blockers.push(`${task.id} has no verified repository audit`)
      continue
    }
    try {
      const audit = await auditTaskWorktree(task, task.repository.actualChangedPaths ?? task.changedPaths ?? [])
      blockers.push(...audit.blockers.map(blocker => `${task.id}: ${blocker}`))
      if (task.repository.auditedAt === undefined) blockers.push(`${task.id} has no completion-time repository audit`)
    } catch (error: unknown) {
      blockers.push(`${task.id}: repository audit failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return blockers
}

export interface DeliveryRepositoryVerification {
  ok: boolean
  blockers: string[]
  baseSha?: string
  headSha?: string
  branch?: string
  worktreeRoot?: string
  commitCount: number
  clean: boolean
  changedPaths: string[]
}

export async function verifyDeliveryRepository(
  task: TeamTask,
  options: { expectedHeadSha?: string; requireCommits?: boolean; cleanRequired?: boolean } = {},
): Promise<DeliveryRepositoryVerification> {
  const repo = task.repository
  if (repo === undefined) {
    return {
      ok: false,
      blockers: [`${task.id} has no isolated worktree binding`],
      commitCount: 0,
      clean: false,
      changedPaths: [],
    }
  }
  const audit = await auditTaskWorktree(task, repo.actualChangedPaths ?? task.changedPaths ?? [])
  const blockers = [...audit.blockers]
  const porcelain = await git(repo.worktreeRoot, ['status', '--porcelain'])
  const clean = porcelain === ''
  if (options.cleanRequired !== false && !clean) {
    blockers.push(`${task.id}: worktree has uncommitted changes; commit inside the isolated worktree before delivery`)
  }
  if (options.requireCommits !== false && audit.commitCount < 1) {
    blockers.push(`${task.id}: worktree has 0 commits ahead of base ${repo.baseSha.slice(0, 8)}`)
  }
  if (options.expectedHeadSha !== undefined && options.expectedHeadSha !== '' && options.expectedHeadSha !== audit.headSha) {
    blockers.push(`${task.id}: expected commit ${options.expectedHeadSha} does not match audited worktree HEAD ${audit.headSha}`)
  }
  const committedDiffPaths = nullSeparated(await git(repo.worktreeRoot, ['diff', '--name-only', '-z', `${repo.baseSha}..${audit.headSha}`, '--']))
  const committedCheck = compareRepositoryChanges(repo, committedDiffPaths, task.changedPaths ?? audit.actualChangedPaths, task.inScope, task.outOfScope)
  for (const blocker of committedCheck.blockers) {
    if (!blockers.includes(blocker)) blockers.push(blocker)
  }
  return {
    ok: blockers.length === 0,
    blockers: sortedUnique(blockers),
    baseSha: audit.baseSha,
    headSha: audit.headSha,
    branch: repo.branch,
    worktreeRoot: repo.worktreeRoot,
    commitCount: audit.commitCount,
    clean,
    changedPaths: audit.actualChangedPaths,
  }
}

export interface DeliverTeamWorktreeOptions {
  taskId?: string
  expectedHeadSha?: string
  remote?: string
  baseBranch?: string
  title?: string
  body?: string
  dryRun?: boolean
  createPr?: boolean
}

export interface DeliverTeamWorktreeResult {
  ok: boolean
  status: 'blocked' | 'ready' | 'delivered'
  blockers: string[]
  warnings: string[]
  baseRef?: string
  baseSha?: string
  branch?: string
  headSha?: string
  worktreeRoot?: string
  commitCount: number
  changedPaths: string[]
  pushed?: boolean
  prUrl?: string
}

async function execGh(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((done, reject) => {
    execFile('gh', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`gh ${args.join(' ')} failed: ${String(stderr || stdout || error.message).trim()}`))
        return
      }
      done(stdout.trim())
    })
  })
}

/**
 * Single controlled delivery path for AgentTeams.
 * Verifies delivery gates, repository audits, commit/base ancestry, and
 * review-to-commit binding before pushing only the audited worktree commit.
 */
export async function deliverTeamWorktree(
  team: TeamState,
  audit: DeliveryAudit,
  options: DeliverTeamWorktreeOptions = {},
): Promise<DeliverTeamWorktreeResult> {
  const deliveryCheck = canDeclareDelivery(team, audit)
  const repoBlockers = team.repository === undefined && !team.tasks.some(item => item.repository !== undefined)
    ? []
    : await auditTeamRepositories(team)
  const blockers = [...deliveryCheck.blockers, ...repoBlockers]
  const warnings = [...deliveryCheck.warnings]

  const candidates = team.tasks.filter(t => t.status === 'completed' && (taskKindOf(t) === 'implementation' || taskKindOf(t) === 'repair'))
  const targetTask = options.taskId !== undefined
    ? team.tasks.find(t => t.id === options.taskId)
    : [...candidates].reverse().find(t => t.repository !== undefined) ?? candidates.at(-1)

  if (targetTask === undefined || targetTask.repository === undefined) {
    blockers.push('no completed implementation/repair task with verified isolated worktree')
    return {
      ok: false,
      status: 'blocked',
      blockers: sortedUnique(blockers),
      warnings,
      commitCount: 0,
      changedPaths: [],
    }
  }

  const verification = await verifyDeliveryRepository(targetTask, {
    expectedHeadSha: options.expectedHeadSha,
    requireCommits: true,
    cleanRequired: true,
  })
  blockers.push(...verification.blockers)

  if (verification.headSha !== undefined) {
    for (const task of team.tasks) {
      if (task.status !== 'completed' || (task.verify?.length ?? 0) === 0) continue
      const boundRepo = task.repository ?? inheritedTaskRepository(team, task)
      if (boundRepo === undefined) continue
      const runs = task.commandsRun ?? []
      if (runs.length < (task.verify?.length ?? 0)
        || runs.some(cmd => cmd.serverVerified !== true || cmd.status !== 'passed')) {
        blockers.push(`${task.id} lacks server-verified passing verify execution on the isolated worktree`)
      }
    }
    for (const verdictTask of team.tasks) {
      const kind = taskKindOf(verdictTask)
      if (verdictTask.status !== 'completed' || (kind !== 'review' && kind !== 'verification')) continue
      if (verdictTask.reviewedHeadSha !== undefined && verdictTask.reviewedHeadSha !== verification.headSha) {
        blockers.push(`${verdictTask.id} (${kind}) judged commit ${verdictTask.reviewedHeadSha.slice(0, 8)} which differs from delivery HEAD ${verification.headSha.slice(0, 8)}; re-verify/re-review required`)
      }
    }
  }

  const uniqueBlockers = sortedUnique(blockers)
  if (uniqueBlockers.length > 0) {
    return {
      ok: false,
      status: 'blocked',
      blockers: uniqueBlockers,
      warnings,
      baseRef: targetTask.repository.baseRef,
      baseSha: verification.baseSha,
      branch: verification.branch,
      headSha: verification.headSha,
      worktreeRoot: verification.worktreeRoot,
      commitCount: verification.commitCount,
      changedPaths: verification.changedPaths,
    }
  }

  if (options.dryRun === true) {
    return {
      ok: true,
      status: 'ready',
      blockers: [],
      warnings,
      baseRef: targetTask.repository.baseRef,
      baseSha: verification.baseSha,
      branch: verification.branch,
      headSha: verification.headSha,
      worktreeRoot: verification.worktreeRoot,
      commitCount: verification.commitCount,
      changedPaths: verification.changedPaths,
      pushed: false,
    }
  }

  const remote = options.remote?.trim() || 'origin'
  const branch = verification.branch as string
  const headSha = verification.headSha as string
  const worktreeRoot = verification.worktreeRoot as string
  await git(worktreeRoot, ['push', remote, `${headSha}:refs/heads/${branch}`])
  const remoteLine = await git(worktreeRoot, ['ls-remote', remote, `refs/heads/${branch}`])
  const pushedSha = remoteLine.split(/\s+/u)[0] ?? ''
  if (pushedSha !== headSha) {
    throw new Error(`delivery verification failed: remote ${remote} refs/heads/${branch} is "${pushedSha}", expected "${headSha}"`)
  }

  let prUrl: string | undefined
  if (options.createPr === true) {
    const baseBranch = (options.baseBranch?.trim() || targetTask.repository.baseRef).replace(/^origin\//u, '')
    const title = options.title?.trim() || team.name
    const body = options.body?.trim() || `Verified AgentTeams delivery from ${branch} (${headSha}).`
    prUrl = await execGh(worktreeRoot, ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body', body])
  }

  return {
    ok: true,
    status: 'delivered',
    blockers: [],
    warnings,
    baseRef: targetTask.repository.baseRef,
    baseSha: verification.baseSha,
    branch,
    headSha,
    worktreeRoot,
    commitCount: verification.commitCount,
    changedPaths: verification.changedPaths,
    pushed: true,
    ...prUrl === undefined ? {} : { prUrl },
  }
}
