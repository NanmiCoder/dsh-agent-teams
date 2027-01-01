/** Accessible live DAG: cards are real buttons in the tab order, edges are decorative SVG. */
import { useId, useMemo, useState } from 'react';
import css from './Supervision.module.css';
import type { SupervisionSnapshot, SupervisionTask } from './supervision-api.ts';
import type { TaskGraphAnalysis } from './team-graph.ts';
import type { SupervisionTranslate } from './supervision-locales.ts';
import {
  DEFAULT_SUPERVISION_ZOOM_INDEX, EMPTY_SUPERVISION_FILTERS, SUPERVISION_NODE_HEIGHT, SUPERVISION_NODE_WIDTH, SUPERVISION_ZOOM_LEVELS,
  computeDagLayout, filterAssigneeOptions, filterSupervisionTasks, hasActiveFilters, normalizeTaskState, priorityText, reviewBadge,
  reviewBadgeText, stateLabelKey, taskAssigneeName, UNASSIGNED_FILTER, type SupervisionFilters,
} from './supervision-model.ts';

export interface SupervisionGraphProps {
  readonly snapshot: SupervisionSnapshot;
  readonly tasks: readonly SupervisionTask[];
  readonly analysis: TaskGraphAnalysis;
  readonly locale: string;
  readonly tr: SupervisionTranslate;
  readonly selectedTaskId?: string;
  readonly onSelectTask: (taskId: string, trigger?: HTMLElement) => void;
  readonly onAddTask: (trigger: HTMLElement) => void;
  readonly actionsDisabled?: boolean;
}

