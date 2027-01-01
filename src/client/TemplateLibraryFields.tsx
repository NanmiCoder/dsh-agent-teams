/**
 * Field groups for the custom template studio. Purely presentational: all state lives in TemplateLibrary.
 */
import { useId } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import type { StudioMember, StudioTask } from './template-library.ts'
import { STORED_TASK_KINDS, STUDIO_LIMITS, splitLineList } from './template-library.ts'
import css from './TemplateLibrary.module.css'

interface InvalidPaths { has(path: string): boolean }

const MEMBER_ADVANCED_KEYS = ['provider', 'model', 'reasoningEffort', 'executionPrompt', 'toolPolicy', 'fallback.provider', 'fallback.model'] as const
const TASK_ADVANCED_KEYS = ['description', 'round', 'objective', 'inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals', 'reviewedTaskId', 'sourceTaskId', 'sourceFindingIds', 'coverageOf'] as const

function labelWithRequired(text: string, required: boolean): ReactNode {
  return <>{text}{required ? <span className={css.required} aria-hidden="true"> *</span> : null}</>
}

export interface MemberEditorProps {
  t: AgentTeamsTranslate
  member: StudioMember
  index: number
  count: number
  invalid: InvalidPaths
  onChange: (patch: Partial<StudioMember>) => void
  onMove: (delta: number) => void
  onRemove: () => void
}

