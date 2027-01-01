/**
 * Durable control-center state for one team: redacted message threads with
 * ordered per-recipient mailbox deliveries, explicit instruction revisions
 * staged while paused and applied at resume, derived approval/completion/
 * stall notifications, and idempotency receipts. All mutations serialize on
 * the same process-local team lock used by runtime control.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteText, appendMailbox, createMessage, effectiveRuntimeControl, markMailboxDelivered, readMailbox, readTeam, withTeamLock } from './state.ts'
import { TERMINAL_TASK_STATUSES, type TaskRevision, type TeamMember, type TeamMessage, type TeamState, type TeamTask } from './types.ts'
import { isMemberSupervisionPaused } from './human-supervision.ts'

export const CONTROL_CENTER_SCHEMA = 'agent-teams-control-center'
export const CONTROL_CENTER_VERSION = 1
export const CONTROL_CENTER_STORE_FILE = 'control-center.json'
export const MAX_THREADS = 200
export const MAX_THREAD_MESSAGES = 1000
export const MAX_NOTIFICATIONS = 500
export const MAX_CONTROL_CENTER_RECEIPTS = 200
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const MAX_THREAD_PARTICIPANTS = 32
const MAX_CONTENT = 16_000
const MAX_INSTRUCTION = 20_000

export class ControlCenterError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ControlCenterError'
    this.status = status
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export type ControlCenterTargetKind = 'member' | 'task'
export interface ControlCenterTarget { readonly kind: ControlCenterTargetKind; readonly id: string }
export interface ThreadDelivery {
  readonly recipient: string
  readonly mailboxMessageId: string
  state: 'queued' | 'delivered'
  queuedAt: number
  deliveredAt?: number
}
export interface ControlThreadMessage {
  readonly id: string
  readonly threadId: string
  readonly rootId: string
  readonly replyTo: string | null
  readonly sequence: number
  readonly from: string
  readonly content: string
  readonly createdAt: number
  deliveries: ThreadDelivery[]
}
export interface ThreadReadState { lastReadSequence: number; lastReadAt?: number }
export interface ControlThread {
  readonly id: string
  readonly rootId: string
  readonly title: string
  readonly createdBy: string
  readonly participants: string[]
  readonly createdAt: number
  updatedAt: number
  revision: number
  nextSequence: number
  messages: ControlThreadMessage[]
  reads: Record<string, ThreadReadState>
}
export interface InstructionRevision {
  readonly revision: number
  readonly target: ControlCenterTarget
  /** Value before this staged revision in the revision chain. */
  readonly previous: string | null
  readonly next: string
  readonly reason: string
  readonly editedBy: string
  readonly editedAt: number
  status: 'pending' | 'applying' | 'applied' | 'rejected'
  appliedAt?: number
  appliedEpoch?: number
  appliedBy?: string
  rejectionReason?: string
  readonly requestId?: string
}
export interface InstructionRecord {
  readonly target: ControlCenterTarget
  revisions: InstructionRevision[]
}
export type ControlNotificationType = 'task_completed' | 'member_stalled' | 'approval_required'
export interface ControlNotification {
  readonly id: string
  readonly type: ControlNotificationType
  readonly entityId: string
  readonly title: string
  readonly summary: string
  readonly createdAt: number
  readonly dedupKey: string
  readAt?: number
}
export type ControlCenterReceiptAction = 'thread_create' | 'thread_reply' | 'instruction_edit'
export interface ControlCenterReceipt {
  readonly requestId: string
  readonly action: ControlCenterReceiptAction
  readonly fingerprint: string
  readonly createdAt: number
  response: unknown
}
export interface ControlCenterStore {
  readonly schema: typeof CONTROL_CENTER_SCHEMA
  readonly version: typeof CONTROL_CENTER_VERSION
  readonly teamId: string
  revision: number
  threads: Record<string, ControlThread>
  threadOrder: string[]
  instructions: Record<string, InstructionRecord>
  notifications: ControlNotification[]
  receipts: ControlCenterReceipt[]
  /** Durable outbox: accepted in the store, not yet known to be appended to mailboxes. */
  outbox?: Record<string, TeamMessage>
}

export interface ControlCenterDeps {
  readonly now?: () => number
  /** Age after which a member-reported error on an open task counts as stalled. */
  readonly stalledAfterMs?: number
  /** Optional best-effort live delivery after the durable mailbox append. */
  readonly deliverMailbox?: (input: { readonly teamId: string; readonly recipient: string; readonly message: TeamMessage }) => Promise<boolean>
  readonly isMemberLive?: (teamId: string, memberName: string) => boolean | Promise<boolean>
  readonly onAudit?: (event: { readonly action: string; readonly teamId: string; readonly actor: string; readonly metadata: Record<string, unknown> }) => void
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}=*/gi, '$1[REDACTED]'],
  [/\b(api[_-]?key|token|secret|password|passwd|authorization|credential|access[_-]?key|private[_-]?key)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]'],
]

/** Remove credentials from free text before it is stored or shown in a feed. */
export function redactControlText(value: string): string {
  let output = value
  for (const [pattern, replacement] of SECRET_PATTERNS) output = output.replace(pattern, replacement)
  return output
}

