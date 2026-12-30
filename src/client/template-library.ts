/**
 * Saved team-template library: wire types, browser API client, and the pure
 * studio draft model used by the template picker and team snapshot dialog.
 *
 * This module only talks to the template CRUD routes. It deliberately has no
 * instantiate/create-team/approve/spawn call: inserting a template can only
 * produce text for the editable composer, which the user sends by hand.
 */

import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'

/** Base route of the authenticated AgentTeams template library. */
export const TEMPLATE_LIBRARY_ROUTE = '/plugins/dsh-agent-teams/templates'

export type StoredTaskPlanning = 'captain' | 'seed'
export type StoredTaskKind = 'requirements' | 'implementation' | 'verification' | 'review' | 'repair' | 'integration' | 'work'
export const STORED_TASK_KINDS: readonly StoredTaskKind[] = ['work', 'requirements', 'implementation', 'verification', 'review', 'repair', 'integration']

export interface StoredFallback { readonly provider: string; readonly model: string }

export interface StoredMember {
  readonly name: string
  readonly role?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoning_effort?: string
  readonly executionPrompt?: string
  readonly fallback?: StoredFallback
  readonly tool_policy?: string
}

export interface StoredTask {
  readonly id: string
  readonly subject: string
  readonly description?: string
  readonly assignee: string
  readonly dependencies: readonly string[]
  readonly kind?: StoredTaskKind
  readonly round?: number
  readonly objective?: string
  readonly inScope?: readonly string[]
  readonly outOfScope?: readonly string[]
  readonly acceptance?: string
  readonly verify?: string
  readonly deliverables?: readonly string[]
  readonly nonGoals?: readonly string[]
  readonly reviewedTaskId?: string
  readonly sourceTaskId?: string
  readonly sourceFindingIds?: readonly string[]
  readonly coverageOf?: string
}

export interface StoredReviewPolicy {
  readonly requirementsMinRounds?: number
  readonly requirementsMaxRounds?: number
  readonly codeMaxRounds?: number
  readonly maxRepairAttempts?: number
  readonly requiredReviewers?: readonly string[]
}

export interface StoredDefinition {
  readonly goal: string
  readonly description?: string
  readonly protocol?: string
  readonly executionPrompt?: string
  readonly fallback?: StoredFallback
  readonly taskPlanning: StoredTaskPlanning
  readonly reviewPolicy?: StoredReviewPolicy
  readonly members: readonly StoredMember[]
  readonly tasks: readonly StoredTask[]
}

export interface StoredTemplateView {
  readonly id: string
  readonly name: string
  readonly builtin: boolean
  readonly readOnly: boolean
  readonly schemaVersion: number
  readonly version: number
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly source?: 'manual' | 'snapshot'
  readonly definition: StoredDefinition
}

/** Failure shape returned by the template routes; network failures use code 'network'. */
export class TemplateRequestError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, options: { readonly code?: string; readonly status?: number } = {}) {
    super(message)
    this.name = 'TemplateRequestError'
    this.code = options.code ?? 'invalid_response'
    this.status = options.status ?? 0
  }
}

export type TemplateFetch = (input: string, init?: RequestInit) => Promise<Response>
const defaultFetch: TemplateFetch = (input, init) => fetch(input, init)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestJson(url: string, init: RequestInit, fetchImpl: TemplateFetch): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, init)
  } catch (error: unknown) {
    throw new TemplateRequestError(error instanceof Error ? error.message : String(error), { code: 'network', status: 0 })
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = undefined
  }
  if (!response.ok) {
    const record = isRecord(body) ? body : undefined
    const code = typeof record?.code === 'string' && record.code !== '' ? record.code : 'http'
    const message = typeof record?.error === 'string' && record.error !== '' ? record.error : `HTTP ${response.status}`
    throw new TemplateRequestError(message, { code, status: response.status })
  }
  if (!isRecord(body)) {
    throw new TemplateRequestError('The template service returned an unreadable response.', { code: 'invalid_response', status: response.status })
  }
  return body
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function readStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    items.push(item)
  }
  return items
}

function readFallback(value: unknown): StoredFallback | undefined | null {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  return { provider: value.provider, model: value.model }
}

function readMember(value: unknown): StoredMember | undefined {
  if (!isRecord(value) || typeof value.name !== 'string') return undefined
  const fallback = readFallback(value.fallback)
  if (fallback === null) return undefined
  return {
    name: value.name,
    role: readString(value.role),
    provider: readString(value.provider),
    model: readString(value.model),
    reasoning_effort: readString(value.reasoning_effort),
    executionPrompt: readString(value.executionPrompt),
    fallback,
    tool_policy: readString(value.tool_policy),
  }
}

function readTask(value: unknown): StoredTask | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.subject !== 'string' || typeof value.assignee !== 'string') return undefined
  const dependencies = readStringList(value.dependencies)
  if (dependencies === undefined) return undefined
  const kind = readString(value.kind)
  if (kind !== undefined && !(STORED_TASK_KINDS as readonly string[]).includes(kind)) return undefined
  const round = value.round
  if (round !== undefined && typeof round !== 'number') return undefined
  const listFields = ['inScope', 'outOfScope', 'deliverables', 'nonGoals', 'sourceFindingIds'] as const
  const lists: Partial<Record<(typeof listFields)[number], readonly string[]>> = {}
  for (const field of listFields) {
    const list = readStringList(value[field])
    if (value[field] !== undefined && list === undefined) return undefined
    if (list !== undefined) lists[field] = list
  }
  return {
    id: value.id,
    subject: value.subject,
    description: readString(value.description),
    assignee: value.assignee,
    dependencies,
    kind: kind as StoredTaskKind | undefined,
    round,
    objective: readString(value.objective),
    inScope: lists.inScope,
    outOfScope: lists.outOfScope,
    acceptance: readString(value.acceptance),
    verify: readString(value.verify),
    deliverables: lists.deliverables,
    nonGoals: lists.nonGoals,
    reviewedTaskId: readString(value.reviewedTaskId),
    sourceTaskId: readString(value.sourceTaskId),
    sourceFindingIds: lists.sourceFindingIds,
    coverageOf: readString(value.coverageOf),
  }
}

