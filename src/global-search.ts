/**
 * Bounded, read-only global search over durable AgentTeams records:
 * live/archived/trashed teams, tasks, mailbox messages and recorded errors.
 * This is a literal, case-insensitive substring search (not semantic search).
 * Output snippets are redacted, control characters collapsed and length bounded.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { locateLifecycleTeam, type LifecycleState } from './team-lifecycle.ts'
import { sanitizeKey } from './state.ts'
import { redactTraceString } from './trace-store.ts'

export type GlobalSearchType = 'team' | 'task' | 'message' | 'error'
export const GLOBAL_SEARCH_TYPES: readonly GlobalSearchType[] = ['team', 'task', 'message', 'error']
export const GLOBAL_SEARCH_LIMITS = Object.freeze({
  maxQueryChars: 200, maxLimit: 50, defaultLimit: 20, maxOffset: 10000,
  maxTeams: 500, maxTasksPerTeam: 1000, maxMembersPerTeam: 500,
  maxInboxFilesPerTeam: 256, maxMessagesPerTeam: 2000, maxMessageBytesPerTeam: 4 * 1024 * 1024,
  maxFieldChars: 65536, maxMatches: 500, maxSnippetChars: 240, maxTitleChars: 160,
})
const RESERVED = new Set(['archive', 'traces', 'worktrees', 'insights', 'security-secrets', 'trash', 'purging'])

export class GlobalSearchError extends Error {
  readonly code: 'invalid_request'
  readonly status: 400
  constructor(message: string) { super(message); this.name = 'GlobalSearchError'; this.code = 'invalid_request'; this.status = 400 }
}
export interface GlobalSearchOptions {
  types?: readonly GlobalSearchType[]
  teamId?: string
  limit?: number
  offset?: number
  /** When set, only teams whose durable captainSessionId equals this session are searched. */
  ownerSessionId?: string
}
export interface GlobalSearchItem {
  type: GlobalSearchType
  teamId: string
  teamName: string
  lifecycleState: LifecycleState
  id: string
  title: string
  snippet: string
  score: number
  matchedIn: string[]
  at?: number
  taskId?: string
  from?: string
  to?: string
}
export interface GlobalSearchResult {
  ok: true
  query: { q: string; types: GlobalSearchType[]; teamId?: string; limit: number; offset: number; ownerScoped: boolean; literalCaseInsensitive: true }
  totalMatched: number
  count: number
  hasMore: boolean
  truncated: boolean
  items: GlobalSearchItem[]
  diagnostics: {
    teamsScanned: number; teamsTruncated: boolean; tasksScanned: number; tasksTruncated: boolean
    messagesScanned: number; messagesTruncated: boolean; errorsScanned: number
    malformedRecords: number; fieldsTruncated: number; warnings: string[]
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function asString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }
function asNumber(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function cleanText(value: string): string {
  return redactTraceString(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
}
function truncateText(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false }
  return { text: value.slice(0, max - 1).trimEnd() + '\u2026', truncated: true }
}
function snippetOf(text: string, needle: string): string {
  const index = text.toLowerCase().indexOf(needle)
  const max = GLOBAL_SEARCH_LIMITS.maxSnippetChars
  if (text.length <= max) return text
  const start = Math.max(0, Math.min(index < 0 ? 0 : index - Math.floor(max / 3), Math.max(0, text.length - max)))
  const end = Math.min(text.length, start + max)
  return (start > 0 ? '\u2026' : '') + text.slice(start, end).trim() + (end < text.length ? '\u2026' : '')
}
function scoreOf(field: string, raw: string, needle: string, base: number): number {
  const lower = raw.toLowerCase()
  if (lower === needle) return base + 100
  if (lower.startsWith(needle)) return base + 70
  if (field === 'id' && lower.includes(needle)) return base + 45
  return base + 30
}

interface Candidate { type: GlobalSearchType; field: string; raw: string; title: string }
function matchCandidate(candidate: BaseCandidate, needle: string): { matched: boolean; score: number; snippet: string } {
  if (candidate.raw === '') return { matched: false, score: 0, snippet: '' }
  const clean = cleanText(candidate.raw)
  if (!clean.toLowerCase().includes(needle)) return { matched: false, score: 0, snippet: '' }
  return { matched: true, score: scoreOf(candidate.field, candidate.raw.trim(), needle, candidate.base), snippet: snippetOf(clean, needle) }
}
// Candidate carries its base score separately to keep the field list declarative.
interface BaseCandidate extends Candidate { base: number }
function makeCandidate(type: GlobalSearchType, field: string, raw: unknown, title: string, base: number, diagnostics: GlobalSearchResult['diagnostics']): BaseCandidate | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const bounded = truncateText(raw, GLOBAL_SEARCH_LIMITS.maxFieldChars)
  if (bounded.truncated) diagnostics.fieldsTruncated += 1
  return { type, field, raw: bounded.text, title: truncateText(cleanText(title), GLOBAL_SEARCH_LIMITS.maxTitleChars).text, base }
}

interface LocatedTeam { id: string; state: LifecycleState; dir: string; canonicalRoot: string; team: Record<string, unknown> }
async function discover(stateRoot: string, diagnostics: GlobalSearchResult['diagnostics']): Promise<LocatedTeam[]> {
  const root = resolve(stateRoot)
  const result: LocatedTeam[] = []
  const seen = new Set<string>()
  let truncated = false
  const containers: Array<{ state: LifecycleState; dir: string }> = [
    { state: 'live', dir: root }, { state: 'archived', dir: join(root, 'archive') }, { state: 'trash', dir: join(root, '.lifecycle', 'trash') },
  ]
  for (const container of containers) {
    let entries
    try { entries = await readdir(container.dir, { withFileTypes: true }) } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      diagnostics.warnings.push('could not list ' + container.state + ' teams')
      continue
    }
    const ids = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.') && sanitizeKey(entry.name) === entry.name && !RESERVED.has(entry.name)).map(entry => entry.name).sort()
    for (const id of ids) {
      if (result.length >= GLOBAL_SEARCH_LIMITS.maxTeams) { truncated = true; break }
      if (seen.has(id)) continue
      let located
      try { located = await locateLifecycleTeam(root, id) } catch { diagnostics.warnings.push('skipped an unsafe or unreadable team record'); continue }
      if (located === undefined || located.state !== container.state) continue
      if (resolve(located.dir) !== resolve(join(container.dir, id))) continue
      seen.add(id); result.push({ id, state: located.state, dir: located.dir, canonicalRoot: located.canonicalRoot, team: located.team as unknown as Record<string, unknown> })
    }
  }
  diagnostics.teamsTruncated = truncated
  return result
}