function normalizeRequestId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw new ControlCenterError(400, 'invalid_request', 'requestId must be a non-empty string of at most 128 characters matching [A-Za-z0-9][A-Za-z0-9_.:-]*')
  }
  return value
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) result[key] = stable(item)
    }
    return result
  }
  return value
}
function fingerprint(action: string, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify({ action, payload: stable(payload) })).digest('hex')
}
function normalizeText(value: unknown, field: string, max: number, required: boolean): string {
  if (typeof value !== 'string') {
    if (!required && value === undefined) return ''
    throw new ControlCenterError(400, 'invalid_request', field + ' must be a string')
  }
  const text = value.trim()
  if (required && text.length === 0) throw new ControlCenterError(400, 'invalid_request', field + ' must not be empty')
  if (text.length > max) throw new ControlCenterError(400, 'invalid_request', field + ' exceeds ' + String(max) + ' characters')
  if (text.includes('\u0000')) throw new ControlCenterError(400, 'invalid_request', field + ' contains a forbidden control character')
  return text
}
function normalizeTargetId(value: unknown): string {
  if (typeof value !== 'string' || !TARGET_ID.test(value.trim())) throw new ControlCenterError(400, 'invalid_request', 'target id is invalid')
  return value.trim()
}
function emptyStore(teamId: string): ControlCenterStore {
  return { schema: CONTROL_CENTER_SCHEMA, version: CONTROL_CENTER_VERSION, teamId, revision: 0, threads: {}, threadOrder: [], instructions: {}, notifications: [], receipts: [], outbox: {} }
}
function targetKey(target: ControlCenterTarget): string { return target.kind + ':' + target.id }
function isTerminalTask(task: TeamTask): boolean { return TERMINAL_TASK_STATUSES.includes(task.status) }
function isActiveMember(member: TeamMember): boolean { return member.status !== 'removed' }