function readReviewPolicy(value: unknown): StoredReviewPolicy | undefined | null {
  if (value === undefined) return undefined
  if (!isRecord(value)) return null
  const keys = ['requirementsMinRounds', 'requirementsMaxRounds', 'codeMaxRounds', 'maxRepairAttempts'] as const
  const policy: Record<string, unknown> = {}
  for (const key of keys) {
    const raw = value[key]
    if (raw === undefined) continue
    if (typeof raw !== 'number') return null
    policy[key] = raw
  }
  const reviewers = readStringList(value.requiredReviewers)
  if (value.requiredReviewers !== undefined && reviewers === undefined) return null
  if (reviewers !== undefined) policy.requiredReviewers = reviewers
  return policy as StoredReviewPolicy
}

/** Structurally validate one template view; returns undefined for malformed payloads. */
export function parseStoredTemplate(value: unknown): StoredTemplateView | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || typeof value.name !== 'string') return undefined
  if (typeof value.builtin !== 'boolean' || typeof value.readOnly !== 'boolean') return undefined
  if (typeof value.schemaVersion !== 'number' || typeof value.version !== 'number') return undefined
  const def = value.definition
  if (!isRecord(def) || typeof def.goal !== 'string') return undefined
  if (def.taskPlanning !== 'captain' && def.taskPlanning !== 'seed') return undefined
  if (!Array.isArray(def.members) || !Array.isArray(def.tasks)) return undefined
  const members: StoredMember[] = []
  for (const raw of def.members) {
    const member = readMember(raw)
    if (member === undefined) return undefined
    members.push(member)
  }
  const tasks: StoredTask[] = []
  for (const raw of def.tasks) {
    const task = readTask(raw)
    if (task === undefined) return undefined
    tasks.push(task)
  }
  const fallback = readFallback(def.fallback)
  const reviewPolicy = readReviewPolicy(def.reviewPolicy)
  if (fallback === null || reviewPolicy === null) return undefined
  const source = value.source
  if (source !== undefined && source !== 'manual' && source !== 'snapshot') return undefined
  return {
    id: value.id,
    name: value.name,
    builtin: value.builtin,
    readOnly: value.readOnly,
    schemaVersion: value.schemaVersion,
    version: value.version,
    createdAt: readString(value.createdAt),
    updatedAt: readString(value.updatedAt),
    source,
    definition: {
      goal: def.goal,
      description: readString(def.description),
      protocol: readString(def.protocol),
      executionPrompt: readString(def.executionPrompt),
      fallback,
      taskPlanning: def.taskPlanning,
      reviewPolicy,
      members,
      tasks,
    },
  }
}

