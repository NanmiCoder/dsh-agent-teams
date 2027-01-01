/** Advanced v2 template studio: declared variables, validated render preview, advisory estimate, revisions, rollback/clone, export/import. Never stages or sends a team. */
import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import type { ChangeEvent, ReactElement } from 'react'
import type { AgentTeamsTranslate } from './locales.ts'
import { buildLibraryComposerText, type StoredDefinition, type StoredTemplateView } from './template-library.ts'
import css from './V05TemplateStudio.module.css'
import {
  cloneTemplateRevisionV2, diffTemplateRevisionsV2, dryRunTemplateV2, exportTemplatePackageV2, importTemplatePackageV2,
  listTemplateRevisionsV2, listTemplatesV2, previewTemplateV2, rollbackTemplateV2, saveTemplateV2,
  type StoredTemplateV2, type TemplateCollisionMode, type TemplateDefinitionV2, type TemplateEstimateV2,
  type TemplatePreviewV2, type TemplateRevisionDiffV2, type TemplateRevisionV2, type TemplateVariableTypeV2,
} from './v05-api.ts'
import { v05ErrorText, v05HasMessage, v05Translator } from './v05-locales.ts'
import { boundedJson, costValueText, downloadTextFile, formatDateTime, formatMinutesRange, formatNumber, formatUsd, safeFileSlug, text } from './v05-model.ts'

export interface TemplateStudioProps {
  readonly locale: string
  /** Official composer insertion. Resolves true only when text reached the composer. */
  readonly onInsertDraft: (text: string) => boolean | Promise<boolean>
  readonly onClose: () => void
  readonly onTemplatesChanged?: () => void
}

interface Notice { readonly tone: 'info' | 'success' | 'error'; readonly text: string }
interface EditableVariable { name: string; type: TemplateVariableTypeV2; required: boolean; description: string; defaultValue: string; options: string }
interface EditorState { id?: string; baseVersion?: number; base: TemplateDefinitionV2; name: string; goal: string; description: string; variables: EditableVariable[]; dirty: boolean }
const VARIABLE_TYPES: readonly TemplateVariableTypeV2[] = ['string', 'number', 'integer', 'boolean', 'enum']
const COLLISIONS: readonly TemplateCollisionMode[] = ['error', 'rename', 'overwrite', 'skip']
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_IMPORT_BYTES = 1_000_000

function cloneDefinition(def: TemplateDefinitionV2): TemplateDefinitionV2 { return JSON.parse(JSON.stringify(def)) as TemplateDefinitionV2 }
function editableVariables(def: TemplateDefinitionV2): EditableVariable[] {
  return (def.variables ?? []).map((v) => ({ name: v.name, type: v.type, required: v.required, description: v.description ?? '', defaultValue: v.default ?? '', options: (v.options ?? []).join(', ') }))
}
function editorFrom(template: StoredTemplateV2): EditorState {
  const base = cloneDefinition(template.definition)
  return { id: template.id, baseVersion: template.version, base, name: template.name, goal: base.goal, description: base.description ?? '', variables: editableVariables(base), dirty: false }
}
function shortDigest(value: string): string { return value.length > 16 ? value.slice(0, 16) + '…' : value }
function diffValue(value: unknown, t: (key: string, params?: Readonly<Record<string, string | number>>) => string): string {
  if (value === undefined) return t('t2.emptyValue')
  return boundedJson(value, 320).text
}