export function MemberEditor({ t, member, index, count, invalid, onChange, onMove, onRemove }: MemberEditorProps): ReactElement {
  const prefix = `members.${index}`
  const label = member.name.trim() || t('template.lib.member.unnamed', { index: index + 1 })
  const advancedOpen = MEMBER_ADVANCED_KEYS.some((key) => invalid.has(`${prefix}.${key}`))
  const bad = (key: string): true | undefined => (invalid.has(`${prefix}.${key}`) ? true : undefined)
  return (
    <li className={css.itemCard} data-template-member={index}>
      <div className={css.itemHead}>
        <span className={css.itemTitle}>{t('template.lib.member.n', { index: index + 1 })}</span>
        <div className={css.itemTools}>
          <button type="button" className={css.iconBtn} data-member-up disabled={index === 0} aria-label={`${t('template.lib.moveUp')}: ${label}`} title={t('template.lib.moveUp')} onClick={() => onMove(-1)}><span aria-hidden="true">↑</span></button>
          <button type="button" className={css.iconBtn} data-member-down disabled={index >= count - 1} aria-label={`${t('template.lib.moveDown')}: ${label}`} title={t('template.lib.moveDown')} onClick={() => onMove(1)}><span aria-hidden="true">↓</span></button>
          <button type="button" className={`${css.iconBtn} ${css.iconDanger}`} data-member-remove disabled={count <= 1} aria-label={`${t('template.lib.member.remove')}: ${label}`} title={t('template.lib.member.remove')} onClick={onRemove}><span aria-hidden="true">×</span></button>
        </div>
      </div>
      <div className={css.grid2}>
        <label className={css.field}>
          <span className={css.label}>{labelWithRequired(t('template.lib.field.memberName'), true)}</span>
          <input className={css.input} data-member-name value={member.name} maxLength={STUDIO_LIMITS.provider} required placeholder={t('template.lib.member.namePlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('name')} onChange={(event) => onChange({ name: event.target.value })} />
        </label>
        <label className={css.field}>
          <span className={css.label}>{t('template.lib.field.role')}</span>
          <input className={css.input} data-member-role value={member.role} maxLength={STUDIO_LIMITS.role} placeholder={t('template.lib.member.rolePlaceholder')} autoComplete="off" aria-invalid={bad('role')} onChange={(event) => onChange({ role: event.target.value })} />
        </label>
      </div>
      <details className={css.advanced} open={advancedOpen || undefined}>
        <summary className={css.summary}>{t('template.lib.member.advanced')}</summary>
        <div className={css.advancedBody}>
          <div className={css.grid2}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.provider')}</span>
              <input className={css.input} data-member-provider value={member.provider} maxLength={STUDIO_LIMITS.provider} placeholder={t('template.lib.member.providerPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('provider')} onChange={(event) => onChange({ provider: event.target.value })} />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.model')}</span>
              <input className={css.input} data-member-model value={member.model} maxLength={STUDIO_LIMITS.model} placeholder={t('template.lib.member.modelPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('model')} onChange={(event) => onChange({ model: event.target.value })} />
            </label>
          </div>
          <div className={css.grid2}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.fallback')}</span>
              <div className={css.pair}>
                <input className={css.input} data-member-fallback-provider value={member.fallbackProvider} maxLength={STUDIO_LIMITS.provider} placeholder={t('template.lib.field.provider')} aria-label={`${t('template.lib.field.fallback')} ${t('template.lib.field.provider')}`} autoComplete="off" spellCheck={false} aria-invalid={bad('fallback.provider') || bad('fallback')} onChange={(event) => onChange({ fallbackProvider: event.target.value })} />
                <input className={css.input} data-member-fallback-model value={member.fallbackModel} maxLength={STUDIO_LIMITS.model} placeholder={t('template.lib.field.model')} aria-label={`${t('template.lib.field.fallback')} ${t('template.lib.field.model')}`} autoComplete="off" spellCheck={false} aria-invalid={bad('fallback.model') || bad('fallback')} onChange={(event) => onChange({ fallbackModel: event.target.value })} />
              </div>
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.toolPolicy')}</span>
              <input className={css.input} data-member-tool-policy value={member.toolPolicy} maxLength={STUDIO_LIMITS.toolPolicy} placeholder={t('template.lib.member.toolPolicyPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('toolPolicy')} onChange={(event) => onChange({ toolPolicy: event.target.value })} />
            </label>
          </div>
          <div className={css.grid2}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.reasoningEffort')}</span>
              <input className={css.input} data-member-reasoning value={member.reasoningEffort} maxLength={STUDIO_LIMITS.reasoningEffort} placeholder={t('template.lib.member.reasoningPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('reasoningEffort')} onChange={(event) => onChange({ reasoningEffort: event.target.value })} />
            </label>
          </div>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.executionPrompt')}</span>
            <textarea className={css.textarea} data-member-execution-prompt rows={3} value={member.executionPrompt} maxLength={STUDIO_LIMITS.executionPrompt} placeholder={t('template.lib.member.executionPromptPlaceholder')} aria-invalid={bad('executionPrompt')} onChange={(event) => onChange({ executionPrompt: event.target.value })} />
          </label>
          <p className={css.hint}>{t('template.lib.member.advancedHint')}</p>
        </div>
      </details>
    </li>
  )
}

export interface TaskEditorProps {
  t: AgentTeamsTranslate
  task: StudioTask
  index: number
  count: number
  members: readonly StudioMember[]
  invalid: InvalidPaths
  onChange: (patch: Partial<StudioTask>) => void
  onMove: (delta: number) => void
  onRemove: () => void
}

export function TaskEditor({ t, task, index, count, members, invalid, onChange, onMove, onRemove }: TaskEditorProps): ReactElement {
  const uid = useId()
  const prefix = `tasks.${index}`
  const idLabel = task.id.trim() || `#${index + 1}`
  const needsGateDetails = (task.kind === 'requirements' || task.kind === 'verification' || task.kind === 'integration')
    ? task.objective.trim() === '' || task.acceptance.trim() === ''
    : task.kind === 'implementation'
      ? task.inScope.trim() === '' || task.verify.trim() === ''
      : task.kind === 'review'
        ? task.reviewedTaskId.trim() === '' || task.objective.trim() === '' || task.acceptance.trim() === ''
        : task.kind === 'repair'
          ? task.sourceTaskId.trim() === '' || task.sourceFindingIds.trim() === '' || task.inScope.trim() === '' || task.verify.trim() === ''
          : false
  const advancedOpen = needsGateDetails || TASK_ADVANCED_KEYS.some((key) => invalid.has(`${prefix}.${key}`))
  const bad = (key: string): true | undefined => (invalid.has(`${prefix}.${key}`) ? true : undefined)
  const options = Array.from(new Set(members.map((member) => member.name.trim()).filter((name) => name !== '')))
  const assignee = task.assignee.trim()
  const missingAssignee = assignee !== '' && !options.includes(assignee)
  const inScopeCount = splitLineList(task.inScope).length
  return (
    <li className={css.itemCard} data-task-editor={index} data-kind={task.kind}>
      <div className={css.itemHead}>
        <span className={css.itemTitle}>{t('template.lib.task.n', { index: index + 1, id: idLabel })}</span>
        <div className={css.itemTools}>
          <button type="button" className={css.iconBtn} data-task-up disabled={index === 0} aria-label={`${t('template.lib.moveUp')}: ${idLabel}`} title={t('template.lib.moveUp')} onClick={() => onMove(-1)}><span aria-hidden="true">↑</span></button>
          <button type="button" className={css.iconBtn} data-task-down disabled={index >= count - 1} aria-label={`${t('template.lib.moveDown')}: ${idLabel}`} title={t('template.lib.moveDown')} onClick={() => onMove(1)}><span aria-hidden="true">↓</span></button>
          <button type="button" className={`${css.iconBtn} ${css.iconDanger}`} data-task-remove aria-label={`${t('template.lib.task.remove')}: ${idLabel}`} title={t('template.lib.task.remove')} onClick={onRemove}><span aria-hidden="true">×</span></button>
        </div>
      </div>
      <div className={css.grid3}>
        <label className={css.field}>
          <span className={css.label}>{labelWithRequired(t('template.lib.task.id'), true)}</span>
          <input className={css.input} data-task-id value={task.id} maxLength={STUDIO_LIMITS.provider} required placeholder={t('template.lib.task.idPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('id')} onChange={(event) => onChange({ id: event.target.value })} />
        </label>
        <label className={css.field}>
          <span className={css.label}>{labelWithRequired(t('template.lib.task.assignee'), true)}</span>
          <select className={css.select} data-task-assignee value={assignee} required aria-invalid={bad('assignee') || (missingAssignee ? true : undefined)} onChange={(event) => onChange({ assignee: event.target.value })}>
            <option value="">{t('template.lib.task.assigneePlaceholder')}</option>
            {options.map((name) => <option key={name} value={name}>{name}</option>)}
            {missingAssignee ? <option value={assignee}>{t('template.lib.task.assigneeMissing', { name: assignee })}</option> : null}
          </select>
        </label>
        <label className={css.field}>
          <span className={css.label}>{labelWithRequired(t('template.lib.task.kind'), true)}</span>
          <select className={css.select} data-task-kind value={task.kind} aria-invalid={bad('kind')} onChange={(event) => onChange({ kind: event.target.value })}>
            {STORED_TASK_KINDS.map((kind) => <option key={kind} value={kind}>{t(`template.lib.task.kind.${kind}` as AgentTeamsLocaleKey)}</option>)}
          </select>
        </label>
      </div>
      <label className={css.field}>
        <span className={css.label}>{labelWithRequired(t('template.lib.task.subject'), true)}</span>
        <input className={css.input} data-task-subject value={task.subject} maxLength={STUDIO_LIMITS.taskSubject} required placeholder={t('template.lib.task.subjectPlaceholder')} aria-invalid={bad('subject')} onChange={(event) => onChange({ subject: event.target.value })} />
      </label>
      <label className={css.field}>
        <span className={css.label}>{t('template.lib.task.dependencies')}</span>
        <input className={css.input} data-task-dependencies value={task.dependencies} placeholder={t('template.lib.task.dependenciesPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('dependencies')} aria-describedby={`${uid}-deps`} onChange={(event) => onChange({ dependencies: event.target.value })} />
        <span className={css.hint} id={`${uid}-deps`}>{t('template.lib.task.dependenciesHint')}</span>
      </label>
      <details className={css.advanced} open={advancedOpen || undefined}>
        <summary className={css.summary}>{t('template.lib.task.advanced')}</summary>
        <div className={css.advancedBody}>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.taskDescription')}</span>
            <textarea className={css.textarea} data-task-description rows={2} value={task.description} maxLength={STUDIO_LIMITS.taskText} aria-invalid={bad('description')} onChange={(event) => onChange({ description: event.target.value })} />
          </label>
          <div className={css.grid2}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.task.round')}</span>
              <input className={css.input} data-task-round type="text" inputMode="numeric" value={task.round} placeholder="1" aria-invalid={bad('round')} aria-describedby={`${uid}-round`} onChange={(event) => onChange({ round: event.target.value })} />
              <span className={css.hint} id={`${uid}-round`}>{t('template.lib.task.roundHint')}</span>
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.reviewedTaskId')}</span>
              <input className={css.input} data-task-reviewed value={task.reviewedTaskId} maxLength={STUDIO_LIMITS.provider} placeholder={t('template.lib.task.reviewedPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('reviewedTaskId') || bad('kind') || (task.kind === 'review' && task.reviewedTaskId.trim() === '' ? true : undefined)} onChange={(event) => onChange({ reviewedTaskId: event.target.value })} />
            </label>
          </div>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.objective')}</span>
            <textarea className={css.textarea} data-task-objective rows={2} value={task.objective} maxLength={STUDIO_LIMITS.goal} aria-invalid={bad('objective')} onChange={(event) => onChange({ objective: event.target.value })} />
          </label>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.inScope')}</span>
            <textarea className={css.textarea} data-task-in-scope rows={2} value={task.inScope} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.listPlaceholder')} aria-invalid={bad('inScope')} aria-describedby={`${uid}-inscope`} onChange={(event) => onChange({ inScope: event.target.value })} />
            <span className={css.hint} id={`${uid}-inscope`}>{t('template.lib.task.scopeHint', { count: inScopeCount })}</span>
          </label>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.outOfScope')}</span>
            <textarea className={css.textarea} data-task-out-of-scope rows={2} value={task.outOfScope} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.listPlaceholder')} aria-invalid={bad('outOfScope')} onChange={(event) => onChange({ outOfScope: event.target.value })} />
          </label>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.acceptance')}</span>
            <textarea className={css.textarea} data-task-acceptance rows={2} value={task.acceptance} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.acceptancePlaceholder')} aria-invalid={bad('acceptance')} onChange={(event) => onChange({ acceptance: event.target.value })} />
          </label>
          <label className={css.field}>
            <span className={css.label}>{t('template.lib.field.verify')}</span>
            <textarea className={css.textarea} data-task-verify rows={2} value={task.verify} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.verifyPlaceholder')} aria-invalid={bad('verify')} onChange={(event) => onChange({ verify: event.target.value })} />
          </label>
          <div className={css.grid2}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.deliverables')}</span>
              <textarea className={css.textarea} data-task-deliverables rows={2} value={task.deliverables} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.listPlaceholder')} aria-invalid={bad('deliverables')} onChange={(event) => onChange({ deliverables: event.target.value })} />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.nonGoals')}</span>
              <textarea className={css.textarea} data-task-non-goals rows={2} value={task.nonGoals} maxLength={STUDIO_LIMITS.taskText} placeholder={t('template.lib.task.listPlaceholder')} aria-invalid={bad('nonGoals')} onChange={(event) => onChange({ nonGoals: event.target.value })} />
            </label>
          </div>
          <div className={css.grid3}>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.sourceTaskId')}</span>
              <input className={css.input} data-task-source value={task.sourceTaskId} maxLength={STUDIO_LIMITS.provider} autoComplete="off" spellCheck={false} aria-invalid={bad('sourceTaskId') || (task.kind === 'repair' && task.sourceTaskId.trim() === '' ? true : undefined)} onChange={(event) => onChange({ sourceTaskId: event.target.value })} />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.task.findingIds')}</span>
              <input className={css.input} data-task-finding-ids value={task.sourceFindingIds} placeholder={t('template.lib.task.findingIdsPlaceholder')} autoComplete="off" spellCheck={false} aria-invalid={bad('sourceFindingIds') || (task.kind === 'repair' && task.sourceFindingIds.trim() === '' ? true : undefined)} onChange={(event) => onChange({ sourceFindingIds: event.target.value })} />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.coverageOf')}</span>
              <input className={css.input} data-task-coverage value={task.coverageOf} maxLength={STUDIO_LIMITS.taskText} autoComplete="off" aria-invalid={bad('coverageOf')} onChange={(event) => onChange({ coverageOf: event.target.value })} />
            </label>
          </div>
          <p className={css.hint}>{t('template.lib.task.advancedHint')}</p>
        </div>
      </details>
    </li>
  )
}