function readTemplateEnvelope(body: unknown): StoredTemplateView {
  const template = isRecord(body) ? parseStoredTemplate(body.template) : undefined
  if (template === undefined) {
    throw new TemplateRequestError('The template service returned an unreadable template.', { code: 'invalid_response' })
  }
  return template
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' }

/** List built-in and custom templates in server order. */
export async function listStoredTemplates(fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView[]> {
  const body = await requestJson(TEMPLATE_LIBRARY_ROUTE, { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } }, fetchImpl)
  if (!isRecord(body) || !Array.isArray(body.templates)) {
    throw new TemplateRequestError('The template service returned an unreadable list.', { code: 'invalid_response' })
  }
  const templates: StoredTemplateView[] = []
  for (const raw of body.templates) {
    const view = parseStoredTemplate(raw)
    if (view === undefined) {
      throw new TemplateRequestError('The template service returned an unreadable template.', { code: 'invalid_response' })
    }
    templates.push(view)
  }
  return templates
}

export async function getStoredTemplate(id: string, fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView> {
  const body = await requestJson(`${TEMPLATE_LIBRARY_ROUTE}/${encodeURIComponent(id)}`, { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } }, fetchImpl)
  return readTemplateEnvelope(body)
}

/** Write payload sent to create/update. Unknown keys are rejected by the server, so blank optionals are omitted. */
export interface TemplateWritePayload {
  readonly id?: string
  readonly name: string
  readonly goal: string
  readonly description?: string
  readonly protocol?: string
  readonly executionPrompt?: string
  readonly fallback?: StoredFallback
  readonly taskPlanning: StoredTaskPlanning
  readonly reviewPolicy?: StoredReviewPolicy
  readonly members: readonly StoredMember[]
  readonly tasks: readonly StoredTask[]
}

export async function createStoredTemplate(payload: TemplateWritePayload, fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView> {
  const body = await requestJson(TEMPLATE_LIBRARY_ROUTE, { method: 'POST', cache: 'no-store', headers: JSON_HEADERS, body: JSON.stringify(payload) }, fetchImpl)
  return readTemplateEnvelope(body)
}

/** Full replacement; the server has no version precondition, so callers must preflight GET and compare `version`. */
export async function updateStoredTemplate(id: string, payload: TemplateWritePayload, fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView> {
  const body = await requestJson(`${TEMPLATE_LIBRARY_ROUTE}/${encodeURIComponent(id)}`, { method: 'PUT', cache: 'no-store', headers: JSON_HEADERS, body: JSON.stringify(payload) }, fetchImpl)
  return readTemplateEnvelope(body)
}

export async function deleteStoredTemplate(id: string, fetchImpl: TemplateFetch = defaultFetch): Promise<void> {
  await requestJson(`${TEMPLATE_LIBRARY_ROUTE}/${encodeURIComponent(id)}`, { method: 'DELETE', cache: 'no-store', headers: { accept: 'application/json' } }, fetchImpl)
}

export async function duplicateStoredTemplate(id: string, options: { readonly name?: string; readonly id?: string } = {}, fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView> {
  const payload: { name?: string; id?: string } = {}
  const name = options.name?.trim() ?? ''
  const newId = options.id?.trim() ?? ''
  if (name !== '') payload.name = name
  if (newId !== '') payload.id = newId
  const body = await requestJson(`${TEMPLATE_LIBRARY_ROUTE}/${encodeURIComponent(id)}/duplicate`, { method: 'POST', cache: 'no-store', headers: JSON_HEADERS, body: JSON.stringify(payload) }, fetchImpl)
  return readTemplateEnvelope(body)
}

export interface SnapshotTeamInput {
  readonly sessionId: string
  readonly teamId: string
  readonly name?: string
  readonly goal?: string
}

/** Ask the server to snapshot a live team's reusable configuration into a custom template. */
export async function snapshotTeamTemplate(input: SnapshotTeamInput, fetchImpl: TemplateFetch = defaultFetch): Promise<StoredTemplateView> {
  const sessionId = input.sessionId.trim()
  const teamId = input.teamId.trim()
  if (sessionId === '' || teamId === '') {
    throw new TemplateRequestError('This team has no live captain session to snapshot.', { code: 'captain_unavailable' })
  }
  const payload: { sessionId: string; teamId: string; name?: string; goal?: string } = { sessionId, teamId }
  const name = input.name?.trim() ?? ''
  const goal = input.goal?.trim() ?? ''
  if (name !== '') payload.name = name
  if (goal !== '') payload.goal = goal
  const body = await requestJson(`${TEMPLATE_LIBRARY_ROUTE}/snapshot`, { method: 'POST', cache: 'no-store', headers: JSON_HEADERS, body: JSON.stringify(payload) }, fetchImpl)
  return readTemplateEnvelope(body)
}

// ---------------------------------------------------------------------------
// Studio draft model (form strings ↔ wire payload)
// ---------------------------------------------------------------------------

export interface StudioMember {
  name: string
  role: string
  provider: string
  model: string
  reasoningEffort: string
  executionPrompt: string
  toolPolicy: string
  fallbackProvider: string
  fallbackModel: string
}

export interface StudioTask {
  id: string
  subject: string
  description: string
  assignee: string
  dependencies: string
  kind: string
  round: string
  objective: string
  inScope: string
  outOfScope: string
  acceptance: string
  verify: string
  deliverables: string
  nonGoals: string
  reviewedTaskId: string
  sourceTaskId: string
  sourceFindingIds: string
  coverageOf: string
}

export interface StudioReviewPolicy {
  requirementsMinRounds: string
  requirementsMaxRounds: string
  codeMaxRounds: string
  maxRepairAttempts: string
  requiredReviewers: string
}

export interface StudioDraft {
  id: string
  name: string
  goal: string
  description: string
  protocol: string
  executionPrompt: string
  taskPlanning: StoredTaskPlanning
  fallbackProvider: string
  fallbackModel: string
  reviewPolicy: StudioReviewPolicy
  members: StudioMember[]
  tasks: StudioTask[]
}

/** Member ceiling mirrored from the server's default (min(config.maxMembers, 16)). */
export const MAX_STUDIO_MEMBERS = 16
export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
export const STUDIO_LIMITS = {
  name: 120,
  goal: 4000,
  description: 1000,
  role: 2000,
  protocol: 4000,
  executionPrompt: 8000,
  taskSubject: 500,
  taskText: 8000,
  listItems: 64,
  listItem: 2000,
  findingId: 120,
  provider: 200,
  model: 120,
  toolPolicy: 200,
  reasoningEffort: 100,
} as const

export function emptyStudioMember(): StudioMember {
  return { name: '', role: '', provider: '', model: '', reasoningEffort: '', executionPrompt: '', toolPolicy: '', fallbackProvider: '', fallbackModel: '' }
}

export function emptyStudioTask(id: string, assignee: string): StudioTask {
  return {
    id, subject: '', description: '', assignee, dependencies: '', kind: 'work', round: '', objective: '', inScope: '', outOfScope: '', acceptance: '', verify: '', deliverables: '', nonGoals: '', reviewedTaskId: '', sourceTaskId: '', sourceFindingIds: '', coverageOf: '',
  }
}

export function emptyStudioReviewPolicy(): StudioReviewPolicy {
  return { requirementsMinRounds: '', requirementsMaxRounds: '', codeMaxRounds: '', maxRepairAttempts: '', requiredReviewers: '' }
}

export function newStudioDraft(): StudioDraft {
  return {
    id: '', name: '', goal: '', description: '', protocol: '', executionPrompt: '', taskPlanning: 'captain', fallbackProvider: '', fallbackModel: '', reviewPolicy: emptyStudioReviewPolicy(), members: [emptyStudioMember()], tasks: [],
  }
}

function optional(value: string | undefined): string {
  return value ?? ''
}

function numberText(value: number | undefined): string {
  return value === undefined ? '' : String(value)
}

/** Textarea format for free-text lists: one entry per line. */
export function splitLineList(value: string): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  for (const raw of value.split(/\r?\n/)) {
    const item = raw.trim()
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    items.push(item)
  }
  return items
}

/** Input format for id lists: comma or newline separated. */
export function splitTokenList(value: string): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  for (const raw of value.split(/[\n,]+/)) {
    const item = raw.trim()
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    items.push(item)
  }
  return items
}

export function studioDraftFromView(view: StoredTemplateView): StudioDraft {
  const def = view.definition
  const policy = def.reviewPolicy
  return {
    id: view.id,
    name: view.name,
    goal: def.goal,
    description: optional(def.description),
    protocol: optional(def.protocol),
    executionPrompt: optional(def.executionPrompt),
    taskPlanning: def.taskPlanning,
    fallbackProvider: optional(def.fallback?.provider),
    fallbackModel: optional(def.fallback?.model),
    reviewPolicy: {
      requirementsMinRounds: numberText(policy?.requirementsMinRounds),
      requirementsMaxRounds: numberText(policy?.requirementsMaxRounds),
      codeMaxRounds: numberText(policy?.codeMaxRounds),
      maxRepairAttempts: numberText(policy?.maxRepairAttempts),
      requiredReviewers: (policy?.requiredReviewers ?? []).join(', '),
    },
    members: def.members.map((member) => ({
      name: member.name,
      role: optional(member.role),
      provider: optional(member.provider),
      model: optional(member.model),
      reasoningEffort: optional(member.reasoning_effort),
      executionPrompt: optional(member.executionPrompt),
      toolPolicy: optional(member.tool_policy),
      fallbackProvider: optional(member.fallback?.provider),
      fallbackModel: optional(member.fallback?.model),
    })),
    tasks: def.tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      description: optional(task.description),
      assignee: task.assignee,
      dependencies: (task.dependencies ?? []).join(', '),
      kind: optional(task.kind) || 'work',
      round: numberText(task.round),
      objective: optional(task.objective),
      inScope: (task.inScope ?? []).join('\n'),
      outOfScope: (task.outOfScope ?? []).join('\n'),
      acceptance: optional(task.acceptance),
      verify: optional(task.verify),
      deliverables: (task.deliverables ?? []).join('\n'),
      nonGoals: (task.nonGoals ?? []).join('\n'),
      reviewedTaskId: optional(task.reviewedTaskId),
      sourceTaskId: optional(task.sourceTaskId),
      sourceFindingIds: (task.sourceFindingIds ?? []).join(', '),
      coverageOf: optional(task.coverageOf),
    })),
  }
}