export interface TemplateStudioHandle {
  /** Closes the editor/studio, prompting first when the v2 draft has unsaved edits. */
  requestClose(): void
  /** Runs immediately, or only after the user confirms discarding the dirty v2 editor. */
  guardLeave(run: () => void): void
}
export const TemplateStudio = forwardRef<TemplateStudioHandle, TemplateStudioProps>(function TemplateStudio({ locale, onInsertDraft, onClose, onTemplatesChanged }, ref): ReactElement {
  const t = v05Translator(locale)
  const revisionActionText = (action: string): string => v05HasMessage('t2.rev.act.' + action) ? t('t2.rev.act.' + action) : action
  const uid = useId()
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [templates, setTemplates] = useState<readonly StoredTemplateV2[]>([])
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [listError, setListError] = useState('')
  const [listNonce, setListNonce] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  const [variables, setVariables] = useState<Readonly<Record<string, string>>>({})
  const [preview, setPreview] = useState<{ readonly key: string; readonly value: TemplatePreviewV2 } | undefined>(undefined)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<string | undefined>(undefined)
  const [estimate, setEstimate] = useState<{ readonly key: string; readonly value: TemplateEstimateV2 } | undefined>(undefined)
  const [estimateBusy, setEstimateBusy] = useState(false)
  const [estimateError, setEstimateError] = useState<string | undefined>(undefined)
  const [inserting, setInserting] = useState(false)
  const [cloning, setCloning] = useState(false)
  const [editor, setEditor] = useState<EditorState | undefined>(undefined)
  const [editorError, setEditorError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [discardPrompt, setDiscardPrompt] = useState(false)
  const [revisions, setRevisions] = useState<readonly TemplateRevisionV2[]>([])
  const [revState, setRevState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [revNonce, setRevNonce] = useState(0)
  const [revFrom, setRevFrom] = useState(1)
  const [revTo, setRevTo] = useState(1)
  const [diff, setDiff] = useState<TemplateRevisionDiffV2 | undefined>(undefined)
  const [diffBusy, setDiffBusy] = useState(false)
  const [revBusy, setRevBusy] = useState<string | undefined>(undefined)
  const [rollbackVersion, setRollbackVersion] = useState<number | undefined>(undefined)
  const [cloneVersion, setCloneVersion] = useState<number | undefined>(undefined)
  const [cloneName, setCloneName] = useState('')
  const [exporting, setExporting] = useState(false)
  const [importText, setImportText] = useState('')
  const [collision, setCollision] = useState<TemplateCollisionMode>('rename')
  const [overwritePrompt, setOverwritePrompt] = useState(false)
  const [importing, setImporting] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const pendingLeaveRef = useRef<(() => void) | undefined>(undefined)

  const selected = templates.find((item) => item.id === selectedId)
  const currentKey = selected === undefined ? '' : selected.id + '@' + String(selected.version) + '|' + JSON.stringify(variables)
  const fresh = preview !== undefined && preview.key === currentKey && !previewBusy
  const ready = fresh && preview.value.ready
  const estimateFresh = estimate !== undefined && estimate.key === currentKey

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setListState('loading'); setListError('')
    listTemplatesV2({ signal: controller.signal }).then((body) => {
      if (cancelled) return
      const rows = body.templates ?? []
      setTemplates(rows); setListState('ready')
      setSelectedId((previous) => rows.some((item) => item.id === previous) ? previous : (rows[0]?.id ?? ''))
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setTemplates([]); setListError(v05ErrorText(error, locale)); setListState('error')
    })
    return () => { cancelled = true; controller.abort() }
  }, [listNonce, locale])

  /* Reset variable values when the selected revision changes. */
  useEffect(() => {
    if (selected === undefined) { setVariables({}); return }
    const next: Record<string, string> = {}
    for (const variable of selected.definition.variables ?? []) next[variable.name] = variable.default ?? ''
    setVariables(next)
    setPreview(undefined); setEstimate(undefined); setPreviewError(undefined); setEstimateError(undefined)
  }, [selectedId, selected?.version])

  useEffect(() => {
    setDiff(undefined); setRollbackVersion(undefined); setCloneVersion(undefined)
    if (selectedId === '') { setRevisions([]); setRevState('ready'); return }
    let cancelled = false
    const controller = new AbortController()
    setRevState('loading')
    listTemplateRevisionsV2(selectedId, { signal: controller.signal }).then((rows) => {
      if (cancelled) return
      const ordered = [...rows].sort((a, b) => a.version - b.version)
      setRevisions(ordered); setRevState('ready')
      const last = ordered[ordered.length - 1]?.version ?? 1
      setRevTo(last); setRevFrom(ordered[ordered.length - 2]?.version ?? last)
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setRevisions([]); setRevState('error')
    })
    return () => { cancelled = true; controller.abort() }
  }, [selectedId, selected?.version, revNonce])

  const invalidatePreview = (): void => { setPreview(undefined); setEstimate(undefined); setPreviewError(undefined); setEstimateError(undefined) }
  const setVar = (name: string, value: string): void => { invalidatePreview(); setVariables((previous) => ({ ...previous, [name]: value })) }
  const selectTemplate = (id: string): void => {
    if (id === selectedId) return
    if (editor?.dirty) { setDiscardPrompt(true); return }
    setEditor(undefined); setEditorError(undefined); setNotice(undefined); setImportText(''); setOverwritePrompt(false); setSelectedId(id); setVariables({}); invalidatePreview()
  }

  async function runPreview(): Promise<void> {
    if (selected === undefined || previewBusy) return
    const id = selected.id; const key = currentKey; const values = { ...variables }
    setPreviewBusy(true); setPreviewError(undefined); setEstimate(undefined); setEstimateError(undefined); setEstimateBusy(true)
    try {
      const rendered = await previewTemplateV2(id, values)
      if (!mounted.current || key !== currentKey) return
      setPreview({ key, value: rendered }); setPreviewBusy(false)
      try {
        const estimated = await dryRunTemplateV2(id, { variables: values })
        if (mounted.current && key === currentKey) setEstimate({ key, value: estimated })
      } catch (error: unknown) {
        if (mounted.current) setEstimateError(v05ErrorText(error, locale))
      } finally { if (mounted.current) setEstimateBusy(false) }
    } catch (error: unknown) {
      if (!mounted.current) return
      setPreviewError(v05ErrorText(error, locale)); setPreviewBusy(false); setEstimateBusy(false)
    }
  }

  async function useDraft(): Promise<void> {
    if (selected === undefined || preview === undefined || !ready || inserting) return
    const p = preview.value
    const view = { id: selected.id, name: p.name ?? selected.name, builtin: selected.builtin, readOnly: selected.readOnly, schemaVersion: selected.schemaVersion, version: p.version ?? selected.version, definition: p.definition as unknown as StoredDefinition } satisfies StoredTemplateView
    const draft = buildLibraryComposerText(view, t as unknown as AgentTeamsTranslate)
    setInserting(true); setNotice(undefined)
    try {
      const inserted = await onInsertDraft(draft)
      if (!mounted.current) return
      if (inserted) onClose(); else setNotice({ tone: 'error', text: t('t2.insertFailed') })
    } catch { if (mounted.current) setNotice({ tone: 'error', text: t('t2.insertFailed') }) } finally { if (mounted.current) setInserting(false) }
  }

  function replaceTemplate(saved: StoredTemplateV2): void {
    setTemplates((previous) => previous.some((item) => item.id === saved.id) ? previous.map((item) => item.id === saved.id ? saved : item) : [...previous, saved])
  }

  async function customize(): Promise<void> {
    if (selected === undefined || cloning) return
    setNotice(undefined)
    if (!selected.readOnly && !selected.builtin) { setEditorError(undefined); setEditor(editorFrom(selected)); return }
    setCloning(true)
    try {
      const saved = await cloneTemplateRevisionV2(selected.id, selected.version, { name: selected.name + ' (custom)' })
      if (!mounted.current) return
      replaceTemplate(saved); setSelectedId(saved.id); setEditorError(undefined); setEditor(editorFrom(saved)); onTemplatesChanged?.()
      setNotice({ tone: 'success', text: t('t2.rev.cloneDone', { name: saved.name, version: selected.version }) })
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setCloning(false) }
  }

  function requestLeaveEditor(): void { if (editor?.dirty) { pendingLeaveRef.current = undefined; setDiscardPrompt(true) } else { setEditor(undefined); setEditorError(undefined) } }
  useImperativeHandle(ref, () => ({
    requestClose(): void { if (editor === undefined) onClose(); else requestLeaveEditor() },
    guardLeave(run: () => void): void { if (editor?.dirty === true) { pendingLeaveRef.current = run; setDiscardPrompt(true) } else run() },
  }), [editor]);
  function updateEditor(patch: Partial<EditorState>): void { if (editor !== undefined) setEditor({ ...editor, ...patch, dirty: true }) }
  function updateVariable(index: number, patch: Partial<EditableVariable>): void {
    if (editor === undefined) return
    setEditor({ ...editor, variables: editor.variables.map((item, i) => i === index ? { ...item, ...patch } : item), dirty: true })
  }

  async function saveEditor(): Promise<void> {
    if (editor === undefined || saving) return
    const name = editor.name.trim(); const goal = editor.goal.trim()
    if (name === '') { setEditorError(t('t2.nameRequired')); return }
    if (goal === '') { setEditorError(t('t2.goalRequired')); return }
    const seen = new Set<string>()
    for (const variable of editor.variables) {
      const variableName = variable.name.trim()
      if (!VARIABLE_NAME.test(variableName)) { setEditorError(t('t2.varNameInvalid') + ' — ' + (variableName || '?')); return }
      if (seen.has(variableName)) { setEditorError(t('t2.varNameDuplicate') + ' — ' + variableName); return }
      seen.add(variableName)
      if (variable.type === 'enum' && variable.options.split(',').map((option) => option.trim()).filter((option) => option !== '').length === 0) { setEditorError(t('t2.varOptionsRequired') + ' — ' + variableName); return }
    }
    const definition = cloneDefinition(editor.base)
    definition.goal = goal
    if (editor.description.trim() === '') delete definition.description; else definition.description = editor.description.trim()
    const declared = editor.variables.map((variable) => {
      const out: Record<string, unknown> = { name: variable.name.trim(), type: variable.type, required: variable.required }
      if (variable.description.trim() !== '') out.description = variable.description.trim()
      if (!variable.required && variable.defaultValue.trim() !== '') out.default = variable.defaultValue.trim()
      if (variable.type === 'enum') out.options = variable.options.split(',').map((option) => option.trim()).filter((option) => option !== '')
      return out
    })
    if (declared.length > 0) definition.variables = declared as unknown as TemplateDefinitionV2['variables']; else delete definition.variables
    setSaving(true); setEditorError(undefined); setNotice(undefined)
    try {
      const saved = await saveTemplateV2(editor.id, name, definition)
      if (!mounted.current) return
      replaceTemplate(saved); setEditor(undefined); setSelectedId(saved.id); setVariables({}); invalidatePreview(); setRevNonce((n) => n + 1); onTemplatesChanged?.()
      setNotice({ tone: 'success', text: t('t2.saved', { name: saved.name, version: saved.version }) })
    } catch (error: unknown) { if (mounted.current) setEditorError(v05ErrorText(error, locale)) } finally { if (mounted.current) setSaving(false) }
  }

  async function compare(): Promise<void> {
    if (selected === undefined || diffBusy) return
    setDiffBusy(true); setDiff(undefined); setNotice(undefined)
    try {
      const result = await diffTemplateRevisionsV2(selected.id, revFrom, revTo)
      if (mounted.current) setDiff(result)
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setDiffBusy(false) }
  }

  async function rollback(version: number): Promise<void> {
    if (selected === undefined || revBusy !== undefined) return
    setRevBusy('rollback'); setNotice(undefined)
    try {
      const saved = await rollbackTemplateV2(selected.id, version)
      if (!mounted.current) return
      replaceTemplate(saved); setRollbackVersion(undefined); setRevNonce((n) => n + 1); setVariables({}); invalidatePreview(); onTemplatesChanged?.()
      setNotice({ tone: 'success', text: t('t2.rev.rollbackDone', { version: saved.version }) })
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setRevBusy(undefined) }
  }

  async function cloneRevision(version: number): Promise<void> {
    if (selected === undefined || revBusy !== undefined) return
    const name = cloneName.trim()
    if (name === '') { setNotice({ tone: 'error', text: t('t2.nameRequired') }); return }
    setRevBusy('clone'); setNotice(undefined)
    try {
      const saved = await cloneTemplateRevisionV2(selected.id, version, { name })
      if (!mounted.current) return
      replaceTemplate(saved); setCloneVersion(undefined); setSelectedId(saved.id); setEditor(undefined); setVariables({}); invalidatePreview(); onTemplatesChanged?.()
      setNotice({ tone: 'success', text: t('t2.rev.cloneDone', { name: saved.name, version }) })
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setRevBusy(undefined) }
  }

  async function exportPackage(): Promise<void> {
    if (selected === undefined || exporting) return
    setExporting(true); setNotice(undefined)
    try {
      const pkg = await exportTemplatePackageV2(selected.id)
      downloadTextFile(safeFileSlug(pkg.template.id) + '-v' + String(pkg.template.version) + '.json', JSON.stringify(pkg, null, 2), 'application/json')
      if (!mounted.current) return
      const redaction = pkg.redaction.applied ? t('t2.transfer.redacted', { fields: pkg.redaction.fields.join(', ') }) : t('t2.transfer.notRedacted')
      const warnings = pkg.warnings.length > 0 ? ' ' + t('t2.transfer.warnings') + ': ' + pkg.warnings.map((item) => item.message).join(' · ') : ''
      setNotice({ tone: 'success', text: t('t2.transfer.exported', { name: pkg.template.name, redaction }) + warnings })
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setExporting(false) }
  }

  async function readImportFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0]
    if (file === undefined) return
    setOverwritePrompt(false)
    if (file.size > MAX_IMPORT_BYTES) { setNotice({ tone: 'error', text: t('t2.transfer.fileTooLarge') }); event.target.value = ''; return }
    try { const content = await file.text(); if (mounted.current) setImportText(content) } catch { if (mounted.current) setNotice({ tone: 'error', text: t('t2.transfer.fileReadError') }) } finally { event.target.value = '' }
  }

  async function runImport(): Promise<void> {
    if (importing) return
    let parsed: unknown
    try { parsed = JSON.parse(importText) } catch { setNotice({ tone: 'error', text: t('err.invalid_json') }); return }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { setNotice({ tone: 'error', text: t('t2.transfer.notObject') }); return }
    if (collision === 'overwrite' && !overwritePrompt) { setOverwritePrompt(true); return }
    setImporting(true); setNotice(undefined)
    try {
      const result = await importTemplatePackageV2(parsed, { onCollision: collision })
      if (!mounted.current) return
      const saved = result.template
      replaceTemplate(saved); setSelectedId(saved.id); setImportText(''); setOverwritePrompt(false); setVariables({}); invalidatePreview(); setEditor(undefined); onTemplatesChanged?.()
      const action = t('t2.importAction.' + result.action)
      const messages = result.warnings.length > 0 ? ' ' + t('t2.transfer.importWarnings') + ': ' + result.warnings.join(' · ') : ''
      setNotice({ tone: 'success', text: t('t2.transfer.imported', { name: saved.name, action }) + messages })
    } catch (error: unknown) { if (mounted.current) setNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { if (mounted.current) setImporting(false) }
  }

  const noticeRole = notice?.tone === 'error' ? 'alert' : 'status'
  const estimateView = estimateFresh ? estimate?.value : undefined
  const basis = estimateValue(estimateView, 'basis')
  const assumptions = (estimateView as unknown as Record<string, unknown> | undefined)?.['assumptions'] as Record<string, unknown> | undefined
  const timeRange = formatMinutesRange(typeof estimateView?.time?.lowMinutes === 'number' ? estimateView.time.lowMinutes : null, typeof estimateView?.time?.highMinutes === 'number' ? estimateView.time.highMinutes : null, locale)
  const cost = estimateView?.cost
  const modelRows = Array.isArray(cost?.byModel) ? cost.byModel : []

  return (
    <div className={css.studio} data-v05-template-studio data-v2-state={listState} data-v2-editing={editor !== undefined || undefined}>
      <div className={css.topBar}>
        <button type="button" className={css.secondaryButton} data-v2-back onClick={() => { if (editor === undefined) onClose(); else requestLeaveEditor() }}><span aria-hidden="true">←</span> {t(editor === undefined ? 't2.back' : 'back')}</button>
        <div className={css.heading}><h3 className={css.title}>{t('t2.title')}</h3><p className={css.sub}>{t('t2.subtitle')}</p></div>
      </div>
      {notice !== undefined && <p className={css.notice} role={noticeRole} data-v2-notice data-tone={notice.tone}>{notice.text}</p>}
      {listState === 'loading' && <p className={css.loading} role="status" data-v2-loading>{t('loading')}</p>}
      {listState === 'error' && <div className={css.errorBox} role="alert" data-v2-list-error><p>{listError}</p><button type="button" className={css.secondaryButton} onClick={() => setListNonce((n) => n + 1)}>{t('retry')}</button></div>}
      {listState === 'ready' && templates.length === 0 && <p className={css.empty} data-v2-empty>{t('t2.listEmpty')}</p>}
      {editor !== undefined && (
        <form className={css.editor} data-v2-editor onSubmit={(event) => { event.preventDefault(); void saveEditor() }} noValidate>
          <div className={css.editorHead}><h4 className={css.sectionTitle}>{t('t2.edit')}</h4>{editor.baseVersion !== undefined && <span className={css.versionPill}>{t('t2.version', { version: editor.baseVersion })}</span>}</div>
          <p className={css.hint}>{t('t2.editor.subtitle')}</p>
          {editorError !== undefined && <p id="at-v2-editor-error" className={css.errorBox} role="alert" data-v2-editor-error>{editorError}</p>}
          <label className={css.field}><span>{t('t2.field.name')}</span><input className={css.input} data-v2-field="name" value={editor.name} maxLength={160} aria-invalid={editorError === t('t2.nameRequired') ? true : undefined} aria-describedby={editorError === t('t2.nameRequired') ? 'at-v2-editor-error' : undefined} onChange={(event) => updateEditor({ name: event.target.value })} /></label>
          <label className={css.field}><span>{t('t2.field.goal')}</span><textarea className={css.textarea} data-v2-field="goal" rows={3} value={editor.goal} aria-invalid={editorError === t('t2.goalRequired') ? true : undefined} aria-describedby={editorError === t('t2.goalRequired') ? 'at-v2-editor-error' : undefined} onChange={(event) => updateEditor({ goal: event.target.value })} /></label>
          <label className={css.field}><span>{t('t2.field.description')}</span><textarea className={css.textarea} data-v2-field="description" rows={2} value={editor.description} onChange={(event) => updateEditor({ description: event.target.value })} /></label>
          <fieldset className={css.fieldset}><legend className={css.sectionTitle}>{t('t2.variables')}</legend>
            {editor.variables.length === 0 && <p className={css.hint}>{t('t2.variablesNone')}</p>}
            {editor.variables.map((variable, index) => {
              const fieldId = uid + '-var-' + String(index)
              return (
                <div key={index} className={css.varCard} data-v2-variable={index}>
                  <div className={css.varGrid}>
                    <label className={css.field} htmlFor={fieldId + '-name'}><span>{t('t2.var.name')}</span><input id={fieldId + '-name'} className={css.input} data-v2-var-field="name" value={variable.name} onChange={(event) => updateVariable(index, { name: event.target.value })} /></label>
                    <label className={css.field} htmlFor={fieldId + '-type'}><span>{t('t2.var.type')}</span><select id={fieldId + '-type'} className={css.input} data-v2-var-field="type" value={variable.type} onChange={(event) => updateVariable(index, { type: event.target.value as TemplateVariableTypeV2 })}>{VARIABLE_TYPES.map((type) => <option key={type} value={type}>{t('t2.varType.' + type)}</option>)}</select></label>
                    <label className={css.checkField} htmlFor={fieldId + '-required'}><input id={fieldId + '-required'} type="checkbox" data-v2-var-field="required" checked={variable.required} onChange={(event) => updateVariable(index, { required: event.target.checked, ...(event.target.checked ? { defaultValue: '' } : {}) })} /><span>{t('t2.var.required')}</span></label>
                    <button type="button" className={css.dangerButton} data-v2-var-remove aria-label={t('t2.var.remove', { name: variable.name || '?' })} onClick={() => { if (editor !== undefined) setEditor({ ...editor, variables: editor.variables.filter((_, i) => i !== index), dirty: true }) }}>×</button>
                  </div>
                  <div className={css.varGrid}>
                    {variable.type === 'enum' ? <label className={css.field} htmlFor={fieldId + '-options'}><span>{t('t2.var.options')}</span><input id={fieldId + '-options'} className={css.input} data-v2-var-field="options" value={variable.options} onChange={(event) => updateVariable(index, { options: event.target.value })} /></label> : null}
                    {!variable.required && <label className={css.field} htmlFor={fieldId + '-default'}><span>{t('t2.var.default')}</span>{variable.type === 'boolean' ? <select id={fieldId + '-default'} className={css.input} data-v2-var-field="default" value={variable.defaultValue} onChange={(event) => updateVariable(index, { defaultValue: event.target.value })}><option value="">{t('t2.var.emptyOption')}</option><option value="true">{t('t2.var.true')}</option><option value="false">{t('t2.var.false')}</option></select> : <input id={fieldId + '-default'} className={css.input} data-v2-var-field="default" value={variable.defaultValue} onChange={(event) => updateVariable(index, { defaultValue: event.target.value })} />}</label>}
                    <label className={css.field} htmlFor={fieldId + '-description'}><span>{t('t2.var.description')}</span><input id={fieldId + '-description'} className={css.input} data-v2-var-field="description" value={variable.description} onChange={(event) => updateVariable(index, { description: event.target.value })} /></label>
                  </div>
                </div>
              )
            })}
            <button type="button" className={css.secondaryButton} data-v2-var-add onClick={() => { if (editor !== undefined) setEditor({ ...editor, variables: [...editor.variables, { name: '', type: 'string', required: true, description: '', defaultValue: '', options: '' }], dirty: true }) }}>{t('t2.var.add')}</button>
          </fieldset>
          <div className={css.editorActions}><button type="button" className={css.secondaryButton} disabled={saving} data-v2-editor-cancel onClick={requestLeaveEditor}>{t('cancel')}</button><button type="submit" className={css.primaryButton} disabled={saving} data-v2-save>{saving ? t('saving') : t('t2.saveNew')}</button></div>
        </form>
      )}
      {discardPrompt && editor !== undefined && (
        <div className={css.confirmBox} role="alertdialog" aria-labelledby={uid + '-dirty'} data-v2-dirty-prompt>
          <strong id={uid + '-dirty'}>{t('t2.dirtyTitle')}</strong><p>{t('t2.dirtyBody')}</p>
          <div className={css.inlineActions}><button type="button" className={css.secondaryButton} data-v2-dirty-stay onClick={() => { pendingLeaveRef.current = undefined; setDiscardPrompt(false) }}>{t('t2.dirtyStay')}</button><button type="button" className={css.dangerButton} data-v2-dirty-discard onClick={() => { const leave = pendingLeaveRef.current; pendingLeaveRef.current = undefined; setDiscardPrompt(false); if (leave !== undefined) leave(); else { setEditor(undefined); setEditorError(undefined) } }}>{t('t2.dirtyLeave')}</button></div>
        </div>
      )}
      {listState === 'ready' && templates.length > 0 && editor === undefined && selected !== undefined && (
        <>
          <div className={css.pickerRow}>
            <label className={css.field + ' ' + css.grow}><span>{t('t2.choose')}</span><select className={css.input} data-v2-template-select value={selectedId} onChange={(event) => selectTemplate(event.target.value)}>{templates.map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.version}{item.builtin ? ' · ' + t('t2.builtin') : ''}</option>)}</select></label>
            <button type="button" className={css.secondaryButton} disabled={cloning} data-v2-refresh onClick={() => setListNonce((n) => n + 1)}>{t('refresh')}</button>
          </div>
          <section className={css.card} aria-label={t('t2.rendered')}>
            <div className={css.cardHead}><h4 className={css.templateName}>{selected.name}</h4><div className={css.pills}><span className={css.pill} data-tone={selected.builtin || selected.readOnly ? 'info' : 'success'} data-v2-kind>{selected.builtin ? t('t2.builtin') : selected.readOnly ? t('t2.readOnly') : t('t2.custom')}</span><span className={css.versionPill} data-v2-version>{t('t2.version', { version: selected.version })}</span></div></div>
            <p className={css.goal}>{selected.definition.goal}</p>
            <p className={css.hint}>{selected.definition.description || t('t2.noDescription')}</p>
            <div className={css.metaRow}><span>{t('t2.meta', { members: selected.definition.members.length, tasks: selected.definition.tasks.length, model: selected.definition.members.map((m) => m.model || m.provider || '?').filter((v, i, a) => a.indexOf(v) === i).join(', ') || '—' })}</span><span className={css.idCode}>{selected.id}</span></div>
            <div className={css.inlineActions}><button type="button" className={css.secondaryButton} disabled={cloning} data-v2-customize onClick={() => void customize()}>{cloning ? t('t2.cloning') : selected.readOnly || selected.builtin ? t('t2.editCustomize') : t('t2.editExisting')}</button></div>
          </section>
          <section className={css.card} aria-labelledby={uid + '-variables'}>
            <h4 id={uid + '-variables'} className={css.sectionTitle}>{t('t2.variables')}</h4>
            <p className={css.hint}>{t('t2.variablesHint')}</p>
            {(selected.definition.variables ?? []).length === 0 && <p className={css.muted} data-v2-no-variables>{t('t2.variablesNone')}</p>}
            <div className={css.variablesGrid}>
              {(selected.definition.variables ?? []).map((variable) => {
                const inputId = uid + '-input-' + variable.name
                const value = variables[variable.name] ?? ''
                return (
                  <label key={variable.name} className={css.field} htmlFor={inputId}>
                    <span><code className={css.varName}>{variable.name}</code> <span className={css.typeTag}>{t('t2.varType.' + variable.type)}</span>{variable.required && <span className={css.required}> *</span>}</span>
                    {variable.type === 'enum' ? <select id={inputId} className={css.input} data-v2-input={variable.name} value={value} onChange={(event) => setVar(variable.name, event.target.value)}><option value="">{t('t2.var.emptyOption')}</option>{(variable.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}</select> : variable.type === 'boolean' ? <select id={inputId} className={css.input} data-v2-input={variable.name} value={value} onChange={(event) => setVar(variable.name, event.target.value)}><option value="">{t('t2.var.emptyOption')}</option><option value="true">{t('t2.var.true')}</option><option value="false">{t('t2.var.false')}</option></select> : <input id={inputId} className={css.input} data-v2-input={variable.name} inputMode={variable.type === 'number' || variable.type === 'integer' ? 'decimal' : undefined} value={value} onChange={(event) => setVar(variable.name, event.target.value)} />}
                    {variable.description !== undefined && <small className={css.hint}>{variable.description}</small>}
                  </label>
                )
              })}
            </div>
            <div className={css.inlineActions}><button type="button" className={css.primaryButton} disabled={previewBusy} aria-busy={previewBusy || undefined} data-v2-preview onClick={() => void runPreview()}>{previewBusy ? t('t2.previewing') : t('t2.preview')}</button></div>
            {previewError !== undefined && <p className={css.errorBox} role="alert" data-v2-preview-error>{t('error')}: {previewError}</p>}
            {preview !== undefined && preview.key !== currentKey && <p className={css.warningBox} role="status" data-v2-stale>{t('t2.previewStale')}</p>}
          </section>
          {preview !== undefined && fresh && (
            <section className={css.card} aria-labelledby={uid + '-rendered'} data-v2-preview-result data-ready={preview.value.ready}>
              <div className={css.cardHead}><h4 id={uid + '-rendered'} className={css.sectionTitle}>{t('t2.rendered')}</h4><span className={css.pill} data-tone={preview.value.ready ? 'success' : 'warn'} data-v2-ready>{preview.value.ready ? t('yes') : t('no')}</span></div>
              <p className={css.hint}>{t(preview.value.ready ? 't2.previewReady' : 't2.previewBlocked')}</p>
              {preview.value.unresolved.length > 0 && <p className={css.warningBox} data-v2-unresolved>{t('t2.unresolved', { names: preview.value.unresolved.join(', ') })}</p>}
              {preview.value.issues.length > 0 && <div className={css.warningBox} role="alert" data-v2-issues><strong>{t('t2.issues')}</strong><ul>{preview.value.issues.map((issue, index) => <li key={index}>{issue.variable !== undefined ? issue.variable + ': ' : ''}{issue.message ?? issue.code}</li>)}</ul></div>}
              {preview.value.variables.some((variable) => variable.error !== undefined) && <ul className={css.errorList}>{preview.value.variables.filter((variable) => variable.error !== undefined).map((variable) => <li key={variable.name}>{variable.name}: {variable.error}</li>)}</ul>}
              <p className={css.renderedGoal} data-v2-rendered-goal>{preview.value.definition.goal}</p>
              <h5 className={css.subTitle}>{t('t2.membersRendered')}</h5>
              <div className={css.tableWrap}><table className={css.table} data-v2-rendered-members><thead><tr><th>{t('t2.var.name')}</th><th>{t('t2.estimate.roles')}</th><th>{t('rep.col.model')}</th></tr></thead><tbody>{preview.value.definition.members.map((member, index) => <tr key={index}><td>{member.name}</td><td>{member.role ?? '—'}</td><td>{[member.provider, member.model].filter(Boolean).join(' / ') || '—'}</td></tr>)}</tbody></table></div>
              <h5 className={css.subTitle}>{t('t2.tasksRendered')}</h5>
              {preview.value.definition.tasks.length === 0 ? <p className={css.muted}>{t('t2.noTasks')}</p> : <div className={css.tableWrap}><table className={css.table} data-v2-rendered-tasks><thead><tr><th>{t('rep.col.id')}</th><th>{t('rep.col.subject')}</th><th>{t('rep.col.assignee')}</th><th>{t('dependencies')}</th></tr></thead><tbody>{preview.value.definition.tasks.map((task) => <tr key={task.id}><td>{task.id}</td><td>{task.subject}</td><td>{task.assignee}</td><td>{task.dependencies.length > 0 ? task.dependencies.join(', ') : t('t2.noDependencies')}</td></tr>)}</tbody></table></div>}
              <div className={css.useBar}><button type="button" className={css.primaryButton} disabled={!ready || inserting} data-v2-use aria-describedby={uid + '-use-hint'} onClick={() => void useDraft()}>{inserting ? t('t2.inserting') : t('t2.use')}</button><span id={uid + '-use-hint'} className={css.hint} data-v2-use-hint>{ready ? t('t2.useHint') : t('t2.useNeedsPreview')}</span></div>
            </section>
          )}
          {preview !== undefined && fresh && preview.value.ready && (
            <section className={css.card} aria-labelledby={uid + '-estimate'} data-v2-estimate>
              <div className={css.cardHead}><h4 id={uid + '-estimate'} className={css.sectionTitle}>{t('t2.estimate')}</h4><span className={css.pill} data-tone="info">{t('t2.estimate.advisory')}</span></div>
              {estimateBusy && <p className={css.hint} role="status" data-v2-estimate-loading>{t('loading')}</p>}
              {estimateError !== undefined && <p className={css.warningBox} role="alert" data-v2-estimate-error>{estimateError}</p>}
              {estimateFresh && estimateView !== undefined && (
                <div data-v2-estimate-data>
                  <div className={css.metrics}>
                    <div className={css.metric}><span>{t('t2.estimate.agents')}</span><strong data-v2-est-agent>{formatNumber(estimateView.agents.count, locale)}</strong></div>
                    <div className={css.metric}><span>{t('t2.estimate.tasks')}</span><strong data-v2-est-tasks>{estimateView.tasks.exact ? t('t2.estimate.tasksKnown', { count: formatNumber(estimateView.tasks.count, locale) }) : t('t2.estimate.tasksUnknown')}</strong></div>
                    <div className={css.metric}><span>{t('t2.estimate.time')}</span><strong data-v2-est-time>{timeRange !== '' ? timeRange : t('t2.estimate.timeUnknown')}</strong></div>
                    <div className={css.metric}><span>{t('t2.estimate.cost')}</span><strong data-v2-est-cost>{costValueText(cost?.lowUsd, locale)}{cost?.highUsd !== null && cost?.highUsd !== undefined && cost.highUsd !== cost.lowUsd ? ' – ' + formatUsd(cost.highUsd, locale) : ''}</strong><small>{t(cost?.complete ? 't2.estimate.costComplete' : 't2.estimate.costIncomplete')}</small></div>
                  </div>
                  <p className={css.hint} data-v2-est-basis>{t('t2.estimate.basis', { basis: typeof basis === 'string' ? basis : text(basis) })}</p>
                  {cost !== undefined && cost.unpricedModels.length > 0 && <p className={css.warningBox} data-v2-unpriced>{t('t2.estimate.unpriced', { models: cost.unpricedModels.join(', ') })}</p>}
                  {assumptions !== undefined && <p className={css.hint} data-v2-assumptions>{t('t2.estimate.assumptions', { input: formatNumber(Number(assumptions['inputTokensPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['inputTokensPerTaskHigh']), locale), output: formatNumber(Number(assumptions['outputTokensPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['outputTokensPerTaskHigh']), locale), minutes: formatNumber(Number(assumptions['minutesPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['minutesPerTaskHigh']), locale) })}</p>}
                  {estimateView.waves.length > 0 && <><h5 className={css.subTitle}>{t('t2.estimate.waves')}</h5><ol className={css.waves} data-v2-waves>{estimateView.waves.map((wave) => <li key={wave.index}>{t('t2.estimate.wave', { index: wave.index + 1, tasks: wave.taskIds.length, agents: wave.assignees.join(', '), time: wave.highMinutes > 0 ? formatMinutesRange(wave.lowMinutes, wave.highMinutes, locale) : t('t2.waveTimeUnknown') })}</li>)}</ol></>}
                  {modelRows.length > 0 && <><h5 className={css.subTitle}>{t('t2.estimate.byModel')}</h5><div className={css.tableWrap}><table className={css.table} data-v2-model-costs><thead><tr><th>{t('rep.col.model')}</th><th>{t('t2.estimate.tasks')}</th><th>{t('t2.estimate.cost')}</th></tr></thead><tbody>{modelRows.map((row, index) => <tr key={index}><td>{row.model ?? '—'}{row.provider ? <small> · {row.provider}</small> : null}</td><td>{formatNumber(row.tasks, locale)}</td><td>{row.priced ? costValueText(row.lowUsd, locale) + (row.highUsd !== null && row.highUsd !== row.lowUsd ? ' – ' + formatUsd(row.highUsd, locale) : '') : t('t2.estimate.noPricing')}</td></tr>)}</tbody></table></div></>}
                  {estimateView.cost.note !== undefined && <p className={css.hint}>{estimateView.cost.note}</p>}
                </div>
              )}
            </section>
          )}
          <section className={css.card} aria-labelledby={uid + '-revisions'}>
            <div className={css.cardHead}><h4 id={uid + '-revisions'} className={css.sectionTitle}>{t('t2.revisions')}</h4><span className={css.countPill}>{revisions.length}</span></div>
            {revState === 'loading' && <p className={css.hint} role="status" data-v2-revisions-loading>{t('t2.revisions.loading')}</p>}
            {revState === 'error' && <p className={css.errorBox} role="alert">{t('t2.revisions.error')}</p>}
            {revState === 'ready' && revisions.length === 0 && <p className={css.muted}>{t('t2.revisions.empty')}</p>}
            {revState === 'ready' && revisions.length > 0 && (
              <>
                <ol className={css.revList}>{[...revisions].reverse().map((revision) => (
                  <li key={revision.version} className={css.revItem} data-v2-revision={revision.version}>
                    <div className={css.revHead}><span className={css.versionPill}>{t('t2.version', { version: revision.version })}</span>{revision.version === selected.version && <span className={css.pill} data-tone="success">{t('t2.rev.current')}</span>}<span className={css.revAction}>{revisionActionText(revision.action)}</span>{revision.createdAt !== undefined && <time className={css.hint} dateTime={revision.createdAt}>{formatDateTime(Date.parse(revision.createdAt), locale)}</time>}</div>
                    <div className={css.revMeta}><span className={css.mono} title={revision.digest}>{shortDigest(revision.digest)}</span>{revision.rollbackOf !== undefined && <span>{t('t2.rev.rollback')} v{revision.rollbackOf}</span>}{revision.note !== undefined && <span>{revision.note}</span>}</div>
                    <div className={css.inlineActions}>
                      {!selected.builtin && !selected.readOnly && revision.version !== selected.version && (rollbackVersion === revision.version ? <span className={css.confirmInline}><span>{t('t2.rev.rollbackConfirm', { version: revision.version })}</span><button type="button" className={css.dangerButton} disabled={revBusy !== undefined} data-v2-rollback-confirm onClick={() => void rollback(revision.version)}>{revBusy === 'rollback' ? t('t2.rev.rollingBack') : t('t2.rev.rollback')}</button><button type="button" className={css.secondaryButton} disabled={revBusy !== undefined} onClick={() => setRollbackVersion(undefined)}>{t('cancel')}</button></span> : <button type="button" className={css.secondaryButton} disabled={revBusy !== undefined} data-v2-rollback={revision.version} onClick={() => { setRollbackVersion(revision.version); setCloneVersion(undefined) }}>{t('t2.rev.rollback')}</button>)}
                      {cloneVersion === revision.version ? <span className={css.confirmInline}><label className={css.field}><span>{t('t2.rev.cloneName')}</span><input className={css.input} data-v2-clone-name value={cloneName} maxLength={160} onChange={(event) => setCloneName(event.target.value)} /></label><button type="button" className={css.primaryButton} disabled={revBusy !== undefined} data-v2-clone-confirm onClick={() => void cloneRevision(revision.version)}>{revBusy === 'clone' ? t('t2.rev.cloning') : t('t2.rev.clone')}</button><button type="button" className={css.secondaryButton} disabled={revBusy !== undefined} onClick={() => setCloneVersion(undefined)}>{t('cancel')}</button></span> : <button type="button" className={css.secondaryButton} disabled={revBusy !== undefined} data-v2-clone={revision.version} onClick={() => { setCloneName(selected.name + ' v' + String(revision.version) + ' (copy)'); setCloneVersion(revision.version); setRollbackVersion(undefined) }}>{t('t2.rev.clone')}</button>}
                    </div>
                  </li>
                ))}</ol>
                {revisions.length > 1 && (
                  <div className={css.diffBar}>
                    <label className={css.field}><span>{t('t2.rev.compareFrom')}</span><select className={css.input} data-v2-diff-from value={revFrom} onChange={(event) => { setRevFrom(Number(event.target.value)); setDiff(undefined) }}>{revisions.map((revision) => <option key={revision.version} value={revision.version}>v{revision.version}</option>)}</select></label>
                    <label className={css.field}><span>{t('t2.rev.compareTo')}</span><select className={css.input} data-v2-diff-to value={revTo} onChange={(event) => { setRevTo(Number(event.target.value)); setDiff(undefined) }}>{revisions.map((revision) => <option key={revision.version} value={revision.version}>v{revision.version}</option>)}</select></label>
                    <button type="button" className={css.secondaryButton} disabled={diffBusy || revFrom === revTo} data-v2-diff-run onClick={() => void compare()}>{diffBusy ? t('t2.rev.comparing') : t('t2.rev.compare')}</button>
                  </div>
                )}
                {diff !== undefined && (
                  <div className={css.diffResult} data-v2-diff-result data-identical={diff.identical}>
                    {diff.identical ? <p className={css.hint}>{t('t2.rev.identical')}</p> : <><p className={css.hint}>{t('t2.rev.changes', { count: diff.summary.total, added: diff.summary.added, removed: diff.summary.removed, changed: diff.summary.changed })}</p><ul className={css.diffList}>{diff.changes.map((change, index) => <li key={index} data-diff-kind={change.kind}><span className={css.pill} data-tone={change.kind === 'added' ? 'success' : change.kind === 'removed' ? 'danger' : 'warn'}>{t('t2.rev.' + change.kind)}</span> <code className={css.diffPath}>{change.path}</code><div className={css.diffValues}><pre>{diffValue(change.before, t)}</pre><span aria-hidden="true">→</span><pre>{diffValue(change.after, t)}</pre></div></li>)}</ul></>}
                  </div>
                )}
                {(selected.builtin || selected.readOnly) && <p className={css.hint} data-v2-readonly-note>{t('t2.rev.readOnlyNote')}</p>}
              </>
            )}
          </section>
          <section className={css.card} aria-labelledby={uid + '-transfer'}>
            <h4 id={uid + '-transfer'} className={css.sectionTitle}>{t('t2.transfer')}</h4>
            <div className={css.transferGrid}>
              <div className={css.transferCol}>
                <h5 className={css.subTitle}>{t('t2.transfer.exportTitle')}</h5><p className={css.hint}>{t('t2.transfer.exportHint')}</p>
                <button type="button" className={css.secondaryButton} disabled={exporting} data-v2-export onClick={() => void exportPackage()}>{exporting ? t('t2.transfer.exporting') : t('t2.transfer.export')}</button>
              </div>
              <div className={css.transferCol}>
                <h5 className={css.subTitle}>{t('t2.transfer.importTitle')}</h5><p className={css.hint}>{t('t2.transfer.importHint')}</p>
                <label className={css.field} htmlFor={uid + '-import'}><span className={css.srOnly}>{t('t2.transfer.importTitle')}</span><textarea id={uid + '-import'} className={css.textarea + ' ' + css.monoArea} rows={5} data-v2-import-text placeholder={t('t2.transfer.importPlaceholder')} value={importText} spellCheck={false} onChange={(event) => { setImportText(event.target.value); setOverwritePrompt(false) }} /></label>
                <div className={css.inlineActions}><input ref={fileRef} className={css.srOnly} type="file" accept="application/json,.json" tabIndex={-1} aria-hidden="true" data-v2-import-file onChange={(event) => { void readImportFile(event) }} /><button type="button" className={css.secondaryButton} disabled={importing} onClick={() => fileRef.current?.click()}>{t('t2.transfer.chooseFile')}</button><label className={css.field}><span>{t('t2.transfer.collision')}</span><select className={css.input} data-v2-collision value={collision} onChange={(event) => { setCollision(event.target.value as TemplateCollisionMode); setOverwritePrompt(false) }}>{COLLISIONS.map((mode) => <option key={mode} value={mode}>{t('t2.transfer.collision.' + mode)}</option>)}</select></label><button type="button" className={overwritePrompt ? css.dangerButton : css.primaryButton} disabled={importing || importText.trim() === ''} data-v2-import-run onClick={() => void runImport()}>{importing ? t('t2.transfer.importing') : overwritePrompt ? t('t2.transfer.confirmOverwrite') : t('t2.transfer.import')}</button></div>
                {overwritePrompt && <p className={css.warningBox} role="alert" data-v2-overwrite-warning>{t('t2.transfer.overwriteWarn')}</p>}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  )
})

function estimateValue(value: TemplateEstimateV2 | undefined, key: string): unknown {
  if (value === undefined) return ''
  return (value as unknown as Record<string, unknown>)[key]
}
TemplateStudio.displayName = 'TemplateStudio'
