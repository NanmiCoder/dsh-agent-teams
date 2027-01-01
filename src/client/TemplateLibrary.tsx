import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactElement } from 'react'
import type { AgentTeamsTranslate } from './locales.ts'
import { IconShieldCheckOutline16, IconTemplatesOutline16, IconWarningOutline16 } from './icons.tsx'
import { MemberEditor, TaskEditor } from './TemplateLibraryFields.tsx'
import { TemplateStudio, type TemplateStudioHandle } from './V05TemplateStudio.tsx'
import { v05Message } from './v05-locales.ts'
import {
  MAX_STUDIO_MEMBERS, STUDIO_LIMITS, TemplateRequestError,
  addStudioMember, addStudioTask, buildLibraryComposerText, buildTemplatePayload,
  createStoredTemplate, deleteStoredTemplate, duplicateStoredTemplate, getStoredTemplate,
  listStoredTemplates, mergeStoredTemplate, moveStudioMember, moveStudioTask, newStudioDraft,
  removeStudioMember, removeStudioTask, storedTemplateMatches, studioCopyDraft, studioDraftFromView,
  studioFingerprint, templateDateLabel, templateErrorMessage, updateStudioMember,
  updateStoredTemplate, updateStudioReviewPolicy, updateStudioTask, validateStudioDraft,
} from './template-library.ts'
import type {
  StoredTemplateView, StudioDraft, StudioReviewPolicy, StudioTask, TemplateValidationIssue,
} from './template-library.ts'
import css from './TemplateLibrary.module.css'

export interface TemplateLibraryPanelProps {
  readonly t: AgentTeamsTranslate
  readonly active: boolean
  readonly onInsert: (text: string) => boolean | Promise<boolean>
  readonly onClose: () => void
  /** Active host locale for the advanced v2 studio (vi/en/zh). */
  readonly locale?: string
}

interface Notice { tone: 'success' | 'error' | 'info'; text: string }
interface DiscardPrompt { run: () => void }
interface EditorState {
  mode: 'create' | 'edit'
  baseId?: string
  baseVersion?: number
  baseSource?: StoredTemplateView['source']
  original: StudioDraft
  draft: StudioDraft
}
type ListState = 'loading' | 'ready' | 'error'
type Pending = { kind: 'saving' } | { kind: 'deleting' } | { kind: 'duplicating'; id: string }

function noticeClass(tone: Notice['tone']): string {
  if (tone === 'error') return `${css.notice} ${css.noticeError}`
  if (tone === 'success') return `${css.notice} ${css.noticeSuccess}`
  return `${css.notice} ${css.noticeInfo}`
}

function editorFromView(view: StoredTemplateView): EditorState {
  const draft = studioDraftFromView(view)
  return { mode: 'edit', baseId: view.id, baseVersion: view.version, baseSource: view.source, original: draft, draft }
}

/** Imperative hooks let the dialog route its Close button, Escape and overlay clicks through the unsaved-change guard. */
export interface TemplateLibraryHandle {
  requestClose(): void
  /** Runs `run` now when there is no unsaved draft; otherwise shows the inline discard confirmation first. */
  guardLeave(run: () => void): void
}

