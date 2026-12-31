/**
 * Pure dependency graph analysis for the activity surface.
 *
 * The DAG itself is rendered elsewhere; this module supplies a deterministic
 * critical path and the blocker chains behind every task so the same facts can
 * be read as a table or with a screen reader.
 */

export interface TaskGraphInput {
  id: string;
  subject: string;
  state: string;
  status?: string;
  dependencies?: readonly string[];
  assignee?: string;
  model?: string;
}

export interface TaskGraphNode {
  id: string;
  subject: string;
  state: string;
  assignee: string | null;
  model: string | null;
  dependencies: string[];
  /** For unfinished tasks only: direct dependencies that have not completed, are unknown, or failed. */
  blockers: string[];
  /** For unfinished tasks only: leaf causes of the blockers above (failed/unknown/running with no deeper cause). */
  rootBlockers: string[];
  /** Tasks that directly wait on this task. */
  unblocks: string[];
  onCriticalPath: boolean;
  criticalOrder: number | null;
  inCycle: boolean;
}

export interface TaskGraphAnalysis {
  nodes: TaskGraphNode[];
  byId: Record<string, TaskGraphNode>;
  criticalPath: string[];
  criticalEdges: { from: string; to: string }[];
  missingDependencies: string[];
  cycleIds: string[];
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
// A failed or cancelled prerequisite still blocks its dependents (they cannot
// run), but it is no longer remaining work for the critical path.
const REMAINING = new Set(['open', 'blocked', 'claimed', 'running']);

export function isTerminalTaskState(state: string): boolean {
  return TERMINAL.has(state);
}

function remaining(state: string): boolean {
  return REMAINING.has(state);
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Stable, locale-independent ordering used for ties. */
function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function analyzeTaskGraph(input: readonly TaskGraphInput[]): TaskGraphAnalysis {
  const tasks = [...input].filter((task) => task && typeof task.id === 'string' && task.id.length > 0);
  const byIdMap = new Map<string, TaskGraphInput>();
  for (const task of tasks) if (!byIdMap.has(task.id)) byIdMap.set(task.id, task);
  const ids = [...byIdMap.keys()].sort(compareId);
  const deps = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  const missing = new Set<string>();
  for (const id of ids) {
    const raw = unique(Array.isArray(byIdMap.get(id)?.dependencies) ? byIdMap.get(id)!.dependencies! : []);
    deps.set(id, raw);
    for (const dep of raw) {
      if (!byIdMap.has(dep)) missing.add(dep);
      const list = dependents.get(dep) ?? [];
      list.push(id);
      dependents.set(dep, list);
    }
  }
  for (const [id, list] of dependents) dependents.set(id, list.sort(compareId));

  // Iterative-safe DFS: identify nodes that belong to a dependency cycle.
  const cycleIds = new Set<string>();
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      if (!byIdMap.has(dep)) continue;
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        const at = stack.indexOf(dep);
        for (let i = Math.max(0, at); i < stack.length; i += 1) cycleIds.add(stack[i]!);
      } else if (c === 0) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const id of ids) if ((color.get(id) ?? 0) === 0) visit(id);

  // Longest chain of remaining work. Dependencies outside REMAINING (done or
  // failed) do not extend a chain; each remaining task counts as one step.
  const best = new Map<string, string[]>();
  const visiting = new Set<string>();
  const pathTo = (id: string): string[] => {
    const cached = best.get(id);
    if (cached) return cached;
    const task = byIdMap.get(id);
    if (!task || !remaining(task.state) || cycleIds.has(id) || visiting.has(id)) return [];
    visiting.add(id);
    let prefix: string[] = [];
    for (const dep of deps.get(id) ?? []) {
      if (!byIdMap.has(dep) || !remaining(byIdMap.get(dep)!.state) || cycleIds.has(dep)) continue;
      const candidate = pathTo(dep);
      if (candidate.length > prefix.length || (candidate.length === prefix.length && candidate.join('\u0000') < prefix.join('\u0000'))) prefix = candidate;
    }
    visiting.delete(id);
    const result = [...prefix, id];
    best.set(id, result);
    return result;
  };
  let criticalPath: string[] = [];
  for (const id of ids) {
    const candidate = pathTo(id);
    if (candidate.length > criticalPath.length || (candidate.length === criticalPath.length && candidate.join('\u0000') < criticalPath.join('\u0000'))) criticalPath = candidate;
  }
  const criticalOrder = new Map<string, number>();
  criticalPath.forEach((id, index) => criticalOrder.set(id, index));

