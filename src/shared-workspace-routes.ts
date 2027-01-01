/**
 * Authenticated shared-workspace, artifact, handoff and replay HTTP adapter for AgentTeams v0.5.0.
 *
 * The plugin backend wraps these handlers with authenticatedWebRoutes (owner gate) and
 * registers each returned route on the host server. Handlers also enforce the owner/aborted
 * checks themselves so a directly mounted handler fails closed. No central index.ts / tools.ts
 * wiring lives here, and no caller-supplied filesystem path is ever accepted over HTTP.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonRequest, RequestBodyError, type WebAdmittedPeer } from './web-routes.ts'
import {
  addArtifact,
  addDecision,
  addNote,
  buildHandoffSummary,
  buildReplay,
  editDecision,
  editNote,
  exportReplay,
  getArtifact,
  getArtifactPreview,
  listArtifacts,
  readArtifactContent,
  searchWorkspace,
  SharedWorkspaceError,
  SHARED_REPLAY_EXPORT_FORMATS,
  type AddArtifactInput,
  type AddDecisionInput,
  type AddNoteInput,
  type ArtifactListQuery,
  type EditDecisionInput,
  type EditNoteInput,
  type ReplayQueryOptions,
  type SharedReplayExportFormat,
  type SharedWorkspaceOptions,
  type WorkspaceSearchQuery,
} from './shared-workspace.ts'

export const SHARED_WORKSPACE_ROUTE_PREFIX = '/plugins/dsh-agent-teams/shared'
export const SHARED_WORKSPACE_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/workspace'
export const SHARED_ARTIFACTS_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/artifacts'
export const SHARED_ARTIFACT_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/artifact'
export const SHARED_ARTIFACT_PREVIEW_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/artifact-preview'
export const SHARED_HANDOFF_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/handoff'
export const SHARED_REPLAY_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/replay'
export const SHARED_ACTIONS_ROUTE_PATH = SHARED_WORKSPACE_ROUTE_PREFIX + '/actions'

export type SharedWorkspaceRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>
export interface SharedWorkspaceRouteRegistration {
  kind: 'exact'
  path: string
  handler: SharedWorkspaceRouteHandler
}
export interface SharedWorkspaceRouteHost { register(route: SharedWorkspaceRouteRegistration): () => void }

/** Resolved workspace target. stateRoot is the absolute AgentTeams state directory (.agent-teams). */
export interface SharedWorkspaceTeamTarget { workspace: string; stateRoot: string }

export interface SharedWorkspaceRouteDeps {
  /**
   * Resolve a captain session's target. Must cover live, archived and trashed teams the
   * session may read, and must never resolve a team for a session that does not own it.
   */
  resolveTeamTarget(sessionId: string, teamId: string): Promise<SharedWorkspaceTeamTarget | undefined> | SharedWorkspaceTeamTarget | undefined
  /** Injectable clock for tests; defaults to Date.now. */
  now?: number | (() => number)
  /** Fixed actor label for route-originated mutations and decisions. Default "owner-route". */
  actor?: string
  warn(message: string): void
}

const MAX_ACTION_BODY_BYTES = 2 * 1024 * 1024

const ACTION_KEYS: Readonly<Record<string, readonly string[]>> = {
  note_add: ['action', 'sessionId', 'teamId', 'title', 'body', 'tags', 'author', 'taskId'],
  note_edit: ['action', 'sessionId', 'teamId', 'noteId', 'expectedRevision', 'title', 'body', 'tags', 'author', 'taskId'],
  decision_add: ['action', 'sessionId', 'teamId', 'title', 'body', 'status', 'author', 'taskId', 'supersedes'],
  decision_edit: ['action', 'sessionId', 'teamId', 'decisionId', 'expectedRevision', 'title', 'body', 'status', 'author', 'taskId'],
  artifact_add: ['action', 'sessionId', 'teamId', 'title', 'kind', 'mediaType', 'content', 'contentBase64', 'commit', 'fileName', 'description', 'author', 'taskId', 'member'],
}
const ACTIONS = Object.keys(ACTION_KEYS)

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

