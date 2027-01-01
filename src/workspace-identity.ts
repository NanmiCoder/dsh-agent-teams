/**
 * Durable workspace identity for members executing in plugin-owned Git worktrees.
 *
 * A worktree has its own working directory, while AgentTeams state belongs to the
 * primary captain workspace. Binding metadata is kept in the linked worktree's
 * Git admin directory (never inside the checkout), so normal Git status stays
 * clean. This is an identity bridge, not an OS sandbox or access control.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export interface WorktreeWorkspaceBinding {
  readonly version: 1
  readonly path: string
  readonly primaryWorkspace: string
  readonly teamId: string
  readonly memberName: string
  readonly worktreeId: string
  readonly memberId?: string
}

const bindings = new Map<string, string>()
const bindingFile = 'agent-teams-workspace.json'

function canonicalExisting(value: string): string {
  const absolute = resolve(value)
  try { return realpathSync.native(absolute) } catch { return absolute }
}

/** Resolve the linked worktree Git admin directory from its `.git` pointer file. */
function linkedGitDir(workspace: string): string | undefined {
  try {
    const dotGit = join(workspace, '.git')
    if (!statSync(dotGit).isFile()) return undefined
    const match = /^gitdir:\s*(.+?)\s*$/im.exec(readFileSync(dotGit, 'utf8'))
    if (match === null) return undefined
    const raw = match[1]
    if (raw === undefined || raw.length === 0 || raw.includes('\u0000')) return undefined
    return canonicalExisting(isAbsolute(raw) ? raw : resolve(workspace, raw))
  } catch { return undefined }
}

/**
 * Map a worktree cwd to its owning primary workspace. Primary workspaces and
 * unbound directories are returned unchanged. Durable bindings are read from
 * the linked worktree's Git admin directory after a cold plugin restart.
 */
export function canonicalTeamWorkspace(workspace: string): string {
  const absolute = canonicalExisting(workspace)
  const cached = bindings.get(absolute)
  if (cached !== undefined) return cached
  const admin = linkedGitDir(absolute)
  if (admin === undefined) return absolute
  try {
    const parsed = JSON.parse(readFileSync(join(admin, bindingFile), 'utf8')) as Partial<WorktreeWorkspaceBinding>
    if (parsed.version !== 1 || typeof parsed.primaryWorkspace !== 'string' || !isAbsolute(parsed.primaryWorkspace)) return absolute
    const primary = canonicalExisting(parsed.primaryWorkspace)
    bindings.set(absolute, primary)
    bindings.set(resolve(workspace), primary)
    return primary
  } catch { return absolute }
}

/**
 * Read the durable binding belonging to this exact linked checkout. Unlike
 * canonicalTeamWorkspace this never substitutes a cached or foreign binding:
 * the recorded path must resolve to the admitted directory itself. Returns
 * undefined for a primary checkout or when the binding is absent/malformed.
 */
export function readWorktreeWorkspaceBinding(workspace: string): WorktreeWorkspaceBinding | undefined {
  const absolute = canonicalExisting(workspace)
  const admin = linkedGitDir(absolute)
  if (admin === undefined) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(admin, bindingFile), 'utf8')) as Partial<WorktreeWorkspaceBinding>
    if (parsed.version !== 1 || typeof parsed.path !== 'string' || !isAbsolute(parsed.path) || typeof parsed.primaryWorkspace !== 'string' || !isAbsolute(parsed.primaryWorkspace)) return undefined
    if (typeof parsed.teamId !== 'string' || parsed.teamId.trim() === '' || typeof parsed.memberName !== 'string' || parsed.memberName.trim() === '' || typeof parsed.worktreeId !== 'string' || parsed.worktreeId.trim() === '') return undefined
    if (parsed.memberId !== undefined && (typeof parsed.memberId !== 'string' || parsed.memberId.trim() === '')) return undefined
    if (canonicalExisting(parsed.path) !== absolute) return undefined
    return Object.freeze({ version: 1, path: absolute, primaryWorkspace: canonicalExisting(parsed.primaryWorkspace), teamId: parsed.teamId, memberName: parsed.memberName, worktreeId: parsed.worktreeId, ...parsed.memberId === undefined ? {} : { memberId: parsed.memberId } })
  } catch { return undefined }
}

/** True when the directory is a Git linked checkout (a `.git` file with a gitdir pointer), bound or not. */
export function isLinkedWorktreeCheckout(workspace: string): boolean {
  return linkedGitDir(canonicalExisting(workspace)) !== undefined
}

/**
 * Bind a provisioned worktree directory to the primary team workspace. The
 * in-memory entry supports immediate child startup; the admin-directory file
 * supports cold resume. Throws when durable binding cannot be written.
 */
export function bindWorktreeWorkspace(input: Omit<WorktreeWorkspaceBinding, 'version'>): WorktreeWorkspaceBinding {
  if (!isAbsolute(input.path) || !isAbsolute(input.primaryWorkspace)) throw new Error('worktree workspace binding requires absolute paths')
  if (input.teamId.trim() === '' || input.memberName.trim() === '' || input.worktreeId.trim() === '') throw new Error('worktree workspace binding requires team, member and worktree identifiers')
  const linked = canonicalExisting(input.path)
  const primary = canonicalExisting(input.primaryWorkspace)
  const admin = linkedGitDir(linked)
  if (admin === undefined) throw new Error('provisioned worktree has no Git admin directory binding target')
  const binding: WorktreeWorkspaceBinding = Object.freeze({ version: 1, ...input, path: linked, primaryWorkspace: primary })
  const target = join(admin, bindingFile)
  const temp = target + '.tmp-' + process.pid + '-' + Date.now()
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(temp, JSON.stringify(binding) + '\n', 'utf8')
  renameSync(temp, target)
  bindings.set(linked, primary)
  bindings.set(resolve(input.path), primary)
  return binding
}

/** Update the optional durable child-session id after the host spawns the child. */
export function updateWorktreeBindingMember(binding: WorktreeWorkspaceBinding, memberId: string): WorktreeWorkspaceBinding {
  if (memberId.trim() === '') return binding
  return bindWorktreeWorkspace({ ...binding, memberId })
}

/** Test/diagnostic helper: remove an in-memory alias without touching durable files. */
export function forgetWorktreeWorkspaceBinding(workspace: string): void {
  const absolute = canonicalExisting(workspace)
  bindings.delete(absolute)
  bindings.delete(resolve(workspace))
}

/** True when a workspace currently has a durable linked-worktree binding. */
export function hasWorktreeWorkspaceBinding(workspace: string): boolean {
  const absolute = canonicalExisting(workspace)
  if (bindings.has(absolute)) return true
  const admin = linkedGitDir(absolute)
  return admin !== undefined && existsSync(join(admin, bindingFile))
}
