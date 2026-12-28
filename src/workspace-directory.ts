/**
 * Workspace directory compatibility across Harness versions.
 *
 * Harness 0.4 removed `Workspace.path`; the directory is now the first resource
 * of the workspace's default environment.
 *
 * @module dsh-agent-teams/workspace-directory
 */

import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

interface WorkspaceDirectoryCarrier {
  path?: unknown
  defaultEnvironmentId?: unknown
}

interface WorkspaceEnvironmentDirectorySource {
  environments?: {
    mainDirectory?: (environmentId: string) => string
  }
}

/**
 * Resolve the main directory of one workspace.
 * @param workspaceRegistry - the host workspace registry.
 * @param workspace - a workspace from `workspaceRegistry.list()`.
 * @returns its absolute main directory, or `undefined` when neither host shape provides one.
 */
export function workspaceDirectory(workspaceRegistry: WorkspaceRegistry, workspace: unknown): string | undefined {
  const candidate = workspace as WorkspaceDirectoryCarrier
  if (typeof candidate.path === 'string' && candidate.path.length > 0) return candidate.path

  const environmentId = candidate.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId.length === 0) return undefined

  const environments = (workspaceRegistry as unknown as WorkspaceEnvironmentDirectorySource).environments
  if (environments === undefined || typeof environments.mainDirectory !== 'function') return undefined
  return environments.mainDirectory(environmentId)
}
