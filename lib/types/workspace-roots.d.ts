/**
 * Workspace state-root discovery across the pre-0.4 and 0.4+ workspace APIs.
 *
 * DSH 0.4 replaced `Workspace.path` with an environment whose resources list
 * the workspace's directories. The plugin still has to discover `.agent-teams`
 * state on older hosts, so both shapes are read here.
 * @module dsh-agent-teams/workspace-roots
 */
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';
/** One directory root scanned for team state. */
export interface WorkspaceStateRoot {
    readonly workspace: string;
    readonly workspacePath: string;
    readonly stateRoot: string;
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
export declare function workspaceStateRoots(registry: WorkspaceRegistry, stateDir: string): WorkspaceStateRoot[];