/** Fail closed on an aborted peer or a non-owner principal (defense in depth behind authenticatedWebRoutes). */
function authorize(res: ServerResponse, peer?: WebAdmittedPeer): boolean {
  if (peer?.signal?.aborted === true) {
    writeJson(res, 401, { error: 'unauthorized', code: 'unauthorized' })
    return false
  }
  if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') {
    writeJson(res, 403, { error: 'forbidden', code: 'forbidden' })
    return false
  }
  return true
}

function optionsOf(deps: SharedWorkspaceRouteDeps): SharedWorkspaceOptions {
  const options: SharedWorkspaceOptions = { actor: deps.actor ?? 'owner-route' }
  if (deps.now !== undefined) options.now = deps.now
  return options
}

function readQuery(req: IncomingMessage, allowed: readonly string[], required: readonly string[]): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  let url: URL
  try { url = new URL(req.url ?? '/', 'http://localhost') } catch { return { ok: false, error: 'invalid request url' } }
  const keys = [...url.searchParams.keys()]
  for (const key of keys) {
    if (!allowed.includes(key)) return { ok: false, error: 'unexpected query parameter: ' + key }
  }
  if (new Set(keys).size !== keys.length) return { ok: false, error: 'duplicate query parameter' }
  const value: Record<string, string> = {}
  for (const key of allowed) {
    const raw = url.searchParams.get(key)
    if (raw === null) {
      if (required.includes(key)) return { ok: false, error: 'missing required query parameter: ' + key }
      continue
    }
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, error: 'invalid query parameter: ' + key }
    value[key] = trimmed
  }
  return { ok: true, value }
}

function errorResponse(res: ServerResponse, deps: SharedWorkspaceRouteDeps, error: unknown): void {
  if (error instanceof SharedWorkspaceError) {
    writeJson(res, error.status, { ...(error.details ?? {}), error: error.message, code: error.code })
    return
  }
  deps.warn('agent-teams: shared workspace request failed: ' + (error instanceof Error ? error.message : String(error)))
  writeJson(res, 500, { error: 'shared workspace request failed', code: 'internal_error' })
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow })
}

async function resolveTargetOrError(deps: SharedWorkspaceRouteDeps, res: ServerResponse, sessionId: string, teamId: string): Promise<SharedWorkspaceTeamTarget | undefined> {
  let target: SharedWorkspaceTeamTarget | undefined
  try {
    target = await deps.resolveTeamTarget(sessionId, teamId)
  } catch (error: unknown) {
    deps.warn('agent-teams: shared workspace target resolution failed: ' + (error instanceof Error ? error.message : String(error)))
    writeJson(res, 500, { error: 'target resolution failed', code: 'internal_error' })
    return undefined
  }
  if (target === undefined) {
    writeJson(res, 404, { error: 'team not found for this session', code: 'team_not_found' })
    return undefined
  }
  return target
}

function pickPresent(payload: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) picked[key] = payload[key]
  }
  return picked
}

function parseIntParam(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined
  if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) throw new SharedWorkspaceError('invalid_request', field + ' must be a non-negative integer', { field })
  return Number(raw)
}

function parseTimeParam(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined
  if (/^[0-9]{1,16}$/.test(raw)) {
    const numeric = Number(raw)
    if (!Number.isSafeInteger(numeric)) throw new SharedWorkspaceError('invalid_request', field + ' must be epoch milliseconds or an ISO 8601 timestamp', { field })
    return numeric
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) throw new SharedWorkspaceError('invalid_request', field + ' must be epoch milliseconds or an ISO 8601 timestamp', { field })
  return parsed
}

function attachmentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact'
  return 'attachment; filename="' + fallback + '"; filename*=UTF-8\'\'' + encodeURIComponent(fileName)
}