export class ControlCenter {
  readonly stateRoot: string
  readonly teamId: string
  private readonly deps: ControlCenterDeps
  constructor(stateRoot: string, teamId: string, deps: ControlCenterDeps = {}) {
    this.stateRoot = stateRoot
    this.teamId = teamId
    this.deps = deps
  }
  private now(): number { return this.deps.now?.() ?? Date.now() }
  private lock<T>(fn: () => Promise<T>): Promise<T> { return withTeamLock('team:' + this.stateRoot + ':' + this.teamId, fn) }
  private file(): string { return join(this.stateRoot, this.teamId, CONTROL_CENTER_STORE_FILE) }
  private async load(): Promise<ControlCenterStore> {
    let raw: string
    try { raw = await readFile(this.file(), 'utf8') } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') return emptyStore(this.teamId)
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw new ControlCenterError(500, 'control_center_corrupt', 'control-center state is not valid JSON') }
    const store = parsed as Partial<ControlCenterStore> | null
    if (store === null || typeof store !== 'object' || store.schema !== CONTROL_CENTER_SCHEMA || store.version !== CONTROL_CENTER_VERSION || store.teamId !== this.teamId) {
      throw new ControlCenterError(500, 'control_center_corrupt', 'control-center state has an unsupported shape')
    }
    return {
      schema: CONTROL_CENTER_SCHEMA, version: CONTROL_CENTER_VERSION, teamId: this.teamId,
      revision: typeof store.revision === 'number' ? store.revision : 0,
      threads: store.threads ?? {}, threadOrder: Array.isArray(store.threadOrder) ? store.threadOrder : [],
      instructions: store.instructions ?? {}, notifications: Array.isArray(store.notifications) ? store.notifications : [],
      receipts: Array.isArray(store.receipts) ? store.receipts : [],
      outbox: store.outbox !== undefined && typeof store.outbox === 'object' ? store.outbox : {},
    }
  }
  private async save(store: ControlCenterStore): Promise<void> {
    store.revision += 1
    await atomicWriteText(this.file(), JSON.stringify(store, null, 2))
  }
  private async requireTeam(): Promise<TeamState> {
    const team = await readTeam(this.stateRoot, this.teamId)
    if (team === undefined) throw new ControlCenterError(404, 'team_not_found', 'team not found for this caller')
    return team
  }
  private audit(action: string, actor: string, metadata: Record<string, unknown>): void {
    try { this.deps.onAudit?.({ action, teamId: this.teamId, actor, metadata }) } catch { /* audit is best effort; durable state already committed */ }
  }
  private receipt(store: ControlCenterStore, requestId: string | undefined, action: ControlCenterReceiptAction, print: string): { replay?: unknown } {
    if (requestId === undefined) return {}
    const found = store.receipts.find(item => item.requestId === requestId)
    if (found === undefined) return {}
    if (found.action !== action || found.fingerprint !== print) {
      throw new ControlCenterError(409, 'idempotency_conflict', 'requestId "' + requestId + '" was already used for a different ' + action + ' request')
    }
    return { replay: structuredClone(found.response) }
  }
  private recordReceipt(store: ControlCenterStore, requestId: string | undefined, action: ControlCenterReceiptAction, print: string, response: unknown): void {
    if (requestId === undefined) return
    store.receipts = store.receipts.filter(item => item.requestId !== requestId)
    store.receipts.push({ requestId, action, fingerprint: print, createdAt: this.now(), response: structuredClone(response) })
    if (store.receipts.length > MAX_CONTROL_CENTER_RECEIPTS) store.receipts = store.receipts.slice(-MAX_CONTROL_CENTER_RECEIPTS)
  }
  private assertActor(team: TeamState, actor: string): void {
    if (actor === 'user' || actor === 'captain') return
    if (!team.members.some(member => member.name === actor && isActiveMember(member))) {
      throw new ControlCenterError(403, 'actor_not_participant', 'actor is not an active member of this team')
    }
  }

  /** Create a thread and durably append one mailbox record per recipient. */
  async createThread(input: {
    readonly actor: string; readonly participants: readonly string[]; readonly title?: string; readonly content: string;
    readonly requestId?: string; readonly deliver?: boolean;
  }): Promise<Record<string, unknown>> {
    const actor = normalizeText(input.actor, 'actor', 128, true)
    const content = normalizeText(input.content, 'content', MAX_CONTENT, true)
    const title = normalizeText(input.title, 'title', 160, false) || content.split('\n')[0]!.slice(0, 80)
    const requestId = normalizeRequestId(input.requestId)
    if (!Array.isArray(input.participants) || input.participants.length === 0) throw new ControlCenterError(400, 'invalid_request', 'participants must contain at least one recipient')
    if (input.participants.length > MAX_THREAD_PARTICIPANTS) throw new ControlCenterError(400, 'invalid_request', 'too many thread participants')
    const participants: string[] = [actor]
    for (const raw of input.participants) {
      const name = normalizeText(raw, 'participant', 128, true)
      if (!participants.includes(name)) participants.push(name)
    }
    if (participants.length > MAX_THREAD_PARTICIPANTS) throw new ControlCenterError(400, 'invalid_request', 'too many thread participants')
    const print = fingerprint('thread_create', { actor, participants, title, content })
    const prepared = await this.lock(async () => {
      const team = await this.requireTeam()
      this.assertActor(team, actor)
      for (const name of participants) {
        if (name === 'user' || name === 'captain') continue
        if (!team.members.some(member => member.name === name && isActiveMember(member))) throw new ControlCenterError(400, 'invalid_request', 'participant "' + name + '" is not an active member or captain/user')
      }
      const store = await this.load()
      const replay = this.receipt(store, requestId, 'thread_create', print)
      if (replay.replay !== undefined) return { replay: replay.replay }
      if (store.threadOrder.length >= MAX_THREADS) throw new ControlCenterError(409, 'capacity_exceeded', 'thread capacity reached; this control-center store is bounded to ' + String(MAX_THREADS) + ' threads')
      const now = this.now()
      const threadId = 'thr_' + randomUUID()
      const message = createMessage(actor, participants.find(name => name !== actor) ?? actor, content)
      const root: ControlThreadMessage = {
        id: 'msg_' + randomUUID(), threadId, rootId: '', replyTo: null, sequence: 1, from: actor,
        content: redactControlText(content), createdAt: now, deliveries: [],
      }
      ;(root as { rootId: string }).rootId = root.id
      const thread: ControlThread = {
        id: threadId, rootId: root.id, title: redactControlText(title), createdBy: actor, participants,
        createdAt: now, updatedAt: now, revision: 1, nextSequence: 2, messages: [root],
        reads: { [actor]: { lastReadSequence: 1, lastReadAt: now } },
      }
      this.planDeliveries(store, team, thread, root, message, now)
      store.threads[threadId] = thread
      store.threadOrder.push(threadId)
      const response: Record<string, unknown> = { ok: true, thread: this.threadView(store, thread), delivered: false, ...(requestId === undefined ? {} : { requestId }) }
      this.recordReceipt(store, requestId, 'thread_create', print, response)
      await this.save(store)
      return { team, threadId, messageId: root.id }
    })
    if ('replay' in prepared) return { ...(prepared.replay as Record<string, unknown>), replayed: true }
    this.audit('control-thread-created', actor, { threadId: prepared.threadId, messageId: prepared.messageId })
    if (input.deliver !== false) await this.deliverPending(prepared.threadId)
    return this.readThreadResult(prepared.threadId, actor, requestId)
  }

  /** Append a reply to every other thread participant, preserving sequence order. */
  async replyToThread(input: {
    readonly threadId: string; readonly actor: string; readonly content: string; readonly replyTo?: string;
    readonly requestId?: string; readonly deliver?: boolean;
  }): Promise<Record<string, unknown>> {
    const actor = normalizeText(input.actor, 'actor', 128, true)
    const content = normalizeText(input.content, 'content', MAX_CONTENT, true)
    const requestId = normalizeRequestId(input.requestId)
    const threadIdRaw = normalizeText(input.threadId, 'threadId', 128, true)
    const replyToRaw = normalizeText(input.replyTo, 'replyTo', 128, false)
    const print = fingerprint('thread_reply', { threadId: threadIdRaw, actor, content, replyTo: replyToRaw })
    const prepared = await this.lock(async () => {
      const team = await this.requireTeam()
      this.assertActor(team, actor)
      const store = await this.load()
      const replay = this.receipt(store, requestId, 'thread_reply', print)
      if (replay.replay !== undefined) return { replay: replay.replay }
      const thread = store.threads[threadIdRaw]
      if (thread === undefined) throw new ControlCenterError(404, 'thread_not_found', 'thread not found')
      if (!thread.participants.includes(actor)) throw new ControlCenterError(403, 'actor_not_participant', 'only thread participants may reply')
      if (thread.messages.length >= MAX_THREAD_MESSAGES) throw new ControlCenterError(409, 'capacity_exceeded', 'thread message capacity reached')
      const replyTo = replyToRaw === '' ? thread.rootId : replyToRaw
      if (!thread.messages.some(item => item.id === replyTo)) throw new ControlCenterError(400, 'invalid_request', 'replyTo is not a message in this thread')
      const now = this.now()
      const sequence = thread.nextSequence
      thread.nextSequence += 1
      thread.revision += 1
      thread.updatedAt = now
      const mailboxMessage = createMessage(actor, thread.participants.find(name => name !== actor) ?? actor, content)
      const record: ControlThreadMessage = {
        id: 'msg_' + randomUUID(), threadId: thread.id, rootId: thread.rootId, replyTo, sequence, from: actor,
        content: redactControlText(content), createdAt: now, deliveries: [],
      }
      this.planDeliveries(store, team, thread, record, mailboxMessage, now)
      thread.messages.push(record)
      thread.reads[actor] = { lastReadSequence: sequence, lastReadAt: now }
      const response: Record<string, unknown> = { ok: true, thread: this.threadView(store, thread), delivered: false, ...(requestId === undefined ? {} : { requestId }) }
      this.recordReceipt(store, requestId, 'thread_reply', print, response)
      await this.save(store)
      return { team, threadId: thread.id, messageId: record.id, sequence }
    })
    if ('replay' in prepared) return { ...(prepared.replay as Record<string, unknown>), replayed: true }
    this.audit('control-thread-reply', actor, { threadId: prepared.threadId, messageId: prepared.messageId, sequence: prepared.sequence })
    if (input.deliver !== false) await this.deliverPending(prepared.threadId)
    return this.readThreadResult(prepared.threadId, actor, requestId)
  }

  private planDeliveries(store: ControlCenterStore, team: TeamState, thread: ControlThread, record: ControlThreadMessage, mailboxMessage: TeamMessage, now: number): void {
    for (const recipient of thread.participants) {
      if (recipient === record.from || recipient === 'user') continue
      if (recipient !== 'captain') {
        const member = team.members.find(item => item.name === recipient)
        if (member === undefined || !isActiveMember(member)) continue
      }
      const message: TeamMessage = {
        ...mailboxMessage, id: 'mail_' + randomUUID(), from: record.from, to: recipient, content: record.content,
        ts: now, threadId: thread.id, threadRootId: thread.rootId, threadMessageId: record.id, replyTo: record.replyTo ?? undefined,
      }
      store.outbox ??= {}
      store.outbox[message.id] = message
      record.deliveries.push({ recipient, mailboxMessageId: message.id, state: 'queued', queuedAt: now })
    }
  }

  private async deliverPending(threadId: string, onlyMessageId?: string): Promise<void> {
    type Pending = { readonly recipient: string; readonly mailboxMessageId: string; readonly message?: TeamMessage }
    const items: Pending[] = []
    await this.lock(async () => {
      const store = await this.load()
      const thread = store.threads[threadId]
      if (thread === undefined) return
      for (const record of thread.messages) {
        if (onlyMessageId !== undefined && record.id !== onlyMessageId) continue
        for (const delivery of record.deliveries) {
          if (delivery.state !== 'queued') continue
          const inbox = await readMailbox(this.stateRoot, this.teamId, delivery.recipient)
          if (!inbox.some(item => item.id === delivery.mailboxMessageId)) {
            const planned = store.outbox?.[delivery.mailboxMessageId] ?? {
              ...createMessage(record.from, delivery.recipient, record.content), id: delivery.mailboxMessageId, ts: record.createdAt,
              threadId: thread.id, threadRootId: thread.rootId, threadMessageId: record.id, replyTo: record.replyTo ?? undefined,
            }
            await appendMailbox(this.stateRoot, this.teamId, delivery.recipient, planned)
          }
          if (store.outbox !== undefined) delete store.outbox[delivery.mailboxMessageId]
          await this.save(store)
          items.push({ recipient: delivery.recipient, mailboxMessageId: delivery.mailboxMessageId })
        }
      }
    })
    if (items.length === 0 || this.deps.deliverMailbox === undefined) return
    for (const item of items) {
      let delivered = false
      try { delivered = await this.deps.deliverMailbox({ teamId: this.teamId, recipient: item.recipient, message: (await readMailbox(this.stateRoot, this.teamId, item.recipient)).find(row => row.id === item.mailboxMessageId) ?? createMessage('user', item.recipient, '') }) } catch { delivered = false }
      if (!delivered) continue
      await this.lock(async () => {
        const store = await this.load()
        let changed = false
        for (const thread of Object.values(store.threads)) {
          for (const record of thread.messages) {
            for (const delivery of record.deliveries) {
              if (delivery.mailboxMessageId === item.mailboxMessageId && delivery.state === 'queued') {
                delivery.state = 'delivered'
                delivery.deliveredAt = this.now()
                changed = true
              }
            }
          }
        }
        if (changed) { await markMailboxDelivered(this.stateRoot, this.teamId, item.recipient, [item.mailboxMessageId]); await this.save(store) }
      })
    }
  }

  /** Deliver any queued durable records (for example after resume or restart). */
  async flushDeliveries(): Promise<void> {
    const store = await this.load()
    for (const threadId of store.threadOrder) {
      if (store.threads[threadId] !== undefined) await this.deliverPending(threadId)
    }
  }

  private threadView(store: ControlCenterStore, thread: ControlThread): Record<string, unknown> {
    return { ...structuredClone(thread), unread: this.unreadCount(store, thread) }
  }
  private unreadCount(_store: ControlCenterStore, thread: ControlThread): Record<string, number> {
    const result: Record<string, number> = {}
    for (const participant of thread.participants) {
      const last = thread.reads[participant]?.lastReadSequence ?? 0
      result[participant] = thread.messages.filter(item => item.sequence > last && item.from !== participant).length
    }
    return result
  }
  private async readThreadResult(threadId: string, actor: string, requestId?: string): Promise<Record<string, unknown>> {
    const store = await this.load()
    const thread = store.threads[threadId]
    if (thread === undefined) throw new ControlCenterError(404, 'thread_not_found', 'thread not found')
    return { ok: true, thread: this.threadView(store, thread), ...(requestId === undefined ? {} : { requestId }) }
  }
  /** Read threads (redacted, ordered oldest-first) with participant read state. */
  async listThreads(input: { readonly participant?: string; readonly id?: string } = {}): Promise<Record<string, unknown>> {
    const store = await this.lock(() => this.load())
    if (input.id !== undefined) {
      const thread = store.threads[input.id]
      if (thread === undefined) throw new ControlCenterError(404, 'thread_not_found', 'thread not found')
      if (input.participant !== undefined && !thread.participants.includes(input.participant)) throw new ControlCenterError(403, 'actor_not_participant', 'only thread participants may read this thread')
      return { ok: true, thread: this.threadView(store, thread) }
    }
    const threads = store.threadOrder.map(id => store.threads[id]).filter((thread): thread is ControlThread => thread !== undefined && (input.participant === undefined || thread.participants.includes(input.participant))).map(thread => this.threadView(store, thread))
    return { ok: true, revision: store.revision, threads }
  }
  /** Mark everything up to the thread head read for one participant. */
  async markThreadRead(input: { readonly threadId: string; readonly reader: string; readonly upToSequence?: number }): Promise<Record<string, unknown>> {
    const reader = normalizeText(input.reader, 'reader', 128, true)
    return this.lock(async () => {
      const store = await this.load()
      const thread = store.threads[input.threadId]
      if (thread === undefined) throw new ControlCenterError(404, 'thread_not_found', 'thread not found')
      if (!thread.participants.includes(reader)) throw new ControlCenterError(403, 'actor_not_participant', 'only thread participants have read state')
      const head = thread.messages[thread.messages.length - 1]?.sequence ?? 0
      const requested = input.upToSequence
      if (requested !== undefined && (!Number.isInteger(requested) || requested < 0)) throw new ControlCenterError(400, 'invalid_request', 'upToSequence must be a non-negative integer')
      const upTo = Math.min(head, requested ?? head)
      const previous = thread.reads[reader]?.lastReadSequence ?? 0
      if (upTo > previous) {
        thread.reads[reader] = { lastReadSequence: upTo, lastReadAt: this.now() }
        await this.save(store)
        this.audit('control-thread-read', reader, { threadId: thread.id, upToSequence: upTo })
      }
      return { ok: true, thread: this.threadView(store, thread) }
    })
  }

  /** Stage a new executionPrompt or task description; never touches a running or terminal target. */
  async editInstruction(input: {
    readonly target: ControlCenterTarget; readonly instruction: string; readonly reason: string; readonly editedBy: string;
    readonly requestId?: string; readonly expectedTeamRevision?: number;
  }): Promise<Record<string, unknown>> {
    if (input.target === null || typeof input.target !== 'object' || (input.target.kind !== 'member' && input.target.kind !== 'task')) throw new ControlCenterError(400, 'invalid_request', 'target.kind must be member or task')
    const target: ControlCenterTarget = { kind: input.target.kind, id: normalizeTargetId(input.target.id) }
    const instruction = normalizeText(input.instruction, 'instruction', MAX_INSTRUCTION, true)
    const reason = normalizeText(input.reason, 'reason', 500, true)
    const editedBy = normalizeText(input.editedBy, 'editedBy', 128, true)
    const requestId = normalizeRequestId(input.requestId)
    const expected = input.expectedTeamRevision
    if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) throw new ControlCenterError(400, 'invalid_request', 'expectedTeamRevision must be a non-negative integer')
    const print = fingerprint('instruction_edit', { target, instruction, reason, editedBy })
    const response = await this.lock(async () => {
      const team = await this.requireTeam()
      const store = await this.load()
      const replay = this.receipt(store, requestId, 'instruction_edit', print)
      if (replay.replay !== undefined) return replay.replay as Record<string, unknown>
      const control = effectiveRuntimeControl(team)
      if (team.halted === true || team.phase === 'staged') throw new ControlCenterError(409, 'team_not_paused', 'pause a running team before editing member or task instructions', { revision: control.revision })
      if (control.status !== 'paused' && control.status !== 'partial') {
        throw new ControlCenterError(409, control.status === 'pausing' || control.status === 'resuming' ? 'team_transitioning' : 'team_not_paused', control.status === 'pausing' || control.status === 'resuming' ? 'wait for the team transition to settle before editing instructions' : 'pause a running team before editing member or task instructions; a running attempt is never rewritten', { revision: control.revision, status: control.status })
      }
      if (expected !== undefined && expected !== control.revision) throw new ControlCenterError(409, 'revision_conflict', 'team runtime revision changed (expected ' + String(expected) + ', current ' + String(control.revision) + ')', { expectedRevision: expected, currentRevision: control.revision })
      let previous: string | null
      if (target.kind === 'member') {
        if (editedBy !== 'user' && editedBy !== 'captain') throw new ControlCenterError(403, 'forbidden', 'only the owner or captain may edit instructions')
        const member = team.members.find(item => item.name === target.id)
        if (member === undefined || !isActiveMember(member)) throw new ControlCenterError(404, 'target_not_found', 'member "' + target.id + '" not found')
        if (control.status === 'partial' && (control.activeMemberNames ?? []).includes(member.name)) throw new ControlCenterError(409, 'member_still_running', 'member "' + member.name + '" is explicitly active in partial mode; pause it before editing', { revision: control.revision })
        previous = member.executionPrompt ?? null
      } else {
               if (editedBy !== 'user' && editedBy !== 'captain') throw new ControlCenterError(403, 'forbidden', 'only the owner or captain may edit instructions')
        const task = team.tasks.find(item => item.id === target.id)
        if (task === undefined) throw new ControlCenterError(404, 'target_not_found', 'task "' + target.id + '" not found')
        if (isTerminalTask(task)) throw new ControlCenterError(409, 'task_terminal', 'task "' + target.id + '" is ' + task.status + '; a completed or closed result is never rewritten', { status: task.status, revision: control.revision })
        if (task.reassigning === true || (control.status === 'partial' && task.assignee !== undefined && (control.activeMemberNames ?? []).includes(task.assignee) && (task.status === 'claimed' || task.status === 'in_progress'))) throw new ControlCenterError(409, 'task_still_running', 'task "' + target.id + '" belongs to a still-running attempt; pause it before editing', { revision: control.revision })
        previous = task.description ?? null
      }
      const key = targetKey(target)
      const record = store.instructions[key] ?? { target, revisions: [] }
      store.instructions[key] = record
      const lastPending = [...record.revisions].reverse().find(item => item.status === 'pending' || item.status === 'applying')
      const chainPrevious = lastPending?.next ?? previous
      const now = this.now()
      const revision: InstructionRevision = {
        revision: record.revisions.length + 1, target, previous: chainPrevious, next: instruction, reason, editedBy, editedAt: now, status: 'pending',
        ...(requestId === undefined ? {} : { requestId }),
      }
      record.revisions.push(revision)
      const result: Record<string, unknown> = { ok: true, target, revision: structuredClone(revision), teamRuntimeRevision: control.revision, applied: false, ...(requestId === undefined ? {} : { requestId }) }
      this.recordReceipt(store, requestId, 'instruction_edit', print, result)
      await this.save(store)
      return result
    })
    this.audit('control-instruction-edited', editedBy, { target, revision: (response.revision as { revision: number }).revision, applied: false })
    return response
  }

  /**
   * Apply staged revisions to an in-memory team at the resume commit boundary.
   * The caller owns the team lock and must persist the team only after this
   * resolves. Terminal tasks and removed members are rejected, never rewritten.
   */
  async applyPendingInstructions(team: TeamState, input: { readonly epoch: number; readonly by: string; readonly atMs?: number }): Promise<Record<string, unknown>[]> {
    const store = await this.load()
    const revisions: InstructionRevision[] = []
    for (const record of Object.values(store.instructions)) for (const revision of record.revisions) if (revision.status === 'pending' || revision.status === 'applying') revisions.push(revision)
    if (revisions.length === 0) return []
    revisions.sort((a, b) => a.editedAt - b.editedAt || a.revision - b.revision || a.target.kind.localeCompare(b.target.kind) || a.target.id.localeCompare(b.target.id))
    const at = input.atMs ?? this.now()
    // A prior invocation may have saved its 'applying' intent and crashed before
    // the team snapshot was written. The team epoch is the commit marker: once
    // it reached appliedEpoch the atomic team write happened; only the local
    // finalization receipt is missing. Never replay mutations in that case.
    const currentEpoch = effectiveRuntimeControl(team).epoch
    const results: Record<string, unknown>[] = []
    for (const revision of revisions) {
      const alreadyCommitted = revision.status === 'applying' && (revision.appliedEpoch ?? -1) <= currentEpoch
      if (alreadyCommitted) continue
      let rejection: string | undefined
      if (revision.target.kind === 'member') {
        const member = team.members.find(item => item.name === revision.target.id)
        if (member === undefined || !isActiveMember(member)) rejection = 'member_not_available'
        else { member.executionPrompt = revision.next }
      } else {
        const task = team.tasks.find(item => item.id === revision.target.id)
        if (task === undefined) rejection = 'task_not_found'
        else if (isTerminalTask(task)) rejection = 'task_terminal'
        else {
          const previous: TaskRevision = { at, by: input.by, reason: 'control-center instruction revision: ' + revision.reason, fields: ['description'], previous: { description: task.description ?? null } }
          task.revisions = [...(task.revisions ?? []), previous]
          task.description = revision.next
        }
      }
      revision.appliedAt = at
      revision.appliedEpoch = input.epoch
      revision.appliedBy = input.by
      if (rejection === undefined) revision.status = 'applying'
      else { revision.status = 'rejected'; revision.rejectionReason = rejection }
      if (rejection !== undefined && revision.requestId !== undefined) {
        const receipt = store.receipts.find(item => item.requestId === revision.requestId)
        if (receipt !== undefined && receipt.response !== null && typeof receipt.response === 'object') {
          const prior = receipt.response as Record<string, unknown>
          const priorRevision = prior.revision !== null && typeof prior.revision === 'object' ? prior.revision as Record<string, unknown> : {}
          receipt.response = { ...prior, applied: false, rejectionReason: rejection, revision: { ...priorRevision, status: revision.status, appliedAt: at, appliedEpoch: input.epoch, appliedBy: input.by, rejectionReason: rejection } }
        }
      }
      results.push({ target: revision.target, revision: revision.revision, status: revision.status, ...(rejection === undefined ? {} : { rejectionReason: rejection }) })
    }
    // 'applying' is persisted before the team write. Finalize only after that
    // write succeeds; this makes replay idempotent and never rewrites history.
    await this.save(store)
    for (const item of results) if (item['status'] === 'rejected') this.audit('control-instruction-rejected', input.by, item)
    return results
  }

  /** Finalize durable instruction receipts after the resuming team snapshot committed. */
  async finalizePendingInstructions(input: { readonly epoch: number; readonly by: string }): Promise<Record<string, unknown>[]> {
    const store = await this.load()
    const results: Record<string, unknown>[] = []
    for (const record of Object.values(store.instructions)) for (const revision of record.revisions) {
      if (revision.status !== 'applying' || (revision.appliedEpoch ?? Number.MAX_SAFE_INTEGER) > input.epoch) continue
      revision.status = 'applied'
      if (revision.requestId !== undefined) {
        const receipt = store.receipts.find(item => item.requestId === revision.requestId)
        if (receipt !== undefined && receipt.response !== null && typeof receipt.response === 'object') {
          const prior = receipt.response as Record<string, unknown>
          const priorRevision = prior.revision !== null && typeof prior.revision === 'object' ? prior.revision as Record<string, unknown> : {}
          receipt.response = { ...prior, applied: true, revision: { ...priorRevision, status: 'applied', appliedAt: revision.appliedAt, appliedEpoch: revision.appliedEpoch, appliedBy: revision.appliedBy } }
        }
      }
      results.push({ target: revision.target, revision: revision.revision, status: 'applied', appliedEpoch: revision.appliedEpoch })
    }
    if (results.length > 0) {
      await this.save(store)
      for (const item of results) this.audit('control-instruction-applied', input.by, item)
    }
    return results
  }

  /** Instruction history, optionally for one target. */
  async listInstructions(input: { readonly target?: ControlCenterTarget } = {}): Promise<Record<string, unknown>> {
    const store = await this.lock(() => this.load())
    if (input.target !== undefined) {
      const key = targetKey(input.target)
      return { ok: true, target: input.target, revisions: structuredClone(store.instructions[key]?.revisions ?? []) }
    }
    return { ok: true, instructions: Object.values(store.instructions).map(record => ({ target: record.target, revisions: structuredClone(record.revisions) })) }
  }

  /** Derive deduplicated notifications from durable team state; never copies raw errors or secrets. */
  async syncNotifications(input: { readonly stalledAfterMs?: number } = {}): Promise<Record<string, unknown>> {
    return this.lock(async () => {
      const team = await this.requireTeam()
      const store = await this.load()
      const now = this.now()
      const threshold = input.stalledAfterMs ?? this.deps.stalledAfterMs ?? 5 * 60_000
      const control = effectiveRuntimeControl(team)
      const add = (type: ControlNotificationType, entityId: string, dedupKey: string, title: string, summary: string): boolean => {
        if (store.notifications.some(item => item.dedupKey === dedupKey)) return false
        store.notifications.push({ id: 'ntf_' + randomUUID(), type, entityId, title: redactControlText(title), summary: redactControlText(summary), createdAt: now, dedupKey })
        return true
      }
      let changed = false
      if (team.phase === 'staged' && team.planReviewState !== 'awaiting_feedback') {
        changed = add('approval_required', team.id, 'approval:plan:' + team.id + ':' + String(team.approvedAt ?? 0), 'Plan awaiting approval', 'Review the staged plan for team "' + team.name + '" before work starts.') || changed
      }
      for (const task of team.tasks) {
        if (task.status === 'completed') {
          changed = add('task_completed', task.id, 'completed:' + task.id + ':' + String(task.attempt ?? 0) + ':' + String(task.attemptId ?? ''), 'Task completed: ' + task.id, task.subject) || changed
          continue
        }
        if (task.status !== 'claimed' && task.status !== 'in_progress') continue
        if (control.status === 'paused' || control.status === 'pausing' || control.status === 'partial' || team.halted === true) continue
        const member = task.assignee === undefined ? undefined : team.members.find(item => item.name === task.assignee)
        if (task.retryAfter !== undefined && task.retryAfter > now) {
          changed = add('member_stalled', task.id, 'retry:' + task.id + ':' + String(task.retryCount ?? 0), 'Task waiting to retry: ' + task.id, task.subject + ' is waiting for a scheduled retry' + (task.retryCode === undefined ? '.' : ' after ' + redactControlText(task.retryCode) + '.')) || changed
          continue
        }
        if (member !== undefined && isActiveMember(member) && member.lastError !== undefined && member.lastError.trim() !== '' && now - task.updatedAt >= threshold) {
          if (await this.deps.isMemberLive?.(this.teamId, member.name) === true) continue
          changed = add('member_stalled', task.id, 'stalled:' + task.id + ':' + member.name + ':' + String(task.updatedAt), 'Task stalled: ' + task.id, member.name + ' reported a failure on "' + task.subject + '" and the task is not making progress.') || changed
        }
      }
      if (changed) {
        if (store.notifications.length > MAX_NOTIFICATIONS) {
          const read = store.notifications.filter(item => item.readAt !== undefined)
          const unread = store.notifications.filter(item => item.readAt === undefined)
          store.notifications = [...read.slice(Math.max(0, read.length - Math.floor(MAX_NOTIFICATIONS / 5))), ...unread.slice(-Math.ceil(MAX_NOTIFICATIONS * 4 / 5))].slice(-MAX_NOTIFICATIONS)
        }
        await this.save(store)
        this.audit('control-notifications-synced', 'system', { added: true })
      }
      return { ok: true, revision: store.revision, notifications: structuredClone(store.notifications), unread: store.notifications.filter(item => item.readAt === undefined).length }
    })
  }
  async listNotifications(input: { readonly type?: ControlNotificationType; readonly unreadOnly?: boolean } = {}): Promise<Record<string, unknown>> {
    const store = await this.lock(() => this.load())
    const all = store.notifications.filter(item => (input.type === undefined || item.type === input.type) && (input.unreadOnly !== true || item.readAt === undefined))
    return { ok: true, revision: store.revision, notifications: structuredClone([...all].reverse()), unread: store.notifications.filter(item => item.readAt === undefined).length }
  }
  async markNotificationsRead(input: { readonly ids?: readonly string[]; readonly all?: boolean }): Promise<Record<string, unknown>> {
    return this.lock(async () => {
      const store = await this.load()
      const now = this.now()
      let marked = 0
      if (input.all === true) {
        for (const item of store.notifications) if (item.readAt === undefined) { item.readAt = now; marked += 1 }
      } else {
        if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MAX_NOTIFICATIONS) throw new ControlCenterError(400, 'invalid_request', 'ids must be a non-empty array of at most ' + String(MAX_NOTIFICATIONS) + ' notification ids, or set all=true')
        const ids = new Set(input.ids.map(id => normalizeText(id, 'notification id', 128, true)))
        for (const item of store.notifications) if (ids.has(item.id) && item.readAt === undefined) { item.readAt = now; marked += 1 }
      }
      if (marked > 0) { await this.save(store); this.audit('control-notifications-read', 'user', { marked }) }
      return { ok: true, marked, unread: store.notifications.filter(item => item.readAt === undefined).length }
    })
  }
  /** Read-only aggregate for authenticated routes and tool callers. */
  async snapshot(): Promise<Record<string, unknown>> {
    const synced = await this.syncNotifications()
    const store = await this.lock(() => this.load())
    const team = await this.requireTeam()
    const supervision = {
      revision: team.supervision?.revision ?? 0,
      pausedMembers: team.members.filter(member => member.status !== 'removed' && isMemberSupervisionPaused(team, member.name)).map(member => member.name),
      pendingReviews: team.tasks.filter(task => task.humanReview?.required === true && task.humanReview.state === 'pending').map(task => ({ taskId: task.id, assignee: task.assignee ?? null, state: 'pending' as const, revision: task.humanReview?.revision ?? 0 })),
      reworkRequested: team.tasks.filter(task => task.humanReview?.required === true && task.humanReview.state === 'rework_requested').map(task => task.id),
    }
    return {
      ok: true, revision: store.revision, threads: store.threadOrder.map(id => this.threadView(store, store.threads[id]!)).filter(Boolean),
      unreadByParticipant: Object.fromEntries(store.threadOrder.map(id => [id, this.unreadCount(store, store.threads[id]!)])),
      instructions: Object.values(store.instructions).map(record => ({ target: record.target, revisions: structuredClone(record.revisions) })),
      notifications: structuredClone([...store.notifications].reverse()), unreadNotifications: synced.unread,
      supervision,
    }  }
}

