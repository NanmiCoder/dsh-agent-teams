/**
 * Workspace state-root discovery across the pre-0.4 and 0.4+ workspace APIs.
 *
 * DSH 0.4 replaced `Workspace.path` with an environment whose resources list
 * the workspace's directories. The plugin still has to discover `.agent-teams`
 * state on older hosts, so both shapes are read here.
 * @module dsh-agent-teams/workspace-roots
 */

import { join, resolve } from 'node:path'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

/** One directory root scanned for team state. */
export interface WorkspaceStateRoot {
  readonly workspace: string
  readonly workspacePath: string
  readonly stateRoot: string
}

interface EnvironmentResourceLike {
  readonly kind?: unknown
  readonly path?: unknown
}

interface WorkspaceEnvironmentLike {
  readonly resources?: readonly EnvironmentResourceLike[]
}

interface EnvironmentStoreLike {
  get?: (id: unknown) => WorkspaceEnvironmentLike | undefined
  require?: (id: unknown) => WorkspaceEnvironmentLike
  mainDirectory?: (id: unknown) => unknown
}

interface WorkspaceRegistryLike {
  readonly environments?: EnvironmentStoreLike
}

interface WorkspaceLike {
  readonly title?: unknown
  readonly path?: unknown
  readonly defaultEnvironmentId?: unknown
  getSessionHeaders?: () => readonly { readonly cwd?: unknown }[]
}

function directoryOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function environmentDirectories(registry: WorkspaceRegistry, workspace: WorkspaceLike): string[] {
  const environments = (registry as unknown as WorkspaceRegistryLike).environments
  if (environments === undefined) return []
  const id = workspace.defaultEnvironmentId
  try {
    if (typeof environments.get === 'function') {
      const environment = environments.get(id)
      if (environment !== undefined) {
        const directories = (environment.resources ?? [])
          .filter(resource => resource.kind === 'dir')
          .map(resource => directoryOf(resource.path))
          .filter((directory): directory is string => directory !== undefined)
        if (directories.length > 0) return directories
      }
    }
    if (typeof environments.mainDirectory === 'function') {
      const directory = directoryOf(environments.mainDirectory(id))
      if (directory !== undefined) return [directory]
    }
    if (typeof environments.require === 'function') {
      const environment = environments.require(id)
      return (environment.resources ?? [])
        .filter(resource => resource.kind === 'dir')
        .map(resource => directoryOf(resource.path))
        .filter((directory): directory is string => directory !== undefined)
    }
  } catch {
    // A missing or unavailable environment must not hide the workspace's
    // legacy path or the other workspaces' teams.
  }
  return []
}

function sessionDirectories(workspace: WorkspaceLike): string[] {
  if (typeof workspace.getSessionHeaders !== 'function') return []
  try {
    return workspace.getSessionHeaders()
      .map(header => directoryOf(header.cwd))
      .filter((directory): directory is string => directory !== undefined)
  } catch {
    return []
  }
}

/**
 * Scan roots for every workspace, deduplicated by state root. A 0.4 workspace
 * contributes every directory of its default environment plus the directories
 * its accounted Sessions were created in; a pre-0.4 workspace contributes its
 * single `path`.
 * @param registry - the host workspace registry.
 * @param stateDir - configured plugin state directory name.
 * @returns roots in workspace order.
 */
export function workspaceStateRoots(registry: WorkspaceRegistry, stateDir: string): WorkspaceStateRoot[] {
  const roots: WorkspaceStateRoot[] = []
  const seen = new Set<string>()
  for (const workspace of registry.list()) {
    const current = workspace as unknown as WorkspaceLike
    const title = typeof current.title === 'string' && current.title.trim() !== ''
      ? current.title
      : 'Unknown workspace'
    const directories: string[] = []
    const addDirectory = (directory: string | undefined): void => {
      if (directory !== undefined && !directories.includes(directory)) directories.push(directory)
    }
    addDirectory(directoryOf(current.path))
    for (const directory of environmentDirectories(registry, current)) addDirectory(directory)
    for (const directory of sessionDirectories(current)) addDirectory(directory)
    for (const directory of directories) {
      const stateRoot = join(directory, stateDir)
      const key = resolve(stateRoot)
      if (seen.has(key)) continue
      seen.add(key)
      roots.push({ workspace: title, workspacePath: directory, stateRoot })
    }
  }
  return roots
}