/** Stable identity of a draft's editable content, used for dirty/discard checks. */
export function studioFingerprint(draft: StudioDraft): string {
  return JSON.stringify(draft)
}

/** Typed patch route for updating one member; renaming a member carries its exact task assignees along. */
export function updateStudioMember(draft: StudioDraft, index: number, patch: Partial<StudioMember>): StudioDraft {
  const current = draft.members[index]
  if (current === undefined) return draft
  const next = { ...current, ...patch }
  const members = draft.members.map((member, i) => (i === index ? next : member))
  let tasks = draft.tasks
  if (patch.name !== undefined && current.name.trim() !== '' && current.name !== next.name) {
    const oldName = current.name
    tasks = draft.tasks.map((task) => (task.assignee === oldName ? { ...task, assignee: next.name } : task))
  }
  return { ...draft, members, tasks }
}

export function addStudioMember(draft: StudioDraft): StudioDraft {
  if (draft.members.length >= MAX_STUDIO_MEMBERS) return draft
  return { ...draft, members: [...draft.members, emptyStudioMember()] }
}

export function removeStudioMember(draft: StudioDraft, index: number): StudioDraft {
  if (draft.members.length <= 1 || index < 0 || index >= draft.members.length) return draft
  return { ...draft, members: draft.members.filter((_, i) => i !== index) }
}

export function moveStudioMember(draft: StudioDraft, index: number, delta: number): StudioDraft {
  const target = index + delta
  const current = draft.members[index]
  const other = draft.members[target]
  if (current === undefined || other === undefined) return draft
  const members = [...draft.members]
  members[index] = other
  members[target] = current
  return { ...draft, members }
}

export function nextStudioTaskId(tasks: readonly StudioTask[]): string {
  const used = new Set(tasks.map((task) => task.id.trim()))
  for (let n = 1; ; n += 1) {
    const id = `t${n}`
    if (!used.has(id)) return id
  }
}

export function addStudioTask(draft: StudioDraft): StudioDraft {
  const assignee = draft.members[0]?.name ?? ''
  return { ...draft, tasks: [...draft.tasks, emptyStudioTask(nextStudioTaskId(draft.tasks), assignee)] }
}

export function updateStudioTask(draft: StudioDraft, index: number, patch: Partial<StudioTask>): StudioDraft {
  const current = draft.tasks[index]
  if (current === undefined) return draft
  return { ...draft, tasks: draft.tasks.map((task, i) => (i === index ? { ...task, ...patch } : task)) }
}

