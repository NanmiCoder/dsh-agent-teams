/**
 * Workspace directory compatibility across Harness versions.
 *
 * Harness 0.4 removed `Workspace.path`; the directory is now the first resource
 * of the workspace's default environment.
 *
 * @module dsh-agent-teams/workspace-directory
 */
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';
/**
 * Resolve the main directory of one workspace.
 * @param workspaceRegistry - the host workspace registry.
 * @param workspace - a workspace from `workspaceRegistry.list()`.
 * @returns its absolute main directory, or `undefined` when neither host shape provides one.
 */
export declare function workspaceDirectory(workspaceRegistry: WorkspaceRegistry, workspace: unknown): string | undefined;
