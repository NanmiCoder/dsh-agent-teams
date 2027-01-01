export interface WorktreeWorkspaceBinding {
    readonly version: 1;
    readonly path: string;
    readonly primaryWorkspace: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly worktreeId: string;
    readonly memberId?: string;
}
/**
 * Map a worktree cwd to its owning primary workspace. Primary workspaces and
 * unbound directories are returned unchanged. Durable bindings are read from
 * the linked worktree's Git admin directory after a cold plugin restart.
 */
export declare function canonicalTeamWorkspace(workspace: string): string;
/**
 * Read the durable binding belonging to this exact linked checkout. Unlike
 * canonicalTeamWorkspace this never substitutes a cached or foreign binding:
 * the recorded path must resolve to the admitted directory itself. Returns
 * undefined for a primary checkout or when the binding is absent/malformed.
 */
export declare function readWorktreeWorkspaceBinding(workspace: string): WorktreeWorkspaceBinding | undefined;
/** True when the directory is a Git linked checkout (a `.git` file with a gitdir pointer), bound or not. */
export declare function isLinkedWorktreeCheckout(workspace: string): boolean;
/**
 * Bind a provisioned worktree directory to the primary team workspace. The
 * in-memory entry supports immediate child startup; the admin-directory file
 * supports cold resume. Throws when durable binding cannot be written.
 */
export declare function bindWorktreeWorkspace(input: Omit<WorktreeWorkspaceBinding, 'version'>): WorktreeWorkspaceBinding;
/** Update the optional durable child-session id after the host spawns the child. */
export declare function updateWorktreeBindingMember(binding: WorktreeWorkspaceBinding, memberId: string): WorktreeWorkspaceBinding;
/** Test/diagnostic helper: remove an in-memory alias without touching durable files. */
export declare function forgetWorktreeWorkspaceBinding(workspace: string): void;
/** True when a workspace currently has a durable linked-worktree binding. */
export declare function hasWorktreeWorkspaceBinding(workspace: string): boolean;