  const rootMemo = new Map<string, string[]>();
  const rootStack = new Set<string>();
  const rootsOf = (id: string): string[] => {
    const cached = rootMemo.get(id);
    if (cached) return cached;
    if (rootStack.has(id)) return [id];
    rootStack.add(id);
    const out: string[] = [];
    for (const dep of deps.get(id) ?? []) {
      const depTask = byIdMap.get(dep);
      if (!depTask) { out.push(dep); continue; }
      if (depTask.state === 'completed') continue;
      if (!remaining(depTask.state)) { out.push(dep); continue; }
      const deeper = rootsOf(dep);
      if (deeper.length === 0) out.push(dep); else out.push(...deeper);
    }
    rootStack.delete(id);
    const result = unique(out).sort(compareId);
    rootMemo.set(id, result);
    return result;
  };

  const nodes: TaskGraphNode[] = ids.map((id) => {
    const task = byIdMap.get(id)!;
    const taskDeps = deps.get(id) ?? [];
    // Only unfinished tasks are waiting: completed/failed/cancelled tasks are terminal
    // and have no live blockers, even if they retain their dependency history.
    const blockers = isTerminalTaskState(task.state)
      ? []
      : taskDeps.filter((dep) => byIdMap.get(dep)?.state !== 'completed').sort(compareId);
    return {
      id,
      subject: task.subject || id,
      state: task.state,
      assignee: typeof task.assignee === 'string' && task.assignee.trim().length > 0 ? task.assignee : null,
      model: task.model ?? null,
      dependencies: taskDeps,
      blockers,
      rootBlockers: isTerminalTaskState(task.state) ? [] : rootsOf(id),
      unblocks: (dependents.get(id) ?? []).slice(),
      onCriticalPath: criticalOrder.has(id),
      criticalOrder: criticalOrder.get(id) ?? null,
      inCycle: cycleIds.has(id),
    };
  });
  const byId: Record<string, TaskGraphNode> = {};
  for (const node of nodes) byId[node.id] = node;
  const criticalEdges: { from: string; to: string }[] = [];
  for (let i = 1; i < criticalPath.length; i += 1) criticalEdges.push({ from: criticalPath[i - 1]!, to: criticalPath[i]! });
  return {
    nodes,
    byId,
    criticalPath,
    criticalEdges,
    missingDependencies: [...missing].sort(compareId),
    cycleIds: [...cycleIds].sort(compareId),
  };
}

/** Human-readable "A → B → C" using task subjects; falls back to the id. */
export function criticalPathLabel(analysis: TaskGraphAnalysis, separator = ' → '): string {
  return analysis.criticalPath.map((id) => analysis.byId[id]?.subject ?? id).join(separator);
}

/** Flatten one task row for an equivalent accessible list/table. */
export interface TaskGraphTableRow {
  id: string;
  subject: string;
  state: string;
  assignee: string;
  blockers: string;
  rootBlockers: string;
  unblocks: string;
  criticalOrder: number | null;
  inCycle: boolean;
}

export function taskGraphTableRows(analysis: TaskGraphAnalysis): TaskGraphTableRow[] {
  return analysis.nodes.map((node) => ({
    id: node.id,
    subject: node.subject,
    state: node.state,
    assignee: node.assignee ?? '',
    blockers: node.blockers.map((id) => analysis.byId[id]?.subject ?? id).join(', '),
    rootBlockers: node.rootBlockers.map((id) => analysis.byId[id]?.subject ?? id).join(', '),
    unblocks: node.unblocks.map((id) => analysis.byId[id]?.subject ?? id).join(', '),
    criticalOrder: node.criticalOrder,
    inCycle: node.inCycle,
  }));
}