interface InboxScan { texts: Array<{ fileName: string; lineNumber: number; raw: string }>; truncated: boolean; scanned: number; malformed: number; warnings: string[] }
async function readInboxTexts(team: LocatedTeam): Promise<InboxScan> {
  const result: InboxScan = { texts: [], truncated: false, scanned: 0, malformed: 0, warnings: [] }
  let realRoot: string
  try { realRoot = await realpath(team.dir) } catch { result.warnings.push('team directory became unreadable'); return result }
  let inboxReal: string
  try { inboxReal = await realpath(join(team.dir, 'inbox')) } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return result
    result.warnings.push('team inbox is unreadable'); return result
  }
  if (!inboxReal.startsWith(realRoot + sep)) { result.warnings.push('skipped inbox resolving outside the team directory'); return result }
  let entries
  try { entries = await readdir(inboxReal, { withFileTypes: true }) } catch { result.warnings.push('team inbox is unreadable'); return result }
  const files = entries.filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.jsonl')).map(entry => entry.name).sort()
  if (files.length > GLOBAL_SEARCH_LIMITS.maxInboxFilesPerTeam) result.truncated = true
  let bytes = 0
  for (const fileName of files.slice(0, GLOBAL_SEARCH_LIMITS.maxInboxFilesPerTeam)) {
    const filePath = join(inboxReal, fileName)
    let info
    try { info = await stat(filePath) } catch { result.warnings.push('skipped an unreadable inbox file'); continue }
    if (!info.isFile()) continue
    if (bytes + info.size > GLOBAL_SEARCH_LIMITS.maxMessageBytesPerTeam) { result.truncated = true; break }
    let raw: string
    try { raw = await readFile(filePath, 'utf8') } catch { result.warnings.push('skipped an unreadable inbox file'); continue }
    bytes += info.size
    let lineNumber = 0
    for (const line of raw.split('\n')) {
      lineNumber += 1
      if (line.trim() === '') continue
      if (result.texts.length >= GLOBAL_SEARCH_LIMITS.maxMessagesPerTeam) { result.truncated = true; break }
      result.texts.push({ fileName, lineNumber, raw: line.replace(/^\uFEFF/, '') })
    }
    if (result.truncated) break
  }
  return result
}