export function removeStudioTask(draft: StudioDraft, index: number): StudioDraft {
  if (index < 0 || index >= draft.tasks.length) return draft
  return { ...draft, tasks: draft.tasks.filter((_, i) => i !== index) }
}

export function moveStudioTask(draft: StudioDraft, index: number, delta: number): StudioDraft {
  const target = index + delta
  const current = draft.tasks[index]
  const other = draft.tasks[target]
  if (current === undefined || other === undefined) return draft
  const tasks = [...draft.tasks]
  tasks[index] = other
  tasks[target] = current
  return { ...draft, tasks }
}

export function updateStudioReviewPolicy(draft: StudioDraft, patch: Partial<StudioReviewPolicy>): StudioDraft {
  return { ...draft, reviewPolicy: { ...draft.reviewPolicy, ...patch } }
}

/** Create-mode copy of a draft (no id; name suffixed) that can be saved as a new template. */
export function studioCopyDraft(draft: StudioDraft, suffix = ' (copy)'): StudioDraft {
  const base = draft.name.trim() === '' ? 'Untitled template' : draft.name.trim()
  const name = `${base}${suffix}`.slice(0, STUDIO_LIMITS.name)
  return { ...draft, id: '', name }
}

function posixNumber(value: string): number | undefined {
  const text = value.trim()
  if (text === '') return undefined
  if (!/^[1-9][0-9]*$/.test(text)) return Number.NaN
  const parsed = Number(text)
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN
}

function optionalText(value: string): string | undefined {
  const text = value.trim()
  return text === '' ? undefined : text
}

function wireTask(task: StudioTask) {
  const out: Record<string, unknown> = {
    id: task.id.trim(),
    subject: task.subject.trim(),
    assignee: task.assignee.trim(),
    dependencies: splitTokenList(task.dependencies),
  }
  const texts = {
    description: task.description, objective: task.objective, acceptance: task.acceptance, verify: task.verify,
    reviewedTaskId: task.reviewedTaskId, sourceTaskId: task.sourceTaskId, coverageOf: task.coverageOf,
  } as const
  for (const [key, raw] of Object.entries(texts)) {
    const value = optionalText(raw)
    if (value !== undefined) out[key] = value
  }
  const lists = { inScope: task.inScope, outOfScope: task.outOfScope, deliverables: task.deliverables, nonGoals: task.nonGoals } as const
  for (const [key, raw] of Object.entries(lists)) {
    const items = splitLineList(raw)
    if (items.length > 0) out[key] = items
  }
  const findings = splitTokenList(task.sourceFindingIds)
  if (findings.length > 0) out.sourceFindingIds = findings
  const kind = optionalText(task.kind)
  if (kind !== undefined) out.kind = kind
  const round = posixNumber(task.round)
  // Unvalidated drafts may still hold text like "0"; never emit NaN (JSON null) for the server.
  if (round !== undefined && !Number.isNaN(round)) out.round = round
  return out
}

/** Convert an already-validated studio draft into the exact strict payload the routes expect. */
export function buildTemplatePayload(draft: StudioDraft, options: { readonly forCreate: boolean }): TemplateWritePayload {
  const members: StoredMember[] = draft.members.map((member) => {
    const out: { -readonly [K in keyof StoredMember]: StoredMember[K] } = { name: member.name.trim() }
    const role = optionalText(member.role)
    if (role !== undefined) out.role = role
    const provider = optionalText(member.provider)
    const model = optionalText(member.model)
    if (provider !== undefined) out.provider = provider
    if (model !== undefined) out.model = model
    const effort = optionalText(member.reasoningEffort)
    if (effort !== undefined) out.reasoning_effort = effort
    const prompt = optionalText(member.executionPrompt)
    if (prompt !== undefined) out.executionPrompt = prompt
    const policy = optionalText(member.toolPolicy)
    if (policy !== undefined) out.tool_policy = policy
    const fbProvider = optionalText(member.fallbackProvider)
    const fbModel = optionalText(member.fallbackModel)
    if (fbProvider !== undefined && fbModel !== undefined) out.fallback = { provider: fbProvider, model: fbModel }
    return out
  })
  const payload: { -readonly [K in keyof TemplateWritePayload]: TemplateWritePayload[K] } = {
    name: draft.name.trim(),
    goal: draft.goal.trim(),
    taskPlanning: draft.taskPlanning,
    members,
    tasks: draft.taskPlanning === 'seed' ? draft.tasks.map(wireTask) as unknown as readonly StoredTask[] : [],
  }
  if (options.forCreate) {
    const id = optionalText(draft.id)
    if (id !== undefined) payload.id = id
  }
  for (const key of ['description', 'protocol', 'executionPrompt'] as const) {
    const value = optionalText(draft[key])
    if (value !== undefined) payload[key] = value
  }
  const fbProvider = optionalText(draft.fallbackProvider)
  const fbModel = optionalText(draft.fallbackModel)
  if (fbProvider !== undefined && fbModel !== undefined) payload.fallback = { provider: fbProvider, model: fbModel }
  const policy: { -readonly [K in keyof StoredReviewPolicy]: StoredReviewPolicy[K] } = {}
  for (const key of ['requirementsMinRounds', 'requirementsMaxRounds', 'codeMaxRounds', 'maxRepairAttempts'] as const) {
    const value = posixNumber(draft.reviewPolicy[key])
    if (value !== undefined && !Number.isNaN(value)) policy[key] = value
  }
  const reviewers = splitTokenList(draft.reviewPolicy.requiredReviewers)
  if (reviewers.length > 0) policy.requiredReviewers = reviewers
  if (Object.keys(policy).length > 0) payload.reviewPolicy = policy
  return payload
}

