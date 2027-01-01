/** Shared team workspace: searchable notes/decisions with edits, and verified artifacts with safe previews/downloads. */
import { useEffect, useId, useRef, useState } from 'react'
import css from './V05Surfaces.module.css'
import {
  fetchSharedArtifact, fetchSharedArtifactDownload, fetchSharedArtifacts, fetchSharedWorkspace, runSharedAction,
  type SharedArtifactKind, type SharedArtifactListResult, type SharedArtifactPreview, type SharedArtifactView, type SharedDecisionStatus,
  type SharedItemType, type SharedWorkspaceItem, type SharedWorkspaceResult,
} from './v05-api.ts'
import { artifactKindText, downloadBlobFile, formatBytes, formatDateTime, rec, sharedStatusText, v05ErrorText } from './v05-model.ts'
import { v05Translator } from './v05-locales.ts'

export interface SharedWorkspacePanelProps {
  readonly workspaceSessionId: string
  readonly teamId: string
  readonly lifecycleState: string
  readonly locale: string
  readonly handoffCounts?: { readonly notes: number; readonly decisions: number; readonly artifacts: number }
  readonly onOpenTask?: (taskId: string) => void
  readonly onOpenMemberName?: (name: string) => void
}
interface EditorState {
  readonly kind: SharedItemType
  readonly mode: 'add' | 'edit'
  readonly id?: string
  readonly revision?: number
  readonly title: string
  readonly body: string
  readonly tags: string
  readonly taskId: string
  readonly status: SharedDecisionStatus
  readonly author: string
}
interface FieldErrors { title?: string; body?: string; tags?: string }
const TAG = /^[\p{L}\p{N}._:-]+$/u
function abortError(error: unknown): boolean { return (error as { name?: string } | null)?.name === 'AbortError' }