/** GET /workspace?sessionId=&teamId=[&type=&q=&tag=&taskId=&author=&status=&limit=&offset=] — notes and decisions search (read-only, includes archived/trashed teams). */
export function createSharedWorkspaceRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId', 'type', 'q', 'tag', 'taskId', 'author', 'status', 'limit', 'offset'], ['sessionId', 'teamId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const search: WorkspaceSearchQuery = {}
      if (v['type'] !== undefined) search.type = v['type'] as WorkspaceSearchQuery['type']
      if (v['q'] !== undefined) search.q = v['q']
      if (v['tag'] !== undefined) search.tag = v['tag']
      if (v['taskId'] !== undefined) search.taskId = v['taskId']
      if (v['author'] !== undefined) search.author = v['author']
      if (v['status'] !== undefined) search.status = v['status'] as WorkspaceSearchQuery['status']
      const limit = parseIntParam(v['limit'], 'limit')
      if (limit !== undefined) search.limit = limit
      const offset = parseIntParam(v['offset'], 'offset')
      if (offset !== undefined) search.offset = offset
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      writeJson(res, 200, await searchWorkspace(target.stateRoot, teamId, search, optionsOf(deps)))
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /artifacts?sessionId=&teamId=[&kind=&taskId=&member=&q=&limit=&offset=] — artifact registry listing without previews. */
export function createSharedArtifactsRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId', 'kind', 'taskId', 'member', 'q', 'limit', 'offset'], ['sessionId', 'teamId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const listQuery: ArtifactListQuery = {}
      if (v['kind'] !== undefined) listQuery.kind = v['kind'] as ArtifactListQuery['kind']
      if (v['taskId'] !== undefined) listQuery.taskId = v['taskId']
      if (v['member'] !== undefined) listQuery.member = v['member']
      if (v['q'] !== undefined) listQuery.q = v['q']
      const limit = parseIntParam(v['limit'], 'limit')
      if (limit !== undefined) listQuery.limit = limit
      const offset = parseIntParam(v['offset'], 'offset')
      if (offset !== undefined) listQuery.offset = offset
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      writeJson(res, 200, await listArtifacts(target.stateRoot, teamId, listQuery, optionsOf(deps)))
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /artifact?sessionId=&teamId=&artifactId=[&download=1] — artifact metadata with a safe preview, or the verified bytes as a hardened attachment download. */
export function createSharedArtifactRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId', 'artifactId', 'download'], ['sessionId', 'teamId', 'artifactId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const artifactId = v['artifactId'] as string
      let download = false
      const rawDownload = v['download']
      if (rawDownload !== undefined) {
        if (rawDownload === '1' || rawDownload === 'true') download = true
        else if (rawDownload === '0' || rawDownload === 'false') download = false
        else throw new SharedWorkspaceError('invalid_request', 'download must be one of 1, true, 0, false', { field: 'download' })
      }
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      if (!download) {
        writeJson(res, 200, await getArtifact(target.stateRoot, teamId, artifactId, optionsOf(deps)))
        return
      }
      const content = await readArtifactContent(target.stateRoot, teamId, artifactId, optionsOf(deps))
      res.writeHead(200, {
        'content-type': content.mediaType,
        'content-length': String(content.bytes.length),
        'content-disposition': attachmentDisposition(content.fileName),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': content.download.contentSecurityPolicy,
      })
      res.end(content.bytes)
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /artifact-preview?sessionId=&teamId=&artifactId= — bounded preview only (text excerpt, small image data URL, or an omission reason). */
export function createSharedArtifactPreviewRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId', 'artifactId'], ['sessionId', 'teamId', 'artifactId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      writeJson(res, 200, await getArtifactPreview(target.stateRoot, teamId, v['artifactId'] as string, optionsOf(deps)))
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /handoff?sessionId=&teamId= — deterministic handoff summary (done, open, risks, next, workspace counts). */
export function createSharedHandoffRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId'], ['sessionId', 'teamId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      writeJson(res, 200, await buildHandoffSummary(target.stateRoot, teamId, optionsOf(deps)))
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /replay?sessionId=&teamId=[&format=page|json|jsonl|markdown&kinds=&from=&to=&taskId=&member=&q=&limit=&offset=] — paged timeline or export download. */
export function createSharedReplayRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId', 'format', 'kinds', 'from', 'to', 'taskId', 'member', 'q', 'limit', 'offset'], ['sessionId', 'teamId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const v = query.value
      const sessionId = v['sessionId'] as string
      const teamId = (v['teamId'] as string).toLowerCase()
      const rawFormat = v['format'] ?? 'page'
      const isExport = rawFormat !== 'page'
      if (isExport && !(SHARED_REPLAY_EXPORT_FORMATS as readonly string[]).includes(rawFormat)) {
        throw new SharedWorkspaceError('invalid_request', 'format must be one of page, json, jsonl, markdown', { field: 'format' })
      }
      if (isExport && (v['limit'] !== undefined || v['offset'] !== undefined)) {
        const field = v['limit'] !== undefined ? 'limit' : 'offset'
        throw new SharedWorkspaceError('invalid_request', 'limit and offset are only supported when format is page (or omitted)', { field })
      }
      const filters: ReplayQueryOptions = {}
      if (v['kinds'] !== undefined) {
        const kinds = v['kinds'].split(',').map((part) => part.trim()).filter((part) => part.length > 0)
        if (kinds.length === 0) throw new SharedWorkspaceError('invalid_request', 'kinds must be a comma-separated list of event kinds', { field: 'kinds' })
        filters.kinds = kinds as ReplayQueryOptions['kinds']
      }
      const from = parseTimeParam(v['from'], 'from')
      if (from !== undefined) filters.from = from
      const to = parseTimeParam(v['to'], 'to')
      if (to !== undefined) filters.to = to
      if (v['taskId'] !== undefined) filters.taskId = v['taskId']
      if (v['member'] !== undefined) filters.member = v['member']
      if (v['q'] !== undefined) filters.q = v['q']
      if (!isExport) {
        const limit = parseIntParam(v['limit'], 'limit')
        if (limit !== undefined) filters.limit = limit
        const offset = parseIntParam(v['offset'], 'offset')
        if (offset !== undefined) filters.offset = offset
      }
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      const replayOptions: ReplayQueryOptions = { ...optionsOf(deps), ...filters }
      if (isExport) {
        const exported = await exportReplay(target.stateRoot, teamId, rawFormat as SharedReplayExportFormat, replayOptions)
        res.writeHead(200, {
          'content-type': exported.mediaType,
          'content-length': String(Buffer.byteLength(exported.content, 'utf8')),
          'content-disposition': attachmentDisposition(exported.fileName),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'x-agent-teams-replay-events': String(exported.eventCount),
          'x-agent-teams-replay-truncated': String(exported.truncated),
        })
        res.end(exported.content)
        return
      }
      writeJson(res, 200, await buildReplay(target.stateRoot, teamId, replayOptions))
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** POST /actions — note_add, note_edit, decision_add, decision_edit, artifact_add. All fields go in the JSON body. */
export function createSharedWorkspaceActionsRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      let url: URL
      try { url = new URL(req.url ?? '/', 'http://localhost') } catch { writeJson(res, 400, { error: 'invalid request url', code: 'invalid_request' }); return }
      if (url.search !== '') { writeJson(res, 400, { error: 'POST /actions does not accept query parameters; send all fields in the JSON body', code: 'invalid_request' }); return }
      let payload: Record<string, unknown>
      try { payload = await readJsonRequest(req, MAX_ACTION_BODY_BYTES) } catch (error: unknown) {
        writeJson(res, error instanceof RequestBodyError ? error.status : 400, { error: error instanceof Error ? error.message : 'invalid request body', code: 'invalid_request' }); return
      }
      const action = payload['action']
      if (typeof action !== 'string' || !ACTIONS.includes(action)) {
        writeJson(res, 400, { error: 'action must be one of: ' + ACTIONS.join(', '), code: 'invalid_request' }); return
      }
      const allowedKeys = ACTION_KEYS[action] as readonly string[]
      const unexpected = Object.keys(payload).filter((key) => !allowedKeys.includes(key))
      if (unexpected.length > 0) {
        writeJson(res, 400, { error: 'unexpected request field for action ' + action + ': ' + unexpected.join(', '), code: 'invalid_request' }); return
      }
      const rawSession = payload['sessionId']
      if (typeof rawSession !== 'string' || rawSession.trim() === '' || rawSession.length > 256 || /[\u0000-\u001f\u007f]/.test(rawSession)) {
        writeJson(res, 400, { error: 'sessionId is required and must be a string of at most 256 characters without control characters', code: 'invalid_request' }); return
      }
      const sessionId = rawSession.trim()
      const rawTeam = payload['teamId']
      if (typeof rawTeam !== 'string' || rawTeam.trim() === '' || rawTeam.trim().length > 64 || /[\u0000-\u001f\u007f]/.test(rawTeam)) {
        writeJson(res, 400, { error: 'teamId is required and must be a non-empty string of at most 64 characters', code: 'invalid_request' }); return
      }
      const teamId = rawTeam.trim().toLowerCase()
      const target = await resolveTargetOrError(deps, res, sessionId, teamId)
      if (target === undefined) return
      const options = optionsOf(deps)
      switch (action) {
        case 'note_add': {
          const input = pickPresent(payload, ['title', 'body', 'tags', 'author', 'taskId']) as unknown as AddNoteInput
          writeJson(res, 200, await addNote(target.stateRoot, teamId, input, options)); return
        }
        case 'note_edit': {
          const noteId = payload['noteId']
          if (typeof noteId !== 'string') throw new SharedWorkspaceError('invalid_request', 'noteId is required and must be a string', { field: 'noteId' })
          const input = pickPresent(payload, ['expectedRevision', 'title', 'body', 'tags', 'author', 'taskId']) as unknown as EditNoteInput
          writeJson(res, 200, await editNote(target.stateRoot, teamId, noteId, input, options)); return
        }
        case 'decision_add': {
          const input = pickPresent(payload, ['title', 'body', 'status', 'author', 'taskId', 'supersedes']) as unknown as AddDecisionInput
          writeJson(res, 200, await addDecision(target.stateRoot, teamId, input, options)); return
        }
        case 'decision_edit': {
          const decisionId = payload['decisionId']
          if (typeof decisionId !== 'string') throw new SharedWorkspaceError('invalid_request', 'decisionId is required and must be a string', { field: 'decisionId' })
          const input = pickPresent(payload, ['expectedRevision', 'title', 'body', 'status', 'author', 'taskId']) as unknown as EditDecisionInput
          writeJson(res, 200, await editDecision(target.stateRoot, teamId, decisionId, input, options)); return
        }
        case 'artifact_add': {
          const input = pickPresent(payload, ['title', 'kind', 'mediaType', 'content', 'contentBase64', 'commit', 'fileName', 'description', 'author', 'taskId', 'member']) as unknown as AddArtifactInput
          writeJson(res, 200, await addArtifact(target.stateRoot, teamId, input, options)); return
        }
        default: { writeJson(res, 400, { error: 'unsupported action', code: 'invalid_request' }) }
      }
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** Build the seven exact-path shared-workspace routes for registration behind authenticatedWebRoutes. */
export function createSharedWorkspaceRoutes(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteRegistration[] {
  return [
    { kind: 'exact', path: SHARED_WORKSPACE_ROUTE_PATH, handler: createSharedWorkspaceRoute(deps) },
    { kind: 'exact', path: SHARED_ARTIFACTS_ROUTE_PATH, handler: createSharedArtifactsRoute(deps) },
    { kind: 'exact', path: SHARED_ARTIFACT_ROUTE_PATH, handler: createSharedArtifactRoute(deps) },
    { kind: 'exact', path: SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, handler: createSharedArtifactPreviewRoute(deps) },
    { kind: 'exact', path: SHARED_HANDOFF_ROUTE_PATH, handler: createSharedHandoffRoute(deps) },
    { kind: 'exact', path: SHARED_REPLAY_ROUTE_PATH, handler: createSharedReplayRoute(deps) },
    { kind: 'exact', path: SHARED_ACTIONS_ROUTE_PATH, handler: createSharedWorkspaceActionsRoute(deps) },
  ]
}

/** Register all shared-workspace routes on a host server that is (or will be) wrapped by authenticatedWebRoutes. */
export function registerSharedWorkspaceRoutes(host: SharedWorkspaceRouteHost, deps: SharedWorkspaceRouteDeps): () => void {
  const disposers = createSharedWorkspaceRoutes(deps).map((route) => host.register(route))
  return () => { for (const dispose of disposers) { try { dispose() } catch { /* best effort */ } } }
}