export interface TemplateValidationIssue { readonly path: string; readonly message: string }

/** Friendly pre-flight mirror of the server's schema rules; the server remains authoritative for quality-gate contracts. */
export function validateStudioDraft(draft: StudioDraft, t: AgentTeamsTranslate): TemplateValidationIssue[] {
  const issues: TemplateValidationIssue[] = []
  const add = (path: string, key: AgentTeamsLocaleKey, params?: Record<string, unknown>): void => {
    issues.push({ path, message: t(key, params) })
  }
  const fieldName = (field: string): AgentTeamsLocaleKey => ({
    id: 'template.lib.field.id', name: 'template.lib.field.name', memberName: 'template.lib.field.memberName', goal: 'template.lib.field.goal', description: 'template.lib.field.description', protocol: 'template.lib.field.protocol', executionPrompt: 'template.lib.field.executionPrompt', role: 'template.lib.field.role', reasoningEffort: 'template.lib.field.reasoningEffort', toolPolicy: 'template.lib.field.toolPolicy', provider: 'template.lib.field.provider', model: 'template.lib.field.model', fallback: 'template.lib.field.fallback', taskSubject: 'template.lib.field.taskSubject', taskDescription: 'template.lib.field.taskDescription', objective: 'template.lib.field.objective', acceptance: 'template.lib.field.acceptance', verify: 'template.lib.field.verify', inScope: 'template.lib.field.inScope', outOfScope: 'template.lib.field.outOfScope', deliverables: 'template.lib.field.deliverables', nonGoals: 'template.lib.field.nonGoals', coverageOf: 'template.lib.field.coverageOf', reviewedTaskId: 'template.lib.field.reviewedTaskId', sourceTaskId: 'template.lib.field.sourceTaskId', sourceFindingIds: 'template.lib.field.sourceFindingIds', requiredReviewers: 'template.lib.field.requiredReviewers',
  } satisfies Record<string, AgentTeamsLocaleKey>)[field] ?? 'template.lib.field.other'
  const tooLong = (path: string, value: string, max: number, field: string): boolean => {
    if (value.length <= max) return false
    add(path, 'template.lib.validation.tooLong', { field: t(fieldName(field)), max })
    return true
  }
  if (draft.name.trim() === '') add('name', 'template.lib.validation.nameRequired')
  tooLong('name', draft.name, STUDIO_LIMITS.name, 'name')
  if (draft.goal.trim() === '') add('goal', 'template.lib.validation.goalRequired')
  tooLong('goal', draft.goal, STUDIO_LIMITS.goal, 'goal')
  tooLong('description', draft.description, STUDIO_LIMITS.description, 'description')
  tooLong('protocol', draft.protocol, STUDIO_LIMITS.protocol, 'protocol')
  tooLong('executionPrompt', draft.executionPrompt, STUDIO_LIMITS.executionPrompt, 'executionPrompt')
  const id = draft.id.trim()
  if (id !== '') {
    if (!TEMPLATE_ID_PATTERN.test(id)) add('id', 'template.lib.validation.idInvalid')
    else if (id.startsWith('builtin-') || id === 'from-team') add('id', 'template.lib.validation.idReserved')
  }
  if ((draft.fallbackProvider.trim() === '') !== (draft.fallbackModel.trim() === '')) add('fallback', 'template.lib.validation.pairRequired', { field: t('template.lib.field.fallback') })
  tooLong('fallback.provider', draft.fallbackProvider, STUDIO_LIMITS.provider, 'provider')
  tooLong('fallback.model', draft.fallbackModel, STUDIO_LIMITS.model, 'model')
  if (draft.members.length === 0) add('members', 'template.lib.validation.membersRequired')
  if (draft.members.length > MAX_STUDIO_MEMBERS) add('members', 'template.lib.validation.membersTooMany', { max: MAX_STUDIO_MEMBERS })
  const memberNames = new Set<string>()
  draft.members.forEach((member, index) => {
    const path = `members.${index}`
    const name = member.name.trim()
    const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '')
    if (name === '') add(`${path}.name`, 'template.lib.validation.memberNameRequired')
    else {
      if (key === 'captain' || name.toLowerCase() === 'captain') add(`${path}.name`, 'template.lib.validation.memberNameReserved', { name })
      const folded = name.toLowerCase()
      if (memberNames.has(folded)) add(`${path}.name`, 'template.lib.validation.memberNameDuplicate', { name })
      memberNames.add(folded)
    }
    tooLong(`${path}.name`, name, STUDIO_LIMITS.provider, 'memberName')
    tooLong(`${path}.role`, member.role, STUDIO_LIMITS.role, 'role')
    tooLong(`${path}.executionPrompt`, member.executionPrompt, STUDIO_LIMITS.executionPrompt, 'executionPrompt')
    tooLong(`${path}.reasoningEffort`, member.reasoningEffort, STUDIO_LIMITS.reasoningEffort, 'reasoningEffort')
    tooLong(`${path}.toolPolicy`, member.toolPolicy, STUDIO_LIMITS.toolPolicy, 'toolPolicy')
    tooLong(`${path}.provider`, member.provider, STUDIO_LIMITS.provider, 'provider')
    tooLong(`${path}.model`, member.model, STUDIO_LIMITS.model, 'model')
    tooLong(`${path}.fallback.provider`, member.fallbackProvider, STUDIO_LIMITS.provider, 'provider')
    tooLong(`${path}.fallback.model`, member.fallbackModel, STUDIO_LIMITS.model, 'model')
    if ((member.provider.trim() === '') !== (member.model.trim() === '')) {
      const missing = member.provider.trim() === '' ? 'provider' : 'model'
      add(`${path}.${missing}`, 'template.lib.validation.pairRequired', { field: t(fieldName(missing)) })
    }
    if ((member.fallbackProvider.trim() === '') !== (member.fallbackModel.trim() === '')) {
      const missing = member.fallbackProvider.trim() === '' ? 'provider' : 'model'
      add(`${path}.fallback.${missing}`, 'template.lib.validation.pairRequired', { field: t(fieldName('fallback')) })
    }
  })
  reviewPolicyCheck(draft, add, t)
  if (draft.taskPlanning === 'seed') {
    const ids = new Set<string>()
    draft.tasks.forEach((task, index) => {
      const path = `tasks.${index}`
      const id = task.id.trim()
      if (id === '') add(`${path}.id`, 'template.lib.validation.taskIdRequired')
      else if (ids.has(id)) add(`${path}.id`, 'template.lib.validation.taskIdDuplicate', { id })
      else ids.add(id)
    })
    draft.tasks.forEach((task, index) => {
      const path = `tasks.${index}`
      const id = task.id.trim() || `#${index + 1}`
      if (task.subject.trim() === '') add(`${path}.subject`, 'template.lib.validation.taskSubjectRequired', { id })
      else tooLong(`${path}.subject`, task.subject, STUDIO_LIMITS.taskSubject, 'taskSubject')
      const assignee = task.assignee.trim()
      if (assignee === '') add(`${path}.assignee`, 'template.lib.validation.taskAssigneeRequired', { id })
      else if (!memberNames.has(assignee.toLowerCase())) add(`${path}.assignee`, 'template.lib.validation.taskAssigneeUnknown', { id, name: assignee })
      const deps = splitTokenList(task.dependencies)
      for (const dep of deps) {
        if (dep === id && task.id.trim() !== '') add(`${path}.dependencies`, 'template.lib.validation.taskDependencySelf', { id })
        else if (!ids.has(dep)) add(`${path}.dependencies`, 'template.lib.validation.taskDependencyUnknown', { id, dep })
      }
      if (!(STORED_TASK_KINDS as readonly string[]).includes(task.kind)) add(`${path}.kind`, 'template.lib.validation.taskKindInvalid', { id })
      if (task.round.trim() !== '' && Number.isNaN(posixNumber(task.round))) add(`${path}.round`, 'template.lib.validation.taskRoundInvalid', { id })
      const single: readonly [keyof StudioTask, string, string, number][] = [
        ['description', 'taskDescription', 'taskDescription', STUDIO_LIMITS.taskText],
        ['objective', 'objective', 'objective', STUDIO_LIMITS.goal],
        ['acceptance', 'acceptance', 'acceptance', STUDIO_LIMITS.taskText],
        ['verify', 'verify', 'verify', STUDIO_LIMITS.taskText],
        ['coverageOf', 'coverageOf', 'coverageOf', STUDIO_LIMITS.taskText],
        ['reviewedTaskId', 'reviewedTaskId', 'other', STUDIO_LIMITS.provider],
        ['sourceTaskId', 'sourceTaskId', 'other', STUDIO_LIMITS.provider],
      ]
      for (const [key, field, label, max] of single) tooLong(`${path}.${key}`, String(task[key]), max, label)
      const lists: readonly [keyof StudioTask, string, number, number][] = [
        ['inScope', 'inScope', STUDIO_LIMITS.listItems, STUDIO_LIMITS.listItem],
        ['outOfScope', 'outOfScope', STUDIO_LIMITS.listItems, STUDIO_LIMITS.listItem],
        ['deliverables', 'deliverables', STUDIO_LIMITS.listItems, STUDIO_LIMITS.listItem],
        ['nonGoals', 'nonGoals', STUDIO_LIMITS.listItems, STUDIO_LIMITS.listItem],
        ['sourceFindingIds', 'sourceFindingIds', STUDIO_LIMITS.listItems, STUDIO_LIMITS.findingId],
      ]
      for (const [key, field, maxItems, maxItem] of lists) {
        const items = key === 'sourceFindingIds' ? splitTokenList(String(task[key])) : splitLineList(String(task[key]))
        if (items.length > maxItems) add(`${path}.${key}`, 'template.lib.validation.listTooMany', { field: t(fieldName(field)), max: maxItems })
        if (items.some((item) => item.length > maxItem)) add(`${path}.${key}`, 'template.lib.validation.listItemTooLong', { field: t(fieldName(field)), max: maxItem })
      }
    })
  }
  return issues
}