export const TemplateLibraryPanel = forwardRef<TemplateLibraryHandle, TemplateLibraryPanelProps>(function TemplateLibraryPanel({ t, active, onInsert, onClose, locale = 'vi' }, ref): ReactElement {
  const uid = useId()
  const tRef = useRef(t)
  tRef.current = t
  const [studioOpen, setStudioOpen] = useState(false)
  const studioRef = useRef<TemplateStudioHandle | null>(null)
  const [templates, setTemplates] = useState<StoredTemplateView[]>([])
  const [listState, setListState] = useState<ListState>('loading')
  const [listError, setListError] = useState('')
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  const [editor, setEditor] = useState<EditorState | undefined>(undefined)
  const [issues, setIssues] = useState<TemplateValidationIssue[]>([])
  const [pending, setPending] = useState<Pending | undefined>(undefined)
  const [inserting, setInserting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [discard, setDiscard] = useState<DiscardPrompt | undefined>(undefined)
  const [focusTick, setFocusTick] = useState(0)
  const listStateRef = useRef<ListState>('loading')
  listStateRef.current = listState
  const requestSeq = useRef(0)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const summaryRef = useRef<HTMLDivElement | null>(null)
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null)
  const deleteCancelRef = useRef<HTMLButtonElement | null>(null)
  const keepEditingRef = useRef<HTMLButtonElement | null>(null)
  const focusBeforeDiscardRef = useRef<HTMLElement | null>(null)
  const wasEditingRef = useRef(false)
  const lastEditingIdRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeq.current += 1
    }
  }, [])

  const refresh = useCallback(async (options?: { quiet?: boolean }): Promise<void> => {
    const seq = ++requestSeq.current
    const quiet = options?.quiet === true
    if (!quiet) { setListState('loading'); setListError('') }
    try {
      const list = await listStoredTemplates()
      if (seq !== requestSeq.current || !mountedRef.current) return
      setTemplates(list)
      setListState('ready')
      setListError('')
    } catch (error) {
      if (seq !== requestSeq.current || !mountedRef.current) return
      const message = templateErrorMessage(error, tRef.current)
      if (quiet) setNotice({ tone: 'error', text: message })
      else { setListError(message); setListState('error') }
    }
  }, [])

  useEffect(() => { if (active) void refresh() }, [active, refresh])

  // Templates can also be created by the captain's AI tools; pick those up when the window regains focus.
  useEffect(() => {
    if (!active) return
    const onFocus = (): void => {
      if (busyRef.current || listStateRef.current !== 'ready') return
      void refresh({ quiet: true })
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [active, refresh])

  useEffect(() => {
    if (focusTick === 0) return
    nameInputRef.current?.focus()
    nameInputRef.current?.select()
  }, [focusTick])

  useEffect(() => {
    if (confirmDelete) deleteCancelRef.current?.focus()
  }, [confirmDelete])

  useEffect(() => {
    if (discard !== undefined) keepEditingRef.current?.focus()
  }, [discard])

  useEffect(() => {
    if (editor !== undefined) {
      wasEditingRef.current = true
      lastEditingIdRef.current = editor.baseId
      return
    }
    if (!wasEditingRef.current) return
    wasEditingRef.current = false
    const id = lastEditingIdRef.current
    requestAnimationFrame(() => {
      const rows = panelRef.current?.querySelectorAll<HTMLElement>('[data-template-row]') ?? []
      const row = id === undefined ? undefined : Array.from(rows).find((item) => item.dataset.templateRow === id)
      const target = row?.querySelector<HTMLElement>('[data-template-edit]') ?? panelRef.current?.querySelector<HTMLElement>('[data-template-new]')
      target?.focus()
    })
  }, [editor])

  const dirty = editor !== undefined && studioFingerprint(editor.draft) !== studioFingerprint(editor.original)
  const editedTemplate = editor?.mode === 'edit' && editor.baseId !== undefined
    ? templates.find((item) => item.id === editor.baseId)
    : undefined
  let stale: 'changed' | 'missing' | undefined
  if (editor?.mode === 'edit' && editor.baseId !== undefined && listState === 'ready') {
    if (editedTemplate === undefined) stale = 'missing'
    else if (editedTemplate.version !== editor.baseVersion) stale = 'changed'
  }
  const issuePaths = useMemo(() => new Set(issues.map((issue) => issue.path)), [issues])
  const visible = useMemo(() => templates.filter((item) => storedTemplateMatches(item, query)), [templates, query])
  const builtinViews = visible.filter((item) => item.builtin)
  const customViews = visible.filter((item) => !item.builtin)
  const busy = pending !== undefined || inserting

  function applyDraft(next: StudioDraft): void {
    setEditor((prev) => (prev === undefined ? prev : { ...prev, draft: next }))
    setIssues([])
    setNotice(undefined)
    setConfirmDelete(false)
    setDiscard(undefined)
  }

  function guard(run: () => void): void {
    if (studioOpen) { studioRef.current?.guardLeave(run); return }
    if (dirty) {
      focusBeforeDiscardRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null
      setDiscard({ run })
      return
    }
    setDiscard(undefined)
    run()
  }

  function keepEditing(): void {
    setDiscard(undefined)
    const target = focusBeforeDiscardRef.current
    requestAnimationFrame(() => target?.focus())
  }

  useImperativeHandle(ref, () => ({
    requestClose: () => { if (studioOpen) { studioRef.current?.requestClose(); return } guard(onClose) },
    guardLeave: (run: () => void) => guard(run),
  }))

  function startCreate(draft: StudioDraft = newStudioDraft()): void {
    setEditor({ mode: 'create', original: draft, draft })
    setIssues([])
    setConfirmDelete(false)
    setDiscard(undefined)
    setNotice(undefined)
    setFocusTick((n) => n + 1)
  }

  function openCreate(): void { guard(() => startCreate()) }

  function openEdit(view: StoredTemplateView): void {
    if (view.readOnly || view.builtin) return
    guard(() => {
      setEditor(editorFromView(view))
      setIssues([])
      setConfirmDelete(false)
      setDiscard(undefined)
      setNotice(undefined)
      setFocusTick((n) => n + 1)
    })
  }

  async function insertView(view: StoredTemplateView): Promise<void> {
    if (inserting || pending !== undefined) return
    setNotice(undefined)
    setInserting(true)
    let filled = false
    try { filled = await onInsert(buildLibraryComposerText(view, tRef.current)) } catch { filled = false }
    if (!mountedRef.current) return
    setInserting(false)
    if (filled === true) { onClose(); return }
    setNotice({ tone: 'error', text: tRef.current('template.insertFailed') })
  }

  function goBack(): void {
    guard(() => {
      setEditor(undefined)
      setIssues([])
      setConfirmDelete(false)
      setDiscard(undefined)
      setNotice(undefined)
    })
  }

  function discardEdits(): void {
    if (editor === undefined) return
    setEditor({ ...editor, draft: editor.original })
    setIssues([])
    setConfirmDelete(false)
    setDiscard(undefined)
    setNotice(undefined)
  }

  function focusSummary(): void {
    requestAnimationFrame(() => {
      const node = summaryRef.current
      if (node === null) return
      node.focus()
      node.scrollIntoView?.({ block: 'nearest' })
    })
  }

  function loadLatest(): void {
    if (editedTemplate === undefined) return
    setEditor(editorFromView(editedTemplate))
    setIssues([])
    setConfirmDelete(false)
    setDiscard(undefined)
    setNotice({ tone: 'info', text: t('template.lib.notice.loadedLatest', { version: editedTemplate.version }) })
  }

  function saveAsCopy(): void {
    if (editor === undefined) return
    const copy = studioCopyDraft(editor.draft)
    setEditor({ mode: 'create', original: copy, draft: copy })
    setIssues([])
    setConfirmDelete(false)
    setDiscard(undefined)
    setFocusTick((n) => n + 1)
    setNotice({ tone: 'info', text: t('template.lib.notice.copySwitched') })
  }

  async function save(): Promise<void> {
    if (editor === undefined || busyRef.current) return
    const validation = validateStudioDraft(editor.draft, t)
    setIssues(validation)
    setConfirmDelete(false)
    if (validation.length > 0) {
      setNotice({ tone: 'error', text: t('template.lib.notice.fixErrors', { count: validation.length }) })
      focusSummary()
      return
    }
    busyRef.current = true
    setPending({ kind: 'saving' })
    setNotice(undefined)
    setDiscard(undefined)
    try {
      if (editor.mode === 'edit' && editor.baseId !== undefined) {
        let latest: StoredTemplateView
        try {
          // The update route has no version precondition; read first so an AI or other tab update is never silently overwritten.
          latest = await getStoredTemplate(editor.baseId)
        } catch (error) {
          if (error instanceof TemplateRequestError && error.code === 'not_found') {
            setTemplates((prev) => prev.filter((item) => item.id !== editor.baseId))
          }
          setNotice({ tone: 'error', text: templateErrorMessage(error, t) })
          return
        }
        if (!mountedRef.current) return
        if (latest.version !== editor.baseVersion) {
          setTemplates((prev) => mergeStoredTemplate(prev, latest))
          setNotice({ tone: 'error', text: t('template.lib.notice.versionConflict', { base: editor.baseVersion ?? '?', current: latest.version }) })
          return
        }
      }
      const payload = buildTemplatePayload(editor.draft, { forCreate: editor.mode === 'create' })
      const saved = editor.mode === 'create'
        ? await createStoredTemplate(payload)
        : await updateStoredTemplate(editor.baseId ?? '', payload)
      if (!mountedRef.current) return
      setTemplates((prev) => mergeStoredTemplate(prev, saved))
      const next = editorFromView(saved)
      setEditor(next)
      setIssues([])
      setConfirmDelete(false)
      setDiscard(undefined)
      setNotice({
        tone: 'success',
        text: t(editor.mode === 'create' ? 'template.lib.notice.created' : 'template.lib.notice.saved', { name: saved.name, version: saved.version }),
      })
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof TemplateRequestError) {
        const targetId = editor.baseId
        if (error.code === 'not_found' && targetId !== undefined) setTemplates((prev) => prev.filter((item) => item.id !== targetId))
        if (error.code === 'immutable' || error.code === 'not_found') void refresh({ quiet: true })
      }
      setNotice({ tone: 'error', text: templateErrorMessage(error, t) })
    } finally {
      busyRef.current = false
      if (mountedRef.current) setPending(undefined)
    }
  }

  async function confirmDeleteNow(): Promise<void> {
    if (editor === undefined || editor.mode !== 'edit' || editor.baseId === undefined || busyRef.current || stale !== undefined) return
    const targetId = editor.baseId
    const targetName = editor.draft.name.trim() || targetId
    busyRef.current = true
    setPending({ kind: 'deleting' })
    setNotice(undefined)
    try {
      await deleteStoredTemplate(targetId)
      if (!mountedRef.current) return
      setTemplates((prev) => prev.filter((item) => item.id !== targetId))
      setEditor(undefined)
      setIssues([])
      setConfirmDelete(false)
      setDiscard(undefined)
      setNotice({ tone: 'success', text: t('template.lib.notice.deleted', { name: targetName }) })
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof TemplateRequestError && error.code === 'not_found') {
        setTemplates((prev) => prev.filter((item) => item.id !== targetId))
        setEditor(undefined)
        setIssues([])
        setConfirmDelete(false)
        setDiscard(undefined)
        setNotice({ tone: 'info', text: t('template.lib.notice.alreadyDeleted', { name: targetName }) })
      } else {
        setNotice({ tone: 'error', text: templateErrorMessage(error, t) })
      }
    } finally {
      busyRef.current = false
      if (mountedRef.current) setPending(undefined)
    }
  }

  async function duplicateView(view: StoredTemplateView): Promise<void> {
    if (busyRef.current) return
    busyRef.current = true
    setPending({ kind: 'duplicating', id: view.id })
    setDiscard(undefined)
    setNotice(undefined)
    try {
      const saved = await duplicateStoredTemplate(view.id)
      if (!mountedRef.current) return
      setTemplates((prev) => mergeStoredTemplate(prev, saved))
      setEditor(editorFromView(saved))
      setIssues([])
      setConfirmDelete(false)
      setFocusTick((n) => n + 1)
      setNotice({ tone: 'success', text: t('template.lib.notice.duplicated', { name: saved.name }) })
    } catch (error) {
      if (mountedRef.current) setNotice({ tone: 'error', text: templateErrorMessage(error, t) })
    } finally {
      busyRef.current = false
      if (mountedRef.current) setPending(undefined)
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    void save()
  }

  function changeField<K extends keyof StudioDraft>(key: K, value: StudioDraft[K]): void {
    if (editor === undefined) return
    applyDraft({ ...editor.draft, [key]: value })
  }

  function changeReviewField(key: keyof StudioReviewPolicy, value: string): void {
    if (editor === undefined) return
    applyDraft(updateStudioReviewPolicy(editor.draft, { [key]: value }))
  }

  function changeMember(index: number, patch: Partial<StudioDraft['members'][number]>): void {
    if (editor === undefined) return
    applyDraft(updateStudioMember(editor.draft, index, patch))
  }

  function changeTask(index: number, patch: Partial<StudioTask>): void {
    if (editor === undefined) return
    applyDraft(updateStudioTask(editor.draft, index, patch))
  }

  function renderCard(view: StoredTemplateView): ReactElement {
    const date = templateDateLabel(view)
    const def = view.definition
    const duplicating = pending?.kind === 'duplicating' && pending.id === view.id
    const snapshot = view.source === 'snapshot'
    const planning = def.taskPlanning === 'seed' ? t('template.lib.taskPlanning.seed') : t('template.lib.taskPlanning.captain')
    const meta = [t('template.lib.membersCount', { count: def.members.length }), planning, view.id].join(' · ')
    return (
      <li key={view.id} className={css.card} data-template-row={view.id} data-template-kind={view.builtin ? 'builtin' : snapshot ? 'snapshot' : 'custom'}>
        <div className={css.cardMain}>
          <div className={css.cardTags}>
            {view.builtin
              ? <span className={`${css.badge} ${css.badgeBuiltin}`} data-badge="builtin">{t('template.lib.badge.builtin')}</span>
              : view.readOnly
                ? <span className={css.badge} data-badge="readonly">{t('template.lib.badge.readOnly')}</span>
                : <span className={`${css.badge} ${css.badgeCustom}`} data-badge="custom">{snapshot ? t('template.lib.badge.snapshot') : t('template.lib.badge.custom')}</span>}
            <span className={css.versionPill} data-template-version>{t('template.lib.version', { version: view.version })}</span>
            {date !== '' && <span className={css.dateText}>{date}</span>}
            {view.readOnly && <span className={css.lockText}>{t('template.lib.builtinLocked')}</span>}
          </div>
          <h4 className={css.cardName}>{view.name}</h4>
          <p className={css.cardGoal}>{def.goal}</p>
          <p className={css.cardMeta}>{meta}</p>
        </div>
        <div className={css.cardActions}>
          <button type="button" className={`${css.cardBtn} ${css.cardPrimary}`} data-template-use disabled={busy} aria-busy={inserting || undefined} aria-label={`${t(inserting ? 'template.inserting' : 'template.lib.useDraft')}: ${view.name}`} onClick={() => guard(() => { void insertView(view) })}>{t(inserting ? 'template.inserting' : 'template.lib.useDraft')}</button>
          {!view.readOnly && !view.builtin && (
            <button type="button" className={css.cardBtn} data-template-edit disabled={busy} aria-label={`${t('template.lib.edit')}: ${view.name}`} onClick={() => openEdit(view)}>{t('template.lib.edit')}</button>
          )}
          <button type="button" className={css.cardBtn} data-template-duplicate disabled={busy} aria-label={`${t(duplicating ? 'template.lib.duplicating' : 'template.lib.duplicate')}: ${view.name}`} onClick={() => guard(() => void duplicateView(view))}>{duplicating ? t('template.lib.duplicating') : t('template.lib.duplicate')}</button>
        </div>
      </li>
    )
  }

  const invalidPath = (path: string): true | undefined => (issuePaths.has(path) ? true : undefined)
  const instructionsOpen = issues.some((issue) => issue.path === 'protocol' || issue.path === 'executionPrompt' || issue.path === 'taskPlanning' || issue.path.startsWith('fallback'))
  const reviewOpen = issues.some((issue) => issue.path.startsWith('reviewPolicy'))
  const draft = editor?.draft
  const editedName = draft?.name.trim() || editor?.baseId || ''
  const taskPlanning = draft?.taskPlanning ?? 'captain'
  const selectedReview = draft?.reviewPolicy
  const dateForEdit = editor?.mode === 'edit' && editor.baseId !== undefined ? templates.find((item) => item.id === editor.baseId) : undefined
  const editDate = dateForEdit === undefined ? '' : templateDateLabel(dateForEdit)

  return (
    <div className={css.panel} ref={panelRef} data-template-library data-template-library-state={listState}>
      {discard !== undefined && (
        <div className={css.discardBar} role="group" aria-label={t('template.lib.discardTitle')} data-template-discard>
          <span>{t('template.lib.discardPrompt')}</span>
          <div className={css.discardActions}>
            <button type="button" ref={keepEditingRef} className={css.secondaryBtn} data-template-keep-editing onClick={keepEditing}>{t('template.lib.keepEditing')}</button>
            <button type="button" className={`${css.secondaryBtn} ${css.dangerText}`} data-template-discard-confirm onClick={() => { const run = discard.run; setDiscard(undefined); run() }}>{t('template.lib.discard')}</button>
          </div>
        </div>
      )}

      {editor === undefined && !studioOpen && (
        <div className={css.browser} data-template-browser>
          <div className={css.toolbar}>
            <label className={css.search}>
              <span className={css.srOnly}>{t('template.lib.searchLabel')}</span>
              <input type="search" className={css.input} data-template-search placeholder={t('template.lib.searchPlaceholder')} value={query} autoComplete="off" spellCheck={false} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <button type="button" className={css.secondaryBtn} data-template-refresh disabled={busy || listState === 'loading'} onClick={() => { if (busyRef.current) return; setNotice(undefined); void refresh() }}>{t('template.lib.refresh')}</button>
            <button type="button" className={css.secondaryBtn} data-template-v2-open onClick={() => { if (busyRef.current) return; setNotice(undefined); setStudioOpen(true) }}>{v05Message(locale, 't2.open')}</button>
            <button type="button" className={css.primaryBtn} data-template-new disabled={busy} onClick={openCreate}><span aria-hidden="true">+</span> {t('template.lib.new')}</button>
          </div>
          <p className={css.policyNote} data-template-library-note>
            <IconShieldCheckOutline16 />
            <span>{t('template.lib.note')}</span>
          </p>
          {notice !== undefined && (
            <p className={noticeClass(notice.tone)} role={notice.tone === 'error' ? 'alert' : 'status'} data-library-notice>{notice.text}</p>
          )}
          {listState === 'loading' && (
            <div className={css.loading} role="status" data-template-loading>
              <span className={css.spinner} aria-hidden="true" />
              <span>{t('template.lib.loading')}</span>
            </div>
          )}
          {listState === 'error' && (
            <div className={css.errorBox} role="alert" data-template-list-error>
              <IconWarningOutline16 />
              <div className={css.errorBody}>
                <p>{listError}</p>
                <button type="button" className={css.secondaryBtn} data-template-retry onClick={() => void refresh()}>{t('template.lib.retry')}</button>
              </div>
            </div>
          )}
          {listState === 'ready' && (
            <>
              {templates.length === 0 && (
                <div className={`${css.empty} ${css.emptyLibrary}`} data-template-empty>
                  <IconTemplatesOutline16 />
                  <h4 className={css.emptyTitle}>{t('template.lib.emptyTitle')}</h4>
                  <p>{t('template.lib.emptyBody')}</p>
                  <button type="button" className={css.primaryBtn} data-template-new-empty disabled={busy} onClick={openCreate}><span aria-hidden="true">+</span> {t('template.lib.new')}</button>
                </div>
              )}
              {templates.length > 0 && visible.length === 0 && (
                <div className={css.empty} data-template-no-results>
                  <h4 className={css.emptyTitle}>{t('template.lib.noResultsTitle', { query: query.trim() })}</h4>
                  <p>{t('template.lib.noResultsBody')}</p>
                  <button type="button" className={css.secondaryBtn} data-template-clear-search onClick={() => setQuery('')}>{t('template.lib.clearSearch')}</button>
                </div>
              )}
              {builtinViews.length > 0 && (
                <section className={css.group} aria-label={t('template.lib.group.builtin')} data-template-group="builtin">
                  <div className={css.groupHead}>
                    <h4 className={css.groupTitle}>{t('template.lib.group.builtin')}</h4>
                    <span className={css.groupCount}>{builtinViews.length}</span>
                  </div>
                  <ul className={css.cards}>{builtinViews.map(renderCard)}</ul>
                </section>
              )}
              {(customViews.length > 0 || (query.trim() === '' && builtinViews.length > 0)) && (
                <section className={css.group} aria-label={t('template.lib.group.custom')} data-template-group="custom">
                  <div className={css.groupHead}>
                    <h4 className={css.groupTitle}>{t('template.lib.group.custom')}</h4>
                    <span className={css.groupCount}>{customViews.length}</span>
                  </div>
                  {customViews.length === 0
                    ? (
                      <div className={css.emptyCustom} data-template-custom-empty>
                        <p>{t('template.lib.customEmpty')}</p>
                        <button type="button" className={css.secondaryBtn} data-template-new-empty disabled={busy} onClick={openCreate}><span aria-hidden="true">+</span> {t('template.lib.new')}</button>
                      </div>
                    )
                    : <ul className={css.cards}>{customViews.map(renderCard)}</ul>}
                </section>
              )}
            </>
          )}
        </div>
      )}

      {studioOpen && (
        <TemplateStudio
          ref={studioRef}
          locale={locale}
          onInsertDraft={async (draft) => {
            const filled = await onInsert(draft)
            if (filled) { setStudioOpen(false); onClose() }
            return filled
          }}
          onClose={() => setStudioOpen(false)}
        />
      )}

      {editor !== undefined && (
        <form className={css.editor} onSubmit={onSubmit} noValidate data-template-editor={editor.mode} data-template-editor-id={editor.baseId ?? ''}>
          <button type="button" className={css.backBtn} data-template-editor-back onClick={goBack}>
            <span aria-hidden="true">←</span> {t('template.lib.backToLibrary')}
          </button>
          <div className={css.editorTitleRow}>
            <h3 className={css.editorTitle}>{editor.mode === 'create' ? t('template.lib.editor.create') : t('template.lib.editor.edit')}</h3>
            {editor.mode === 'edit' && editor.baseVersion !== undefined && <span className={css.versionPill} data-editor-version>{t('template.lib.version', { version: editor.baseVersion })}</span>}
            {editor.mode === 'edit' && (
              <span className={`${css.badge} ${css.badgeCustom}`}>{editor.baseSource === 'snapshot' ? t('template.lib.badge.snapshot') : t('template.lib.badge.custom')}</span>
            )}
          </div>
          <p className={css.editorSub}>{t('template.lib.editor.subtitle')}</p>
          {editDate !== '' && <p className={css.editorDate}>{t('template.lib.updatedAt', { date: editDate })}</p>}
          {stale !== undefined && (
            <div className={css.staleBanner} role="alert" data-template-stale={stale}>
              <IconWarningOutline16 />
              <div className={css.staleBody}>
                <strong>{t(stale === 'missing' ? 'template.lib.stale.missingTitle' : 'template.lib.stale.changedTitle', { name: editedName, version: editedTemplate?.version ?? editor.baseVersion ?? '' })}</strong>
                <p>{stale === 'missing' ? t('template.lib.stale.missingBody') : t(dirty ? 'template.lib.stale.changedDirty' : 'template.lib.stale.changedClean', { base: editor.baseVersion ?? '?', current: editedTemplate?.version ?? '?' })}</p>
                <div className={css.staleActions}>
                  {stale === 'changed' && editedTemplate !== undefined && (
                    <button type="button" className={css.secondaryBtn} data-template-load-latest disabled={busy} onClick={loadLatest}>{t('template.lib.stale.loadLatest', { version: editedTemplate.version })}</button>
                  )}
                  <button type="button" className={css.secondaryBtn} data-template-save-copy disabled={busy} onClick={saveAsCopy}>{t('template.lib.stale.saveCopy')}</button>
                </div>
              </div>
            </div>
          )}
          {issues.length > 0 && (
            <div className={css.errorSummary} role="alert" tabIndex={-1} ref={summaryRef} data-template-errors>
              <h4 className={css.errorSummaryTitle}><IconWarningOutline16 /> {t('template.lib.errorsTitle', { count: issues.length })}</h4>
              <ul className={css.errorList}>
                {issues.map((issue, index) => <li key={`${issue.path}-${index}`}>{issue.message}</li>)}
              </ul>
            </div>
          )}
          <section className={css.section} aria-label={t('template.lib.section.basics')}>
            <h4 className={css.sectionTitle}>{t('template.lib.section.basics')}</h4>
            <div className={css.grid2}>
              <label className={css.field}>
                <span className={css.label}>{t('template.lib.field.name')}<span className={css.required} aria-hidden="true"> *</span></span>
                <input ref={nameInputRef} className={css.input} data-template-field="name" type="text" value={editor.draft.name} maxLength={STUDIO_LIMITS.name} required placeholder={t('template.lib.namePlaceholder')} aria-invalid={invalidPath('name')} onChange={(event) => changeField('name', event.target.value)} />
              </label>
              {editor.mode === 'create'
                ? (
                  <label className={css.field}>
                    <span className={css.label}>{t('template.lib.field.id')}</span>
                    <input className={css.input} data-template-field="id" type="text" value={editor.draft.id} maxLength={64} placeholder={t('template.lib.idPlaceholder')} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={invalidPath('id')} aria-describedby={`${uid}-id-hint`} onChange={(event) => changeField('id', event.target.value)} />
                    <span className={css.hint} id={`${uid}-id-hint`}>{t('template.lib.idHint')}</span>
                  </label>
                )
                : (
                  <div className={css.readonlyField}>
                    <span className={css.label}>{t('template.lib.field.id')}</span>
                    <code className={css.code} data-template-id>{editor.baseId}</code>
                    <span className={css.hint}>{t('template.lib.idImmutable')}</span>
                  </div>
                )}
            </div>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.goal')}<span className={css.required} aria-hidden="true"> *</span></span>
              <textarea className={css.textarea} data-template-field="goal" rows={3} value={editor.draft.goal} maxLength={STUDIO_LIMITS.goal} required placeholder={t('template.lib.goalPlaceholder')} aria-invalid={invalidPath('goal')} onChange={(event) => changeField('goal', event.target.value)} />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('template.lib.field.description')}</span>
              <textarea className={css.textarea} data-template-field="description" rows={2} value={editor.draft.description} maxLength={STUDIO_LIMITS.description} placeholder={t('template.lib.descriptionPlaceholder')} aria-invalid={invalidPath('description')} onChange={(event) => changeField('description', event.target.value)} />
            </label>
          </section>
          <details className={`${css.section} ${css.details}`} open={instructionsOpen || undefined}>
            <summary className={css.sectionSummary}>{t('template.lib.section.instructions')}</summary>
            <div className={css.detailsBody}>
              <label className={css.field}>
                <span className={css.label}>{t('template.lib.planningLabel')}</span>
                <select className={css.select} data-template-field="taskPlanning" value={editor.draft.taskPlanning} aria-describedby={`${uid}-planning-hint`} onChange={(event) => changeField('taskPlanning', event.target.value === 'seed' ? 'seed' : 'captain')}>
                  <option value="captain">{t('template.lib.taskPlanning.captain')}</option>
                  <option value="seed">{t('template.lib.taskPlanning.seed')}</option>
                </select>
                <span className={css.hint} id={`${uid}-planning-hint`}>{taskPlanning === 'seed' ? t('template.lib.planning.seedHint') : t('template.lib.planning.captainHint')}</span>
              </label>
              <label className={css.field}>
                <span className={css.label}>{t('template.lib.field.protocol')}</span>
                <textarea className={css.textarea} data-template-field="protocol" rows={3} value={editor.draft.protocol} maxLength={STUDIO_LIMITS.protocol} placeholder={t('template.lib.protocolPlaceholder')} aria-invalid={invalidPath('protocol')} onChange={(event) => changeField('protocol', event.target.value)} />
              </label>
              <label className={css.field}>
                <span className={css.label}>{t('template.lib.field.executionPrompt')}</span>
                <textarea className={css.textarea} data-template-field="executionPrompt" rows={3} value={editor.draft.executionPrompt} maxLength={STUDIO_LIMITS.executionPrompt} placeholder={t('template.lib.executionPromptPlaceholder')} aria-invalid={invalidPath('executionPrompt')} onChange={(event) => changeField('executionPrompt', event.target.value)} />
              </label>
              <div className={css.field}>
                <span className={css.label}>{t('template.lib.field.fallback')}</span>
                <div className={css.pair}>
                  <input className={css.input} data-template-field="fallbackProvider" value={editor.draft.fallbackProvider} maxLength={STUDIO_LIMITS.provider} placeholder={t('template.lib.field.provider')} aria-label={`${t('template.lib.field.fallback')} ${t('template.lib.field.provider')}`} autoComplete="off" spellCheck={false} aria-invalid={invalidPath('fallback') || invalidPath('fallback.provider')} onChange={(event) => changeField('fallbackProvider', event.target.value)} />
                  <input className={css.input} data-template-field="fallbackModel" value={editor.draft.fallbackModel} maxLength={STUDIO_LIMITS.model} placeholder={t('template.lib.field.model')} aria-label={`${t('template.lib.field.fallback')} ${t('template.lib.field.model')}`} autoComplete="off" spellCheck={false} aria-invalid={invalidPath('fallback') || invalidPath('fallback.model')} onChange={(event) => changeField('fallbackModel', event.target.value)} />
                </div>
                <span className={css.hint}>{t('template.lib.pairHint')}</span>
              </div>
            </div>
          </details>
          <section className={css.section} aria-label={t('template.lib.section.members', { count: editor.draft.members.length })}>
            <div className={css.sectionHead}>
              <h4 className={css.sectionTitle}>{t('template.lib.section.members', { count: editor.draft.members.length })}</h4>
              <button type="button" className={css.addBtn} data-template-add-member disabled={busy || editor.draft.members.length >= MAX_STUDIO_MEMBERS} onClick={() => applyDraft(addStudioMember(editor.draft))}><span aria-hidden="true">+</span> {t('template.lib.addMember')}</button>
            </div>
            <p className={css.hint}>{t('template.lib.membersHint', { max: MAX_STUDIO_MEMBERS })}</p>
            {issuePaths.has('members') && <p className={css.inlineError} data-members-error>{t('template.lib.validation.membersRequired')}</p>}
            <ol className={css.itemList}>
              {editor.draft.members.map((member, index) => (
                <MemberEditor
                  key={index}
                  t={t}
                  member={member}
                  index={index}
                  count={editor.draft.members.length}
                  invalid={issuePaths}
                  onChange={(patch) => changeMember(index, patch)}
                  onMove={(delta) => applyDraft(moveStudioMember(editor.draft, index, delta))}
                  onRemove={() => applyDraft(removeStudioMember(editor.draft, index))}
                />
              ))}
            </ol>
          </section>
          {editor.draft.taskPlanning === 'seed' && (
            <section className={css.section} aria-label={t('template.lib.section.tasks', { count: editor.draft.tasks.length })} data-template-tasks>
              <div className={css.sectionHead}>
                <h4 className={css.sectionTitle}>{t('template.lib.section.tasks', { count: editor.draft.tasks.length })}</h4>
                <button type="button" className={css.addBtn} data-template-add-task disabled={busy} onClick={() => applyDraft(addStudioTask(editor.draft))}><span aria-hidden="true">+</span> {t('template.lib.addTask')}</button>
              </div>
              <p className={css.hint}>{t('template.lib.tasksHint')}</p>
              {editor.draft.tasks.length === 0 && <p className={css.tasksEmpty} data-template-tasks-empty>{t('template.lib.tasksEmpty')}</p>}
              <ol className={css.itemList}>
                {editor.draft.tasks.map((task, index) => (
                  <TaskEditor
                    key={index}
                    t={t}
                    task={task}
                    index={index}
                    count={editor.draft.tasks.length}
                    members={editor.draft.members}
                    invalid={issuePaths}
                    onChange={(patch) => changeTask(index, patch)}
                    onMove={(delta) => applyDraft(moveStudioTask(editor.draft, index, delta))}
                    onRemove={() => applyDraft(removeStudioTask(editor.draft, index))}
                  />
                ))}
              </ol>
            </section>
          )}
          <details className={`${css.section} ${css.details}`} open={reviewOpen || undefined}>
            <summary className={css.sectionSummary}>{t('template.lib.section.review')}</summary>
            <div className={css.detailsBody}>
              <p className={css.hint}>{t('template.lib.review.hint')}</p>
              <div className={css.grid4}>
                <label className={css.field}>
                  <span className={css.label}>{t('template.lib.review.requirementsMin')}</span>
                  <input className={css.input} data-review-field="requirementsMinRounds" type="text" inputMode="numeric" maxLength={4} value={editor.draft.reviewPolicy.requirementsMinRounds} placeholder={t('template.lib.review.defaultPlaceholder')} aria-invalid={invalidPath('reviewPolicy')} onChange={(event) => changeReviewField('requirementsMinRounds', event.target.value)} />
                </label>
                <label className={css.field}>
                  <span className={css.label}>{t('template.lib.review.requirementsMax')}</span>
                  <input className={css.input} data-review-field="requirementsMaxRounds" type="text" inputMode="numeric" maxLength={4} value={editor.draft.reviewPolicy.requirementsMaxRounds} placeholder={t('template.lib.review.defaultPlaceholder')} aria-invalid={invalidPath('reviewPolicy') || invalidPath('reviewPolicy.requirementsMaxRounds')} onChange={(event) => changeReviewField('requirementsMaxRounds', event.target.value)} />
                </label>
                <label className={css.field}>
                  <span className={css.label}>{t('template.lib.review.codeMax')}</span>
                  <input className={css.input} data-review-field="codeMaxRounds" type="text" inputMode="numeric" maxLength={4} value={editor.draft.reviewPolicy.codeMaxRounds} placeholder={t('template.lib.review.defaultPlaceholder')} aria-invalid={invalidPath('reviewPolicy')} onChange={(event) => changeReviewField('codeMaxRounds', event.target.value)} />
                </label>
                <label className={css.field}>
                  <span className={css.label}>{t('template.lib.review.repairMax')}</span>
                  <input className={css.input} data-review-field="maxRepairAttempts" type="text" inputMode="numeric" maxLength={4} value={editor.draft.reviewPolicy.maxRepairAttempts} placeholder={t('template.lib.review.defaultPlaceholder')} aria-invalid={invalidPath('reviewPolicy')} onChange={(event) => changeReviewField('maxRepairAttempts', event.target.value)} />
                </label>
              </div>
              <label className={css.field}>
                <span className={css.label}>{t('template.lib.review.requiredReviewers')}</span>
                <textarea className={css.textarea} data-review-field="requiredReviewers" rows={2} value={editor.draft.reviewPolicy.requiredReviewers} maxLength={4000} placeholder={t('template.lib.review.requiredReviewersPlaceholder')} aria-invalid={invalidPath('reviewPolicy.requiredReviewers')} onChange={(event) => changeReviewField('requiredReviewers', event.target.value)} />
                <span className={css.hint}>{t('template.lib.review.requiredReviewersHint')}</span>
              </label>
            </div>
          </details>
          <div className={css.actionBar}>
            {notice !== undefined && (
              <p className={noticeClass(notice.tone)} role={notice.tone === 'error' ? 'alert' : 'status'} data-library-notice>{notice.text}</p>
            )}
            {confirmDelete
              ? (
                <div className={css.confirmDelete} data-template-delete-confirm>
                  <p className={css.confirmText}><strong>{t('template.lib.deleteConfirmTitle')}</strong> {t('template.lib.deleteConfirm', { name: editedName })}</p>
                  <div className={css.barButtons}>
                    <button type="button" ref={deleteCancelRef} className={css.secondaryBtn} data-template-delete-cancel disabled={pending?.kind === 'deleting'} onClick={() => { setConfirmDelete(false); requestAnimationFrame(() => deleteButtonRef.current?.focus()) }}>{t('template.lib.cancel')}</button>
                    <button type="button" className={css.dangerBtn} data-template-delete-confirm-button disabled={pending?.kind === 'deleting'} onClick={() => void confirmDeleteNow()}>{pending?.kind === 'deleting' ? t('template.lib.deleting') : t('template.lib.deleteConfirmAction')}</button>
                  </div>
                </div>
              )
              : (
                <div className={css.barButtons}>
                  {dirty && <button type="button" className={css.secondaryBtn} data-template-revert disabled={busy} onClick={discardEdits}>{t('template.lib.revert')}</button>}
                  {editor.mode === 'edit' && stale === undefined && (
                    <button type="button" ref={deleteButtonRef} className={`${css.secondaryBtn} ${css.dangerText}`} data-template-delete disabled={busy} onClick={() => { setNotice(undefined); setConfirmDelete(true) }}>{t('template.lib.delete')}</button>
                  )}
                  <button type="submit" className={css.primaryBtn} data-template-save disabled={busy || stale !== undefined}>{pending?.kind === 'saving' ? t('template.lib.saving') : editor.mode === 'create' ? t('template.lib.create') : t('template.lib.save')}</button>
                </div>
              )}
          </div>
        </form>
      )}
    </div>
  )
})

TemplateLibraryPanel.displayName = 'TemplateLibraryPanel'