export function SharedWorkspacePanel(props: SharedWorkspacePanelProps) {
  const { workspaceSessionId, teamId, lifecycleState, locale, handoffCounts, onOpenTask, onOpenMemberName } = props
  const tr = v05Translator(locale)
  const baseId = useId()
  const [mode, setMode] = useState<'notes' | 'artifacts'>('notes')
  const [nonce, setNonce] = useState(0)
  // Notes & decisions filters
  const [queryText, setQueryText] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | SharedItemType>('all')
  const [statusFilter, setStatusFilter] = useState<'' | SharedDecisionStatus>('')
  const [applied, setApplied] = useState<{ readonly q: string; readonly type: 'all' | SharedItemType; readonly status: '' | SharedDecisionStatus }>({ q: '', type: 'all', status: '' })
  const [ws, setWs] = useState<SharedWorkspaceResult | undefined>(undefined)
  const [wsLoading, setWsLoading] = useState(true)
  const [wsError, setWsError] = useState<string | undefined>(undefined)
  // Artifacts filters
  const [artQueryText, setArtQueryText] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | SharedArtifactKind>('all')
  const [appliedArt, setAppliedArt] = useState<{ readonly q: string; readonly kind: 'all' | SharedArtifactKind }>({ q: '', kind: 'all' })
  const [art, setArt] = useState<SharedArtifactListResult | undefined>(undefined)
  const [artLoading, setArtLoading] = useState(false)
  const [artError, setArtError] = useState<string | undefined>(undefined)
  const [preview, setPreview] = useState<{ readonly id: string; readonly status: 'loading' | 'ready' | 'error'; readonly view?: SharedArtifactView; readonly message?: string } | undefined>(undefined)
  const [downloading, setDownloading] = useState<string | undefined>(undefined)
  const [artNotice, setArtNotice] = useState<{ readonly tone: 'info' | 'error'; readonly text: string } | undefined>(undefined)
  const previewSeq = useRef(0)
  // Remember the control that opened the editor so keyboard users return to it after save or cancel.
  const editorReturnFocus = useRef<HTMLElement | null>(null)
  const restoreEditorFocus = useRef(false)
  // Editor & feedback
  const [editor, setEditor] = useState<EditorState | undefined>(undefined)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [editorError, setEditorError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [counts, setCounts] = useState({ notes: handoffCounts?.notes ?? 0, decisions: handoffCounts?.decisions ?? 0, artifacts: handoffCounts?.artifacts ?? 0, loaded: handoffCounts !== undefined })

  // Reset all team-bound state when switching teams.
  useEffect(() => {
    setMode('notes'); setEditor(undefined); setFieldErrors({}); setEditorError(undefined); setNotice(undefined); setArtNotice(undefined); setPreview(undefined)
    setQueryText(''); setTypeFilter('all'); setStatusFilter(''); setApplied({ q: '', type: 'all', status: '' })
    setArtQueryText(''); setKindFilter('all'); setAppliedArt({ q: '', kind: 'all' }); setWs(undefined); setArt(undefined)
    setCounts({ notes: handoffCounts?.notes ?? 0, decisions: handoffCounts?.decisions ?? 0, artifacts: handoffCounts?.artifacts ?? 0, loaded: handoffCounts !== undefined })
  }, [workspaceSessionId, teamId])

  useEffect(() => {
    if (editor !== undefined || !restoreEditorFocus.current) return
    restoreEditorFocus.current = false
    const target = editorReturnFocus.current
    editorReturnFocus.current = null
    if (target !== null && target.isConnected) target.focus()
  }, [editor])

  useEffect(() => {
    const controller = new AbortController()
    setWsLoading(true); setWsError(undefined)
    const query: Parameters<typeof fetchSharedWorkspace>[2] = { q: applied.q === '' ? undefined : applied.q, type: applied.type, status: applied.type === 'note' ? undefined : applied.status === '' ? undefined : applied.status, limit: 100, signal: controller.signal }
    fetchSharedWorkspace(workspaceSessionId, teamId, query).then(result => {
      if (controller.signal.aborted) return
      setWs(result); setWsLoading(false); setCounts(previous => ({ ...previous, notes: result.counts.notes, decisions: result.counts.decisions, loaded: true }))
    }).catch((error: unknown) => { if (controller.signal.aborted || abortError(error)) return; setWsError(v05ErrorText(error, locale)); setWsLoading(false) })
    return () => controller.abort()
  }, [workspaceSessionId, teamId, applied, nonce, locale])

  useEffect(() => {
    if (mode !== 'artifacts') return
    const controller = new AbortController()
    setArtLoading(true); setArtError(undefined)
    fetchSharedArtifacts(workspaceSessionId, teamId, { q: appliedArt.q === '' ? undefined : appliedArt.q, kind: appliedArt.kind === 'all' ? undefined : appliedArt.kind, limit: 100, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setArt(result); setArtLoading(false); setCounts(previous => ({ ...previous, artifacts: result.total, loaded: true }))
    }).catch((error: unknown) => { if (controller.signal.aborted || abortError(error)) return; setArtError(v05ErrorText(error, locale)); setArtLoading(false) })
    return () => controller.abort()
  }, [workspaceSessionId, teamId, mode, appliedArt, nonce, locale])

  const readOnly = ws?.readOnly ?? lifecycleState !== 'live'
  const outcome = notice ?? undefined

  function openAdd(kind: SharedItemType, trigger?: HTMLElement): void {
    if (readOnly) return
    editorReturnFocus.current = trigger ?? null
    setNotice(undefined); setEditorError(undefined); setFieldErrors({})
    setEditor({ kind, mode: 'add', title: '', body: '', tags: '', taskId: '', status: 'proposed', author: '' })
  }
  function openEdit(item: SharedWorkspaceItem, trigger?: HTMLElement): void {
    if (readOnly) return
    editorReturnFocus.current = trigger ?? null
    setNotice(undefined); setEditorError(undefined); setFieldErrors({})
    setEditor({ kind: item.type, mode: 'edit', id: item.id, revision: item.revision, title: item.title, body: item.body, tags: (item.tags ?? []).join(', '), taskId: item.taskId ?? '', status: item.status ?? 'proposed', author: '' })
  }
  async function saveEditor(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (editor === undefined || saving) return
    const errors: FieldErrors = {}
    const title = editor.title.trim()
    if (title === '' || /[\r\n]/.test(title)) errors.title = tr('ws.validation.title')
    if (editor.body.trim() === '') errors.body = tr('ws.validation.body')
    let tags: string[] = []
    if (editor.kind === 'note') {
      const parts = editor.tags.split(',').map(part => part.trim()).filter(part => part !== '')
      tags = Array.from(new Set(parts))
      if (tags.length > 16 || tags.some(tag => tag.length > 40 || !TAG.test(tag))) errors.tags = tr('ws.validation.tags')
      if (editor.body.length > 16000) errors.body = tr('ws.validation.tooLong')
    } else if (editor.body.length > 8000) errors.body = tr('ws.validation.tooLong')
    if (title.length > 200) errors.title = tr('ws.validation.tooLong')
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return
    setSaving(true); setEditorError(undefined); setNotice(undefined)
    try {
      const taskId = editor.taskId.trim()
      const author = editor.author.trim()
      let message: string
      if (editor.kind === 'note' && editor.mode === 'add') {
        await runSharedAction(workspaceSessionId, teamId, 'note_add', { title, body: editor.body, tags, ...(author === '' ? {} : { author }), ...(taskId === '' ? {} : { taskId }) })
        message = tr('ws.savedNote')
      } else if (editor.kind === 'note') {
        await runSharedAction(workspaceSessionId, teamId, 'note_edit', { noteId: editor.id, expectedRevision: editor.revision, title, body: editor.body, tags, ...(author === '' ? {} : { author }), taskId: taskId === '' ? null : taskId })
        message = tr('ws.savedNote')
      } else if (editor.mode === 'add') {
        await runSharedAction(workspaceSessionId, teamId, 'decision_add', { title, body: editor.body, status: editor.status, ...(author === '' ? {} : { author }), ...(taskId === '' ? {} : { taskId }) })
        message = tr('ws.savedDecision')
      } else {
        await runSharedAction(workspaceSessionId, teamId, 'decision_edit', { decisionId: editor.id, expectedRevision: editor.revision, title, body: editor.body, status: editor.status, ...(author === '' ? {} : { author }), taskId: taskId === '' ? null : taskId })
        message = tr('ws.savedDecision')
      }
      restoreEditorFocus.current = true
      setEditor(undefined); setNotice(message); setNonce(value => value + 1)
    } catch (error: unknown) { setEditorError(v05ErrorText(error, locale)) } finally { setSaving(false) }
  }

  async function openPreview(itemId: string): Promise<void> {
    if (preview?.id === itemId && preview.status !== 'error') { setPreview(undefined); return }
    const seq = previewSeq.current + 1; previewSeq.current = seq
    setArtNotice(undefined); setPreview({ id: itemId, status: 'loading' })
    try {
      const view = await fetchSharedArtifact(workspaceSessionId, teamId, itemId)
      if (previewSeq.current === seq) setPreview({ id: itemId, status: 'ready', view })
    } catch (error: unknown) { if (previewSeq.current === seq) setPreview({ id: itemId, status: 'error', message: v05ErrorText(error, locale) }) }
  }
  async function downloadArtifact(itemId: string, hasBlob: boolean): Promise<void> {
    if (!hasBlob) { setArtNotice({ tone: 'info', text: tr('art.noBlob') }); return }
    setDownloading(itemId); setArtNotice(undefined)
    try {
      const file = await fetchSharedArtifactDownload(workspaceSessionId, teamId, itemId)
      downloadBlobFile(file.blob, file.fileName)
      setArtNotice({ tone: 'info', text: tr('art.downloaded', { name: file.fileName }) })
    } catch (error: unknown) { setArtNotice({ tone: 'error', text: v05ErrorText(error, locale) }) } finally { setDownloading(undefined) }
  }
  function previewBody(view: SharedArtifactView): React.ReactNode {
    const p: SharedArtifactPreview = view.preview
    if (p.type === 'text') return <><pre className={css.previewText} data-preview-type="text">{p.text}</pre>{p.truncated && <p className={css.hint}>{tr('art.previewTruncated', { shown: p.text.length, total: p.totalChars })}</p>}</>
    if (p.type === 'image') {
      if ('omitted' in p && p.omitted) return <p className={css.hint} data-preview-type="image-omitted">{tr('art.previewOmitted', { reason: p.reason })}</p>
      const dataUrl = 'dataUrl' in p && typeof p.dataUrl === 'string' ? p.dataUrl : ''
      if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(dataUrl)) return <p className={css.errorText} role="alert">{tr('art.previewInvalid')}</p>
      return <img className={css.previewImage} data-preview-type="image" src={dataUrl} alt={tr('art.imageAlt', { title: view.title })} />
    }
    if (p.type === 'none') return <p className={css.hint} data-preview-type="none">{tr('art.previewNone', { reason: p.reason })}</p>
    return <p className={css.errorText} role="alert">{tr('art.previewInvalid')}</p>
  }

  const tagLinks = (item: SharedWorkspaceItem): React.ReactNode => (item.tags ?? []).length === 0 ? null : <div className={css.tags} aria-label={tr('ws.field.tags')}>{item.tags!.map(tag => <span key={tag} className={css.tag}>#{tag}</span>)}</div>
  return <section className={css.surface} data-panel="workspace" aria-label={tr('ws.title')}>
    <header className={css.surfaceHead}>
      <div><h3 className={css.surfaceTitle}>{tr('ws.title')}</h3><p className={css.subtitle}>{tr('ws.subtitle')}</p></div>
      <div className={css.headActions}><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)} disabled={wsLoading || artLoading} aria-busy={wsLoading || artLoading}>{tr('refresh')}</button></div>
    </header>
    {counts.loaded && <p className={css.countLine} data-workspace-counts>{tr('ws.workspaceCounts', { notes: counts.notes, decisions: counts.decisions, artifacts: counts.artifacts })}</p>}
    <div className={css.segmented} role="tablist" aria-label={tr('ws.title')}>
      <button type="button" role="tab" id={baseId + '-notes'} aria-selected={mode === 'notes'} aria-controls={baseId + '-notes-panel'} className={css.segment} data-active={mode === 'notes'} onClick={() => setMode('notes')}>{tr('ws.tab.notes')}</button>
      <button type="button" role="tab" id={baseId + '-artifacts'} aria-selected={mode === 'artifacts'} aria-controls={baseId + '-artifacts-panel'} className={css.segment} data-active={mode === 'artifacts'} onClick={() => setMode('artifacts')}>{tr('ws.tab.artifacts')}</button>
    </div>
    {readOnly && <div className={css.readOnly} data-workspace-readonly><span>{tr('ws.readOnly')}</span><span className={css.pill}>{tr('readOnly')}</span></div>}
    {mode === 'notes' && <div id={baseId + '-notes-panel'} role="tabpanel" aria-labelledby={baseId + '-notes'} className={css.panelBody}>
      <form className={css.toolbar} onSubmit={event => { event.preventDefault(); setApplied({ q: queryText.trim(), type: typeFilter, status: typeFilter === 'note' ? '' : statusFilter }) }} role="search">
        <label className={css.field + ' ' + css.grow}><span className={css.label}>{tr('ws.searchLabel')}</span><input className={css.input} type="search" value={queryText} maxLength={200} placeholder={tr('ws.searchPlaceholder')} onChange={event => setQueryText(event.target.value)} data-ws-query /></label>
        <label className={css.field}><span className={css.label}>{tr('ws.typeLabel')}</span><select className={css.input} value={typeFilter} onChange={event => { const next = event.target.value as 'all' | SharedItemType; setTypeFilter(next); if (next === 'note') setStatusFilter('') }} data-ws-type><option value="all">{tr('ws.type.all')}</option><option value="note">{tr('ws.type.note')}</option><option value="decision">{tr('ws.type.decision')}</option></select></label>
        <label className={css.field}><span className={css.label}>{tr('ws.statusLabel')}</span><select className={css.input} value={statusFilter} disabled={typeFilter === 'note'} onChange={event => setStatusFilter(event.target.value as '' | SharedDecisionStatus)} data-ws-status><option value="">{tr('ws.status.all')}</option><option value="proposed">{tr('ws.status.proposed')}</option><option value="accepted">{tr('ws.status.accepted')}</option><option value="rejected">{tr('ws.status.rejected')}</option><option value="superseded">{tr('ws.status.superseded')}</option></select></label>
        <div className={css.formActions}><button type="submit" className={css.buttonPrimary} data-ws-search>{tr('ws.applyFilters')}</button><button type="button" className={css.button} onClick={() => { setQueryText(''); setTypeFilter('all'); setStatusFilter(''); setApplied({ q: '', type: 'all', status: '' }) }}>{tr('ws.resetFilters')}</button></div>
      </form>
      {!readOnly && <div className={css.inlineActions}><button type="button" className={css.button} onClick={event => openAdd('note', event.currentTarget)} data-ws-add-note>{tr('ws.addNote')}</button><button type="button" className={css.button} onClick={event => openAdd('decision', event.currentTarget)} data-ws-add-decision>{tr('ws.addDecision')}</button></div>}
      {notice !== undefined && <p className={css.success} role="status" data-workspace-notice>{outcome}</p>}
      {editor !== undefined && <form className={css.editor} onSubmit={saveEditor} noValidate aria-label={editor.mode === 'add' ? tr(editor.kind === 'note' ? 'ws.newNote' : 'ws.newDecision') : tr(editor.kind === 'note' ? 'ws.editNote' : 'ws.editDecision')} data-workspace-editor={editor.kind + '-' + editor.mode}>
        <div className={css.editorHead}><h4>{tr(editor.mode === 'add' ? (editor.kind === 'note' ? 'ws.newNote' : 'ws.newDecision') : (editor.kind === 'note' ? 'ws.editNote' : 'ws.editDecision'))}</h4><span className={css.pill}>{tr('ws.revision', { revision: editor.revision ?? '—' })}</span></div>
        {editorError !== undefined && <p className={css.errorAlert} role="alert" data-workspace-error>{editorError}</p>}
        <div className={css.formGrid}>
          <label className={css.field + ' ' + css.spanFull}><span className={css.label}>{tr('ws.field.title')}</span><input className={css.input} value={editor.title} maxLength={220} aria-invalid={fieldErrors.title !== undefined} aria-describedby={fieldErrors.title === undefined ? undefined : baseId + '-title-error'} onChange={event => setEditor({ ...editor, title: event.target.value })} data-ws-input="title" autoFocus />{fieldErrors.title !== undefined && <span id={baseId + '-title-error'} className={css.fieldError} role="alert">{fieldErrors.title}</span>}</label>
          <label className={css.field + ' ' + css.spanFull}><span className={css.label}>{tr('ws.field.body')}</span><textarea className={css.textarea} rows={5} value={editor.body} maxLength={editor.kind === 'note' ? 16000 : 8000} aria-invalid={fieldErrors.body !== undefined} aria-describedby={fieldErrors.body === undefined ? undefined : baseId + '-body-error'} onChange={event => setEditor({ ...editor, body: event.target.value })} data-ws-input="body" />{fieldErrors.body !== undefined && <span id={baseId + '-body-error'} className={css.fieldError} role="alert">{fieldErrors.body}</span>}</label>
          {editor.kind === 'note' && <label className={css.field + ' ' + css.spanFull}><span className={css.label}>{tr('ws.field.tags')} <span className={css.optional}>({tr('optional')})</span></span><input className={css.input} value={editor.tags} placeholder={tr('ws.field.tagsHint')} aria-invalid={fieldErrors.tags !== undefined} aria-describedby={baseId + '-tags-hint'} onChange={event => setEditor({ ...editor, tags: event.target.value })} data-ws-input="tags" /><span id={baseId + '-tags-hint'} className={css.hint}>{tr('ws.field.tagsHint')}</span>{fieldErrors.tags !== undefined && <span className={css.fieldError} role="alert">{fieldErrors.tags}</span>}</label>}
          {editor.kind === 'decision' && <label className={css.field}><span className={css.label}>{tr('ws.field.status')}</span><select className={css.input} value={editor.status} onChange={event => setEditor({ ...editor, status: event.target.value as SharedDecisionStatus })} data-ws-input="status"><option value="proposed">{tr('ws.status.proposed')}</option><option value="accepted">{tr('ws.status.accepted')}</option><option value="rejected">{tr('ws.status.rejected')}</option></select></label>}
          <label className={css.field}><span className={css.label}>{tr('ws.field.taskId')} <span className={css.optional}>({tr('optional')})</span></span><input className={css.input} value={editor.taskId} placeholder="t3" aria-describedby={baseId + '-task-hint'} onChange={event => setEditor({ ...editor, taskId: event.target.value })} data-ws-input="taskId" /><span id={baseId + '-task-hint'} className={css.hint}>{tr('ws.field.taskHint')}</span></label>
          <label className={css.field + ' ' + css.spanFull}><span className={css.label}>{tr('ws.field.author')} <span className={css.optional}>({tr('optional')})</span></span><input className={css.input} value={editor.author} maxLength={64} placeholder={tr('ws.field.authorHint')} onChange={event => setEditor({ ...editor, author: event.target.value })} data-ws-input="author" /><span className={css.hint}>{tr('ws.field.authorHint')}</span></label>
        </div>
        <div className={css.formActions}><button type="submit" className={css.buttonPrimary} disabled={saving} aria-busy={saving} data-ws-save>{saving ? tr('saving') : tr('save')}</button><button type="button" className={css.button} disabled={saving} onClick={() => { restoreEditorFocus.current = true; setEditor(undefined); setFieldErrors({}); setEditorError(undefined) }}>{tr('cancel')}</button></div>
      </form>}
      {wsError !== undefined && <div className={css.errorAlert} role="alert"><span>{wsError}</span><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)}>{tr('retry')}</button></div>}
      {wsLoading && ws === undefined ? <p className={css.loading} role="status">{tr('loading')}</p> : ws !== undefined && <>
        <p className={css.countLine} data-ws-results>{tr('ws.results', { count: ws.total, notes: ws.counts.notes, decisions: ws.counts.decisions })}</p>
        {ws.items.length === 0 ? <div className={css.empty} data-ws-empty><strong>{applied.q !== '' || applied.type !== 'all' || applied.status !== '' ? tr('ws.noResults') : tr('ws.empty.title')}</strong>{applied.q === '' && applied.type === 'all' && applied.status === '' && <p>{tr('ws.empty.body')}</p>}</div> : <div className={css.items}>
          {ws.items.map(item => <article key={item.type + ':' + item.id} className={css.item} data-workspace-item={item.id} data-item-type={item.type}>
            <div className={css.itemHead}><div className={css.itemTitleRow}><span className={css.pill} data-tone={item.type === 'decision' ? 'info' : 'neutral'}>{tr(item.type === 'note' ? 'ws.type.note' : 'ws.type.decision')}</span>{item.type === 'decision' && <span className={css.pill} data-tone={item.status === 'accepted' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'} data-decision-status={item.status}>{sharedStatusText(locale, item.status)}</span>}{item.redacted && <span className={css.pill} data-tone="warn">{tr('ws.redacted')}</span>}</div><h4 className={css.itemTitle}>{item.title}</h4></div>
            <p className={css.itemMeta}><span>{item.author}</span><span>{formatDateTime(item.updatedAt, locale)}</span><span>{tr('ws.revision', { revision: item.revision })}</span></p>
            <p className={css.bodyText}>{item.body}</p>
            {tagLinks(item)}
            <div className={css.itemFoot}>
              <div className={css.itemLinks}>{item.taskId !== undefined && (onOpenTask === undefined ? <span className={css.pill}>{tr('art.taskLink', { id: item.taskId })}</span> : <button type="button" className={css.inlineLink} onClick={() => onOpenTask(item.taskId!)} data-open-task={item.taskId}>{tr('art.taskLink', { id: item.taskId })}</button>)}{item.supersedes !== undefined && <span className={css.hint}>{tr('ws.supersedes', { id: item.supersedes })}</span>}{item.supersededBy !== undefined && <span className={css.hint}>{tr('ws.supersededBy', { id: item.supersededBy })}</span>}</div>
              {!readOnly && item.supersededBy === undefined && <button type="button" className={css.button} onClick={event => openEdit(item, event.currentTarget)} data-ws-edit={item.id}>{tr('save') === '' ? '' : tr(item.type === 'note' ? 'ws.editNote' : 'ws.editDecision')}</button>}
            </div>
          </article>)}
        </div>}
      </>}
    </div>}
    {mode === 'artifacts' && <div id={baseId + '-artifacts-panel'} role="tabpanel" aria-labelledby={baseId + '-artifacts'} className={css.panelBody}>
      <form className={css.toolbar} role="search" onSubmit={event => { event.preventDefault(); setAppliedArt({ q: artQueryText.trim(), kind: kindFilter }) }}>
        <label className={css.field + ' ' + css.grow}><span className={css.label}>{tr('art.searchLabel')}</span><input className={css.input} type="search" value={artQueryText} maxLength={200} placeholder={tr('art.searchPlaceholder')} onChange={event => setArtQueryText(event.target.value)} data-art-query /></label>
        <label className={css.field}><span className={css.label}>{tr('art.kindLabel')}</span><select className={css.input} value={kindFilter} onChange={event => setKindFilter(event.target.value as 'all' | SharedArtifactKind)} data-art-kind><option value="all">{tr('art.kind.all')}</option><option value="doc">{tr('art.kind.doc')}</option><option value="diff">{tr('art.kind.diff')}</option><option value="report">{tr('art.kind.report')}</option><option value="image">{tr('art.kind.image')}</option><option value="commit">{tr('art.kind.commit')}</option></select></label>
        <div className={css.formActions}><button type="submit" className={css.buttonPrimary} data-art-search>{tr('ws.applyFilters')}</button><button type="button" className={css.button} onClick={() => { setArtQueryText(''); setKindFilter('all'); setAppliedArt({ q: '', kind: 'all' }) }}>{tr('ws.resetFilters')}</button></div>
      </form>
      {artNotice !== undefined && <p className={artNotice.tone === 'error' ? css.errorAlert : css.success} role={artNotice.tone === 'error' ? 'alert' : 'status'} data-art-notice>{artNotice.text}</p>}
      {artError !== undefined && <div className={css.errorAlert} role="alert"><span>{artError}</span><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)}>{tr('retry')}</button></div>}
      {artLoading && art === undefined ? <p className={css.loading} role="status">{tr('loading')}</p> : art !== undefined && <>
        <p className={css.countLine} data-art-results>{tr('art.results', { count: art.items.length, total: art.total })}</p>
        {art.items.length === 0 ? <div className={css.empty} data-art-empty><strong>{appliedArt.q !== '' || appliedArt.kind !== 'all' ? tr('art.noResults') : tr('art.empty.title')}</strong>{appliedArt.q === '' && appliedArt.kind === 'all' && <p>{tr('art.empty.body')}</p>}</div> : <div className={css.items}>
          {art.items.map(item => <article key={item.id} className={css.item} data-artifact-item={item.id} data-artifact-kind={item.kind}>
            <div className={css.itemHead}><div className={css.itemTitleRow}><span className={css.pill} data-tone="info">{artifactKindText(locale, item.kind)}</span>{item.redacted && <span className={css.pill} data-tone="warn">{tr('art.redacted')}</span>}{!item.hasBlob && <span className={css.pill}>{tr('art.kind.commit')}</span>}</div><h4 className={css.itemTitle}>{item.title}</h4></div>
            {item.description !== undefined && item.description !== '' && <p className={css.bodyText} data-artifact-description>{item.description}</p>}
            <dl className={css.facts}><div><dt>{tr('art.size')}</dt><dd>{formatBytes(item.size, locale)}</dd></div><div><dt>{tr('art.author')}</dt><dd>{item.author}</dd></div><div><dt>{tr('art.sha')}</dt><dd><code title={item.sha256}>{item.sha256.length > 18 ? item.sha256.slice(0, 18) + '…' : item.sha256}</code></dd></div></dl>
            <div className={css.itemFoot}>
              <div className={css.itemLinks}>{item.taskId !== undefined && (onOpenTask === undefined ? <span className={css.pill}>{tr('art.taskLink', { id: item.taskId })}</span> : <button type="button" className={css.inlineLink} onClick={() => onOpenTask(item.taskId!)} data-open-task={item.taskId}>{tr('art.taskLink', { id: item.taskId })}</button>)}{item.member !== undefined && item.member !== '' && (onOpenMemberName === undefined ? <span className={css.pill}>{tr('art.memberLink', { name: item.member })}</span> : <button type="button" className={css.inlineLink} onClick={() => onOpenMemberName(item.member!)} data-open-member={item.member}>{tr('art.memberLink', { name: item.member })}</button>)}</div>
              <div className={css.inlineActions}><button type="button" className={css.button} aria-expanded={preview?.id === item.id && preview.status !== 'error'} aria-controls={baseId + '-preview-' + item.id} onClick={() => { void openPreview(item.id) }} disabled={preview?.id === item.id && preview.status === 'loading'} data-art-preview={item.id}>{preview?.id === item.id && preview.status !== 'ready' ? tr('art.previewing') : tr('art.preview')}</button>{item.hasBlob && <button type="button" className={css.button} onClick={() => { void downloadArtifact(item.id, item.hasBlob) }} disabled={downloading === item.id} aria-busy={downloading === item.id} data-art-download={item.id}>{downloading === item.id ? tr('art.downloading') : tr('art.download')}</button>}</div>
            </div>
            {preview?.id === item.id && preview.status !== 'loading' && <div id={baseId + '-preview-' + item.id} className={css.previewBox} data-artifact-preview-box={item.id}>
              <div className={css.previewHead}><strong>{tr('art.previewTitle')}</strong><span className={css.hint}>{item.mediaType}</span></div>
              {preview.status === 'error' ? <p className={css.errorAlert} role="alert">{preview.message ?? tr('error')}</p> : preview.view !== undefined && previewBody(preview.view)}
            </div>}
          </article>)}
        </div>}
      </>}
    </div>}
  </section>
}