function reviewPolicyCheck(draft: StudioDraft, add: (path: string, key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => void, t: AgentTeamsTranslate): void {
  const policy = draft.reviewPolicy
  const values: Record<string, number | undefined> = {}
  let invalid = false
  for (const key of ['requirementsMinRounds', 'requirementsMaxRounds', 'codeMaxRounds', 'maxRepairAttempts'] as const) {
    const raw = policy[key].trim()
    if (raw === '') continue
    const parsed = posixNumber(raw)
    if (parsed === undefined || Number.isNaN(parsed)) { invalid = true; break }
    values[key] = parsed
  }
  if (invalid) { add('reviewPolicy', 'template.lib.validation.reviewNumberInvalid'); return }
  const min = values.requirementsMinRounds
  const max = values.requirementsMaxRounds
  if (min !== undefined && max !== undefined && min > max) add('reviewPolicy.requirementsMaxRounds', 'template.lib.validation.reviewMinMax')
  const reviewers = splitTokenList(policy.requiredReviewers)
  if (reviewers.length > STUDIO_LIMITS.listItems) add('reviewPolicy.requiredReviewers', 'template.lib.validation.listTooMany', { field: t('template.lib.field.requiredReviewers'), max: STUDIO_LIMITS.listItems })
  if (reviewers.some((name) => name.length > STUDIO_LIMITS.provider)) add('reviewPolicy.requiredReviewers', 'template.lib.validation.listItemTooLong', { field: t('template.lib.field.requiredReviewers'), max: STUDIO_LIMITS.provider })
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

/** Merge a saved template while keeping the server's built-in order and sorting only custom templates by name. */
export function mergeStoredTemplate(list: readonly StoredTemplateView[], saved: StoredTemplateView): StoredTemplateView[] {
  const existingIndex = list.findIndex((item) => item.id === saved.id)
  if (existingIndex >= 0) {
    const next = [...list]
    next[existingIndex] = saved
    return next
  }
  const next = [...list]
  if (saved.builtin) return [saved, ...next]
  const insertAt = next.findIndex((item) => !item.builtin && item.name.localeCompare(saved.name) > 0)
  if (insertAt < 0) next.push(saved)
  else next.splice(insertAt, 0, saved)
  return next
}

/** Case-insensitive search over the reusable template fields. */
export function storedTemplateMatches(view: StoredTemplateView, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  const def = view.definition
  const haystack = [
    view.name, view.id, def.goal, def.description, def.protocol,
    ...def.members.flatMap((member) => [member.name, member.role, member.executionPrompt]),
    ...def.tasks.flatMap((task) => [task.id, task.subject, task.assignee]),
  ].filter((part): part is string => typeof part === 'string')
  return haystack.some((part) => part.toLowerCase().includes(needle))
}

/** Plain calendar date shown next to a template's version. */
export function templateDateLabel(view: StoredTemplateView): string {
  const raw = view.updatedAt ?? view.createdAt
  if (raw === undefined) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

/** Localized, honest error text for any template request failure. */
export function templateErrorMessage(error: unknown, t: AgentTeamsTranslate): string {
  if (!(error instanceof TemplateRequestError)) {
    return t('template.lib.error.network')
  }
  switch (error.code) {
    case 'invalid':
    case 'invalid_body':
      return error.message !== '' ? `${t('template.lib.error.invalid')} ${error.message}` : t('template.lib.error.invalid')
    case 'immutable': return t('template.lib.error.immutable')
    case 'not_found': return t('template.lib.error.notFound')
    case 'conflict': return t('template.lib.error.conflict')
    case 'limit': return t('template.lib.error.limit')
    case 'captain_unavailable': return t('template.lib.error.captain')
    case 'busy': return t('template.lib.error.busy')
    case 'io': return t('template.lib.error.io')
    case 'approval_required': return t('template.lib.error.approval')
    case 'network': return t('template.lib.error.network')
    case 'invalid_response': return t('template.lib.error.invalidResponse')
    default:
      return error.message !== '' ? t('template.lib.error.detail', { detail: error.message }) : t('template.lib.error.unknown')
  }
}

/**
 * Build the composer draft for a saved template. The text is only suggestions
 * for the captain and always keeps the approval-required guardrail; it never
 * contains an executable backend tool call.
 */
export function buildLibraryComposerText(view: StoredTemplateView, t: AgentTeamsTranslate): string {
  const def = view.definition
  const lines: string[] = [
    `/agent-teams ${def.goal.trim()}`,
    '',
    t('template.composer.intro'),
    '',
    t('template.lib.composer.basis', { name: view.name, id: view.id, version: view.version }),
    '',
    t(def.members.length === 1 ? 'template.composer.roster.one' : 'template.composer.roster', { count: def.members.length }),
  ]
  def.members.forEach((member, index) => {
    let line = `${index + 1}. ${member.name}`
    const role = member.role?.trim() ?? ''
    if (role !== '' && role !== member.name) line += ` — ${role}`
    const prompt = member.executionPrompt?.trim() ?? ''
    if (prompt !== '') line += `: ${prompt}`
    lines.push(line)
  })
  const protocol = def.protocol?.trim() ?? ''
  if (protocol !== '') lines.push('', t('template.lib.composer.protocol'), protocol)
  const execution = def.executionPrompt?.trim() ?? ''
  if (execution !== '') lines.push('', t('template.lib.composer.execution'), execution)
  if (def.taskPlanning === 'seed' && def.tasks.length > 0) {
    lines.push('', t('template.lib.composer.tasks'))
    for (const task of def.tasks) {
      let line = `- [${task.id}] ${task.subject} → ${task.assignee}`
      const deps = task.dependencies ?? []
      if (deps.length > 0) line += ` (${t('template.lib.composer.deps', { deps: deps.join(', ') })})`
      lines.push(line)
    }
  }
  lines.push('', t('template.composer.guardrail'))
  return lines.join('\n')
}
