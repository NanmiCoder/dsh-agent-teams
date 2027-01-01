/**
 * Accessible companion to the dependency diagram: the longest remaining chain,
 * root causes for every blocked task, and the same facts as a semantic table.
 * Pure derived state; never mutates tasks or claims that a blocked task can run.
 */
import { useId, useMemo } from 'react';
import { analyzeTaskGraph, type TaskGraphNode } from './team-graph.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import theme from './ThemeTokens.module.css';
import css from './TaskGraph.module.css';

export interface TaskGraphInsightsProps {
  readonly tasks: readonly {
    readonly id: string;
    readonly subject: string;
    readonly state: string;
    readonly status?: string;
    readonly assignee: string;
    readonly model?: string;
    readonly dependencies: readonly string[];
  }[];
  readonly t: AgentTeamsTranslate;
}

function stateLabel(t: AgentTeamsTranslate, state: string): string {
  switch (state) {
    case 'open': return t('graph.state.open');
    case 'blocked': return t('graph.state.blocked');
    case 'claimed': return t('graph.state.claimed');
    case 'running': return t('graph.state.running');
    case 'completed': return t('graph.state.completed');
    case 'failed': return t('graph.state.failed');
    case 'cancelled': return t('graph.state.cancelled');
    default: return state + ' · ' + t('graph.state.unknown');
  }
}

function isTerminal(state: string): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/** Human-friendly reading order for task ids (t6 before t10); the analysis itself stays locale-independent. */
function compareDisplayIds(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}

export function TaskGraphInsights({ tasks, t }: TaskGraphInsightsProps) {
  const headingId = useId();
  const analysis = useMemo(() => analyzeTaskGraph(tasks), [tasks]);
  if (tasks.length === 0) return null;
  const orderedNodes = [...analysis.nodes].sort((a, b) => compareDisplayIds(a.id, b.id));
  const remaining = orderedNodes.filter((node) => !isTerminal(node.state)).length;
  const blocked = orderedNodes.filter((node) => !isTerminal(node.state) && node.blockers.length > 0);
  const pathNodes = analysis.criticalPath.map((id) => analysis.byId[id]).filter((node): node is TaskGraphNode => node !== undefined);
  const subjectOf = (id: string): string => analysis.byId[id]?.subject ?? id;

  return (
    <section className={css.graphCard + ' ' + theme.porcelainScope} aria-labelledby={headingId} data-task-graph>
      <header className={css.graphHead}>
        <div className={css.graphTitleGroup}>
          <p className={css.graphEyebrow}>{t('graph.eyebrow')}</p>
          <h3 id={headingId} className={css.graphTitle}>{t('graph.title')}</h3>
          <p className={css.graphHint}>{t('graph.hint')}</p>
        </div>
        <div className={css.graphBadges}>
          <span className={css.graphBadge}>{t('graph.badge.remaining', { count: remaining })}</span>
          <span className={css.graphBadgeAccent}>{t('graph.badge.critical', { count: analysis.criticalPath.length })}</span>
          <span className={blocked.length > 0 ? css.graphBadgeWarn : css.graphBadge}>{t('graph.badge.blocked', { count: blocked.length })}</span>
        </div>
      </header>

      {analysis.cycleIds.length > 0 ? (
        <p className={css.graphWarning} role="status" data-graph-cycle-warning>
          <strong>!</strong><span>{t('graph.cycle.warning', { tasks: analysis.cycleIds.map(subjectOf).join(' · ') })}</span>
        </p>
      ) : null}
      {analysis.missingDependencies.length > 0 ? (
        <p className={css.graphWarning} role="status" data-graph-missing-warning>
          <strong>!</strong><span>{t('graph.missing.warning', { tasks: analysis.missingDependencies.join(' · ') })}</span>
        </p>
      ) : null}

      <div className={css.graphColumns}>
        <div className={css.graphBlock}>
          <h4 className={css.graphSubtitle}>{t('graph.critical.title')}</h4>
          {pathNodes.length > 0 ? (
            <ol className={css.graphPath} data-graph-critical-path data-critical-length={pathNodes.length}>
              {pathNodes.map((node) => (
                <li key={node.id} className={css.graphStep} data-graph-critical-step={node.id} data-critical-order={node.criticalOrder ?? ''}>
                  <strong>{node.subject}</strong>
                  <code>{node.id}</code>
                </li>
              ))}
            </ol>
          ) : <p className={css.graphEmpty} data-graph-critical-empty>{t('graph.critical.empty')}</p>}
        </div>

        <div className={css.graphBlock}>
          <h4 className={css.graphSubtitle}>{t('graph.root.title')}</h4>
          {blocked.length > 0 ? (
            <ul className={css.graphRootList} data-graph-root-list>
              {blocked.map((node) => (
                <li key={node.id} className={css.graphRootItem} data-graph-root-for={node.id}>
                  <strong>{node.subject}</strong>
                  <span>{t('graph.root.waits_on', { tasks: node.rootBlockers.map(subjectOf).join(' · ') })}</span>
                </li>
              ))}
            </ul>
          ) : <p className={css.graphEmpty} data-graph-root-empty>{t('graph.root.empty')}</p>}
        </div>
      </div>

      <p className={css.graphScrollHint}>{t('graph.table.hint')}</p>
      <div className={css.graphTableWrap} role="region" aria-label={t('graph.table.aria')} tabIndex={0} data-graph-table-scroll>
        <table className={css.graphTable}>
          <caption className={css.graphCaption}>{t('graph.table.caption', { count: analysis.nodes.length })}</caption>
          <thead>
            <tr>
              <th scope="col">{t('graph.col.task')}</th>
              <th scope="col">{t('graph.col.state')}</th>
              <th scope="col">{t('graph.col.assignee')}</th>
              <th scope="col">{t('graph.col.blockers')}</th>
              <th scope="col">{t('graph.col.root')}</th>
              <th scope="col">{t('graph.col.unblocks')}</th>
              <th scope="col">{t('graph.col.critical')}</th>
            </tr>
          </thead>
          <tbody>
            {orderedNodes.map((node) => (
              <tr key={node.id} data-graph-row={node.id} data-graph-state={node.state} data-graph-in-cycle={node.inCycle ? 'true' : 'false'} data-graph-on-critical={node.onCriticalPath ? 'true' : 'false'}>
                <th scope="row" className={css.graphTaskCell}>
                  <strong>{node.subject}</strong>
                  <code>{node.id}</code>
                  {node.inCycle ? <span className={css.graphFlagWarn}>{t('graph.in_cycle')}</span> : null}
                </th>
                <td><span className={css.graphState} data-state={node.state}>{stateLabel(t, node.state)}</span></td>
                <td className={css.graphAssignee}>{node.assignee ?? <span className={css.graphMuted}>{t('graph.assignee.unassigned')}</span>}</td>
                <td>{node.blockers.length > 0 ? node.blockers.map(subjectOf).join(' · ') : <span className={css.graphMuted}>{t('graph.none')}</span>}</td>
                <td>{node.rootBlockers.length > 0 ? node.rootBlockers.map(subjectOf).join(' · ') : <span className={css.graphMuted}>{t('graph.none')}</span>}</td>
                <td>{node.unblocks.length > 0 ? node.unblocks.map(subjectOf).join(' · ') : <span className={css.graphMuted}>{t('graph.none')}</span>}</td>
                <td>{node.onCriticalPath && node.criticalOrder !== null ? <span className={css.graphCriticalMark}>{t('graph.critical.position', { order: node.criticalOrder + 1 })}</span> : <span className={css.graphMuted}>{t('graph.none')}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