/** List recorded team ids across live, archived and trashed state (bounded, read-only). */
export async function listRecordedTeamIds(stateRoot: string): Promise<{ teamIds: string[]; truncated: boolean; warnings: string[] }> {
  const diagnostics: GlobalSearchResult['diagnostics'] = { teamsScanned: 0, teamsTruncated: false, tasksScanned: 0, tasksTruncated: false, messagesScanned: 0, messagesTruncated: false, errorsScanned: 0, malformedRecords: 0, fieldsTruncated: 0, warnings: [] }
  const teams = await discover(resolve(stateRoot), diagnostics)
  return { teamIds: teams.map(team => team.id), truncated: diagnostics.teamsTruncated, warnings: diagnostics.warnings }
}

/** Search durable records in one workspace state root. Never writes to disk. */
export async function globalSearch(stateRoot: string, rawQuery: string, options: GlobalSearchOptions = {}): Promise<GlobalSearchResult> {
  if (typeof rawQuery !== 'string') throw new GlobalSearchError('q must be a string')
  const q = rawQuery.trim()
  if (q.length === 0) throw new GlobalSearchError('q is required')
  if (Array.from(q).length > GLOBAL_SEARCH_LIMITS.maxQueryChars) throw new GlobalSearchError('q must be at most ' + GLOBAL_SEARCH_LIMITS.maxQueryChars + ' characters')
  if (/[\u0000-\u001f\u007f-\u009f]/.test(q)) throw new GlobalSearchError('q must not contain control characters')
  const needle = q.toLowerCase()
  const types = [...new Set(options.types ?? GLOBAL_SEARCH_TYPES)]
  if (types.length === 0 || types.some(type => !GLOBAL_SEARCH_TYPES.includes(type))) throw new GlobalSearchError('types must contain one or more of ' + GLOBAL_SEARCH_TYPES.join(', '))
  const limit = options.limit ?? GLOBAL_SEARCH_LIMITS.defaultLimit
  const offset = options.offset ?? 0
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > GLOBAL_SEARCH_LIMITS.maxLimit) throw new GlobalSearchError('limit must be an integer from 1 to ' + GLOBAL_SEARCH_LIMITS.maxLimit)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > GLOBAL_SEARCH_LIMITS.maxOffset) throw new GlobalSearchError('offset must be an integer from 0 to ' + GLOBAL_SEARCH_LIMITS.maxOffset)
  if (options.teamId !== undefined && (typeof options.teamId !== 'string' || options.teamId.length === 0 || options.teamId.length > 80 || sanitizeKey(options.teamId) !== options.teamId || RESERVED.has(options.teamId))) throw new GlobalSearchError('teamId is not a valid team identifier')
  const diagnostics: GlobalSearchResult['diagnostics'] = { teamsScanned: 0, teamsTruncated: false, tasksScanned: 0, tasksTruncated: false, messagesScanned: 0, messagesTruncated: false, errorsScanned: 0, malformedRecords: 0, fieldsTruncated: 0, warnings: [] }
  const root = resolve(stateRoot)
  let teams: LocatedTeam[]
  if (options.teamId !== undefined) {
    let located
    try { located = await locateLifecycleTeam(root, options.teamId) } catch { diagnostics.warnings.push('the requested team record is unsafe or unreadable'); located = undefined }
    teams = located === undefined ? [] : [{ id: options.teamId, state: located.state, dir: located.dir, canonicalRoot: located.canonicalRoot, team: located.team as unknown as Record<string, unknown> }]
  } else teams = await discover(root, diagnostics)
  const matches: Array<Omit<GlobalSearchItem, 'snippet'> & { snippet: string; sort: string }> = []
  let matchesTruncated = false
  const pushMatch = (type: GlobalSearchType, team: LocatedTeam, id: string, title: string, base: BaseCandidate, score: number, snippet: string, extra: Partial<GlobalSearchItem> = {}): void => {
    if (matches.length >= GLOBAL_SEARCH_LIMITS.maxMatches) { matchesTruncated = true; return }
    matches.push({ type, teamId: team.id, teamName: title, lifecycleState: team.state, id, title: base.title, snippet, score, matchedIn: [base.field], ...extra, sort: team.id + '\u0000' + id })
  }
  const allowed = new Set(types)
  for (const team of teams) {
    if (options.ownerSessionId !== undefined && team.team['captainSessionId'] !== options.ownerSessionId) continue
    diagnostics.teamsScanned += 1
    const teamName = asString(team.team['name']) ?? team.id
    if (allowed.has('team')) {
      const fields: BaseCandidate[] = []
      for (const [field, raw, base] of [['name', team.team['name'], 50], ['id', team.id, 45], ['description', team.team['description'], 20], ['profile', isRecord(team.team['profile']) ? team.team['profile']['name'] : undefined, 10]] as const) {
        const candidate = makeCandidate('team', field as string, raw, teamName, base as number, diagnostics)
        if (candidate !== undefined) fields.push(candidate)
      }
      const hits = fields.map(candidate => ({ candidate, ...matchCandidate(candidate, needle) })).filter(hit => hit.matched)
      if (hits.length > 0) {
        hits.sort((a, b) => b.score - a.score || a.candidate.field.localeCompare(b.candidate.field))
        const best = hits[0]!
        if (best !== undefined) pushMatch('team', team, team.id, teamName, best.candidate, best.score, best.snippet, { matchedIn: hits.map(hit => hit.candidate.field) })
      }
    }
    if (allowed.has('task')) {
      const rawTasks = Array.isArray(team.team['tasks']) ? team.team['tasks'] : []
      if (rawTasks.length > GLOBAL_SEARCH_LIMITS.maxTasksPerTeam) diagnostics.tasksTruncated = true
      for (const rawTask of rawTasks.slice(0, GLOBAL_SEARCH_LIMITS.maxTasksPerTeam)) {
        if (!isRecord(rawTask)) continue
        diagnostics.tasksScanned += 1
        const taskId = asString(rawTask['id']) ?? '(unknown)'
        const subject = asString(rawTask['subject']) ?? taskId
        const fields: BaseCandidate[] = []
        for (const [field, raw, base] of [['subject', rawTask['subject'], 50], ['id', rawTask['id'], 45], ['description', rawTask['description'], 25], ['output', rawTask['output'], 15]] as const) {
          const candidate = makeCandidate('task', field as string, raw, subject, base as number, diagnostics)
          if (candidate !== undefined) fields.push(candidate)
        }
        const hits = fields.map(candidate => ({ candidate, ...matchCandidate(candidate, needle) })).filter(hit => hit.matched)
        if (hits.length > 0) {
          hits.sort((a, b) => b.score - a.score || a.candidate.field.localeCompare(b.candidate.field))
          const best = hits[0]!
          if (best !== undefined) pushMatch('task', team, taskId, teamName, best.candidate, best.score, best.snippet, { matchedIn: hits.map(hit => hit.candidate.field), ...(asNumber(rawTask['updatedAt']) !== undefined ? { at: asNumber(rawTask['updatedAt']) } : {}), taskId })
        }
      }
    }
    if (allowed.has('message')) {
      const inbox = await readInboxTexts(team)
      diagnostics.messagesTruncated = diagnostics.messagesTruncated || inbox.truncated
      diagnostics.malformedRecords += inbox.malformed
      diagnostics.warnings.push(...inbox.warnings)
      for (const entry of inbox.texts) {
        let value: unknown
        try { value = JSON.parse(entry.raw) } catch { diagnostics.malformedRecords += 1; continue }
        if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['content'] !== 'string' || typeof value['from'] !== 'string' || typeof value['to'] !== 'string' || typeof value['ts'] !== 'number') { diagnostics.malformedRecords += 1; continue }
        diagnostics.messagesScanned += 1
        const messageId = value['id']
        const title = value['from'] + ' \u2192 ' + value['to']
        const fields: BaseCandidate[] = []
        for (const [field, raw, base] of [['content', value['content'], 35], ['from', value['from'], 20], ['to', value['to'], 20], ['id', messageId, 25]] as const) {
          const candidate = makeCandidate('message', field as string, raw, title, base as number, diagnostics)
          if (candidate !== undefined) fields.push(candidate)
        }
        const hits = fields.map(candidate => ({ candidate, ...matchCandidate(candidate, needle) })).filter(hit => hit.matched)
        if (hits.length > 0) {
          hits.sort((a, b) => b.score - a.score || a.candidate.field.localeCompare(b.candidate.field))
          const best = hits[0]!
          const taskId = asString(value['taskId'])
          if (best !== undefined) pushMatch('message', team, messageId, teamName, best.candidate, best.score, best.snippet, { matchedIn: hits.map(hit => hit.candidate.field), at: value['ts'], from: value['from'], to: value['to'], ...(taskId === undefined ? {} : { taskId }) })
        }
      }
    }
    if (allowed.has('error')) {
      const addError = (id: string, title: string, raw: unknown, field: string, extra: Partial<GlobalSearchItem> = {}): void => {
        const candidate = makeCandidate('error', field, raw, title, 40, diagnostics)
        if (candidate === undefined) return
        diagnostics.errorsScanned += 1
        const hit = matchCandidate(candidate, needle)
        if (hit.matched) pushMatch('error', team, id, teamName, candidate, hit.score, hit.snippet, { title: truncateText(cleanText(title), GLOBAL_SEARCH_LIMITS.maxSnippetChars).text, ...extra })
      }
      const members = Array.isArray(team.team['members']) ? team.team['members'] : []
      for (const rawMember of members.slice(0, GLOBAL_SEARCH_LIMITS.maxMembersPerTeam)) {
        if (!isRecord(rawMember)) continue
        const memberName = asString(rawMember['name']) ?? '(unknown member)'
        addError('member:' + memberName + ':lastError', 'Member error: ' + memberName, rawMember['lastError'], 'lastError')
        addError('member:' + memberName + ':spawnError', 'Member start error: ' + memberName, rawMember['spawnError'], 'spawnError')
      }
      const rawTasks = Array.isArray(team.team['tasks']) ? team.team['tasks'] : []
      for (const rawTask of rawTasks.slice(0, GLOBAL_SEARCH_LIMITS.maxTasksPerTeam)) {
        if (!isRecord(rawTask)) continue
        const taskId = asString(rawTask['id']) ?? '(unknown)'
        const subject = asString(rawTask['subject']) ?? taskId
        addError('task:' + taskId + ':retryReason', 'Retry reason: ' + taskId + ' ' + subject, rawTask['retryReason'], 'retryReason', { taskId, ...(asNumber(rawTask['updatedAt']) !== undefined ? { at: asNumber(rawTask['updatedAt']) } : {}) })
        addError('task:' + taskId + ':retryCode', 'Retry code: ' + taskId + ' ' + subject, rawTask['retryCode'], 'retryCode', { taskId })
        const findings = Array.isArray(rawTask['findings']) ? rawTask['findings'] : []
        for (const finding of findings.slice(0, 100)) {
          if (!isRecord(finding) || finding['resolved'] === true) continue
          const findingId = asString(finding['id']) ?? 'finding'
          addError('task:' + taskId + ':finding:' + findingId, 'Finding ' + findingId + ': ' + subject, finding['problem'], 'problem', { taskId })
        }
      }
    }
    if (matchesTruncated) break
  }
  matches.sort((a, b) => b.score - a.score || a.type.localeCompare(b.type) || a.sort.localeCompare(b.sort))
  const truncated = matchesTruncated || diagnostics.teamsTruncated || diagnostics.tasksTruncated || diagnostics.messagesTruncated
  const page = matches.slice(offset, offset + limit).map(({ sort: _sort, ...item }) => item)
  return {
    ok: true,
    query: { q, types, ...(options.teamId === undefined ? {} : { teamId: options.teamId }), limit, offset, ownerScoped: options.ownerSessionId !== undefined, literalCaseInsensitive: true },
    totalMatched: matches.length, count: page.length, hasMore: offset + page.length < matches.length, truncated, items: page, diagnostics,
  }
}
