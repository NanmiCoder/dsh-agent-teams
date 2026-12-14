/**
 * Team recovery: repair repository binding and worktree without deleting the
 * team; tasks and team id are preserved.
 * @module dsh-agent-teams/team-recovery
 */

import type { TeamState, TeamTask, TaskRepository } from './types.ts'
import { resolveRepositoryBaseAt } from './repository-guard.ts'

export interface RecoveryResult {
  ok: boolean
  team: TeamState
  repairs: string[]
  blockers: string[]
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Repair the team's repository binding.
 *
 * - Before any completed implementation/repair work exists, `baseRef` can be
 *   rebound to a new repository path / ref (rebind allowed).
 * - After completed implementation/repair work exists, rebinding `baseSha` is
 *   refused (preserve delivered work); only `worktreePath`/`branch` may be
 *   repointed to a repaired worktree.
 */
export async function repairRepositoryBinding(
  team: TeamState,
  input: { repositoryPath?: string; baseRef?: string; worktreePath?: string; branch?: string },
): Promise<RecoveryResult> {
  const repairs: string[] = []
  const blockers: string[] = []
  const next = { ...team, repository: team.repository ? { ...team.repository } as TaskRepository : undefined }

  const hasCompletedImplementation = team.tasks.some((task) =>
    (task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration')
    && task.status === 'completed',
  )

  if (input.baseRef !== undefined) {
    if (hasCompletedImplementation && input.baseRef !== next.repository?.baseRef) {
      blockers.push('repository base_ref cannot be changed after completed implementation/repair work; tasks and team id are preserved')
    } else {
      try {
        const resolved = await resolveRepositoryBaseAt(
          input.repositoryPath ?? next.repository?.root ?? '.',
          input.baseRef,
          input.repositoryPath ?? '.',
        )
        next.repository = {
          ...next.repository,
          ...resolved,
          baseRef: input.baseRef,
          baseSha: resolved.baseSha,
          worktreeRoot: next.repository?.worktreeRoot ?? resolved.root,
          worktreePath: next.repository?.worktreePath ?? resolved.root,
          branch: next.repository?.branch ?? '',
        }
        repairs.push(`repository base_ref rebound to ${input.baseRef} (${resolved.baseSha})`)
      } catch (error: unknown) {
        blockers.push(`repository bind failed: ${errorMessage(error)}`)
      }
    }
  }

  if (input.worktreePath !== undefined) {
    if (next.repository === undefined) {
      blockers.push('worktree path requires a repository binding')
    } else {
      next.repository.worktreePath = input.worktreePath
      repairs.push(`worktree rebound to ${input.worktreePath}`)
    }
  }

  if (input.branch !== undefined) {
    if (next.repository === undefined) {
      blockers.push('branch requires a repository binding')
    } else {
      next.repository.branch = input.branch
      repairs.push(`branch rebound to ${input.branch}`)
    }
  }

  return { ok: blockers.length === 0, team: next as TeamState, repairs, blockers }
}

/**
 * Repair one task's repository binding (worktree/branch repoint). Fails when
 * the task has completed implementation/repair work and baseSha would change.
 */
export async function repairTaskRepository(
  task: TeamTask,
  input: { worktreePath?: string; branch?: string },
): Promise<{ ok: boolean; task: TeamTask; blockers: string[] }> {
  const blockers: string[] = []
  const next = { ...task, repository: task.repository ? { ...task.repository } : undefined }
  if (input.worktreePath !== undefined) {
    if (next.repository === undefined) blockers.push('worktree path requires a repository binding')
    else next.repository.worktreePath = input.worktreePath
  }
  if (input.branch !== undefined) {
    if (next.repository === undefined) blockers.push('branch requires a repository binding')
    else next.repository.branch = input.branch
  }
  return { ok: blockers.length === 0, task: next as TeamTask, blockers }
}