export function SupervisionGraph({ snapshot, tasks, analysis, locale, tr, selectedTaskId, onSelectTask, onAddTask, actionsDisabled = false }: SupervisionGraphProps) {
  const [filters, setFilters] = useState<SupervisionFilters>(EMPTY_SUPERVISION_FILTERS);
  const [zoomIndex, setZoomIndex] = useState(DEFAULT_SUPERVISION_ZOOM_INDEX);
  const rawId = useId();
  const baseId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = 'sup-graph-title-' + baseId;
  const zoom = SUPERVISION_ZOOM_LEVELS[zoomIndex] ?? 1;
  const assigneeOptions = useMemo(() => filterAssigneeOptions(tasks), [tasks]);
  const visible = useMemo(() => filterSupervisionTasks(tasks, snapshot, analysis, filters), [tasks, snapshot, analysis, filters]);
  const visibleIds = useMemo(() => new Set(visible.map(task => task.id)), [visible]);
  const layout = useMemo(() => computeDagLayout(tasks, visible, analysis), [tasks, visible, analysis]);
  const active = hasActiveFilters(filters);
  const patch = (next: Partial<SupervisionFilters>) => setFilters(prev => ({ ...prev, ...next }));
  const zoomPercent = Math.round(zoom * 100);
  const criticalLabel = analysis.criticalPath.map(id => '#' + id).join(' → ');
  const cycleLabel = analysis.cycleIds.map(id => '#' + id).join(', ');
  const missingLabel = analysis.missingDependencies.join(', ');
  const markerNormal = 'sup-arrow-' + baseId;
  const markerCritical = 'sup-arrow-critical-' + baseId;
  const canvasLabel = tr('sup.graph.canvasLabel', { nodes: layout.nodes.length, edges: layout.edges.length });

  return (
    <section className={css.graphSection} aria-labelledby={titleId} data-sup-graph>
      <div className={css.sectionHead}>
        <div className={css.sectionIntro}>
          <h3 id={titleId} className={css.sectionTitle}>{tr('sup.graph.title')}</h3>
          <p className={css.hint}>{tr('sup.graph.subtitle')}</p>
        </div>
        <div className={css.sectionActions}>
          <span className={css.countPill} data-dag-count>{tr('sup.graph.count', { visible: visible.length, total: tasks.length })}</span>
          <button type="button" className={css.primaryButton} data-sup-add-task disabled={actionsDisabled} aria-disabled={actionsDisabled} onClick={event => { if (!actionsDisabled) onAddTask(event.currentTarget); }}>{tr('sup.graph.addTask')}</button>
        </div>
      </div>

      {tasks.length === 0 ? (
        <div className={css.emptyBox} data-dag-empty>
          <strong>{tr('sup.graph.empty')}</strong>
          <span>{tr('sup.graph.emptyHint')}</span>
        </div>
      ) : (
        <>
          <div className={css.dagToolbar} role="group" aria-label={tr('sup.graph.viewLabel')}>
            <label className={css.field + ' ' + css.dagSearch}>
              <span className={css.srOnly}>{tr('sup.graph.search')}</span>
              <input type="search" className={css.input} data-dag-search value={filters.query} placeholder={tr('sup.graph.search')} onChange={event => patch({ query: event.target.value })} />
            </label>
            <label className={css.field + ' ' + css.dagSelect}>
              <span className={css.fieldCaption}>{tr('sup.graph.stateFilter')}</span>
              <select className={css.select} data-dag-state value={filters.state} onChange={event => patch({ state: event.target.value })}>
                <option value="">{tr('sup.graph.allStates')}</option>
                {(['open', 'blocked', 'claimed', 'running', 'completed', 'failed', 'cancelled'] as const).map(state => <option key={state} value={state}>{tr(stateLabelKey(state))}</option>)}
              </select>
            </label>
            <label className={css.field + ' ' + css.dagSelect}>
              <span className={css.fieldCaption}>{tr('sup.graph.assigneeFilter')}</span>
              <select className={css.select} data-dag-assignee value={filters.assignee} onChange={event => patch({ assignee: event.target.value })}>
                <option value="">{tr('sup.graph.allAssignees')}</option>
                {assigneeOptions.map(name => <option key={name} value={name}>{name}</option>)}
                <option value={UNASSIGNED_FILTER}>{tr('sup.graph.unassigned')}</option>
              </select>
            </label>
            <button type="button" className={css.filterToggle} data-dag-critical-toggle aria-pressed={filters.criticalOnly} data-active={filters.criticalOnly} onClick={() => patch({ criticalOnly: !filters.criticalOnly })}>{tr('sup.graph.criticalOnly')}</button>
            <div className={css.zoomGroup} role="group" aria-label={tr('sup.graph.zoomLabel', { percent: zoomPercent })}>
              <button type="button" className={css.secondaryButton + ' ' + css.iconCompact} data-dag-zoom-out aria-label={tr('sup.graph.zoomOut')} title={tr('sup.graph.zoomOut')} disabled={zoomIndex <= 0} onClick={() => setZoomIndex(index => Math.max(0, index - 1))}>−</button>
              <output className={css.zoomLabel} data-dag-zoom-label aria-live="polite">{zoomPercent}%</output>
              <button type="button" className={css.secondaryButton + ' ' + css.iconCompact} data-dag-zoom-in aria-label={tr('sup.graph.zoomIn')} title={tr('sup.graph.zoomIn')} disabled={zoomIndex >= SUPERVISION_ZOOM_LEVELS.length - 1} onClick={() => setZoomIndex(index => Math.min(SUPERVISION_ZOOM_LEVELS.length - 1, index + 1))}>+</button>
            </div>
          </div>

          <div className={css.criticalSummary} data-dag-critical-summary>
            {analysis.criticalPath.length > 0
              ? <p><strong>{tr('sup.graph.criticalTitle', { count: analysis.criticalPath.length })}:</strong> <span className={css.criticalPathText}>{criticalLabel}</span></p>
              : <p>{tr('sup.graph.criticalNone')}</p>}
            <p className={css.hint}>{tr('sup.graph.criticalHint')}</p>
          </div>
          {analysis.cycleIds.length > 0 && <p className={css.warningBox} role="status" data-dag-cycle-warning>{tr('sup.graph.cycleWarning', { tasks: cycleLabel })}</p>}
          {analysis.missingDependencies.length > 0 && <p className={css.warningBox} role="status" data-dag-missing-warning>{tr('sup.graph.missingWarning', { tasks: missingLabel })}</p>}

          {visible.length === 0 ? (
            <div className={css.emptyBox} data-dag-no-match>
              <strong>{tr('sup.graph.noMatch')}</strong>
              <button type="button" className={css.secondaryButton} data-dag-clear-filters onClick={() => setFilters(EMPTY_SUPERVISION_FILTERS)}>{tr('sup.graph.clearFilters')}</button>
            </div>
          ) : (
            <div className={css.dagViewport} tabIndex={0} role="region" aria-label={tr('sup.graph.viewLabel')} data-dag-viewport>
              <div className={css.dagSizer} style={{ width: layout.width * zoom, height: layout.height * zoom }}>
                <div className={css.dagCanvas} style={{ width: layout.width, height: layout.height, transform: 'scale(' + zoom + ')' }} data-dag-zoom={zoom}>
                  <svg className={css.dagEdges} width={layout.width} height={layout.height} viewBox={'0 0 ' + layout.width + ' ' + layout.height} aria-hidden="true" focusable="false" data-dag-edges>
                    <defs>
                      <marker id={markerNormal} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" className={css.edgeArrow} /></marker>
                      <marker id={markerCritical} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" className={css.edgeArrowCritical} /></marker>
                    </defs>
                    {layout.edges.map(edge => <path key={edge.from + '->' + edge.to} d={edge.path} className={edge.critical ? css.dagEdgeCritical : css.dagEdge} data-dag-edge={edge.from + '->' + edge.to} data-critical={edge.critical ? 'true' : 'false'} fill="none" markerEnd={'url(#' + (edge.critical ? markerCritical : markerNormal) + ')'} />)}
                  </svg>
                  {layout.nodes.map(position => {
                    const task = tasks.find(item => item.id === position.id)!;
                    const state = normalizeTaskState(task, snapshot.readiness);
                    const assignee = taskAssigneeName(task);
                    const priority = priorityText(task.priority, tr);
                    const badge = reviewBadge(task);
                    const nodeAnalysis = analysis.byId[task.id];
                    const onCritical = nodeAnalysis?.onCriticalPath === true;
                    const selected = selectedTaskId === task.id;
                    const aria = tr('sup.graph.nodeAria', { id: task.id, subject: task.subject, state: tr(stateLabelKey(state)), assignee: assignee ?? tr('sup.graph.unassignedShort'), priority, review: badge ? tr('sup.graph.ariaReview') : '', critical: onCritical ? tr('sup.graph.ariaCritical') : '' });
                    return (
                      <button
                        key={task.id} type="button" className={css.dagNode}
                        data-dag-node={task.id} data-state={state} data-critical={onCritical ? 'true' : 'false'} data-selected={selected ? 'true' : 'false'} data-review={badge ?? ''} data-in-cycle={nodeAnalysis?.inCycle ? 'true' : 'false'}
                        data-priority={task.priority ?? 'normal'} style={{ left: position.x, top: position.y, width: SUPERVISION_NODE_WIDTH, height: SUPERVISION_NODE_HEIGHT }}
                        aria-pressed={selected} aria-label={aria} title={task.subject}
                        onClick={event => onSelectTask(task.id, event.currentTarget)}
                      >
                        <span className={css.nodeTop}>
                          <span className={css.nodeId}>#{task.id}</span>
                          <span className={css.nodeStatePill} data-state={state}>{tr(stateLabelKey(state))}</span>
                        </span>
                        <span className={css.nodeSubject}>{task.subject}</span>
                        <span className={css.nodeMeta}>
                          <span className={css.nodeAssignee} data-unassigned={assignee === undefined ? 'true' : 'false'}>{assignee ?? tr('sup.graph.unassignedShort')}</span>
                          <span className={css.nodePriority} data-priority={task.priority ?? 'normal'}>{priority}</span>
                        </span>
                        {(badge || onCritical || task.reassigning) && (
                          <span className={css.nodeFlags}>
                            {onCritical && <span className={css.nodeFlagCritical}>{tr('sup.graph.criticalBadge')}</span>}
                            {badge && <span className={css.nodeFlagReview} data-review-flag={badge}>{reviewBadgeText(badge, tr)}</span>}
                            {task.reassigning && <span className={css.nodeFlagReassign}>{tr('sup.reassigning')}</span>}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <p className={css.hint + ' ' + css.graphHint} data-dag-hint>{tr('sup.graph.keyboardHint')}</p>
        </>
      )}
    </section>
  );
}
