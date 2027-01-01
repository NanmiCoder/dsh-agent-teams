/**
 * Authenticated lifecycle HTTP adapter for AgentTeams v0.5.0.
 *
 * The plugin backend wraps these handlers with authenticatedWebRoutes (owner
 * gate) and registers each returned route on the host server. Handlers also
 * enforce the owner/aborted checks themselves so a directly mounted handler
 * fails closed. No central index.ts / tools.ts wiring lives here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonRequest, RequestBodyError, type WebAdmittedPeer } from './web-routes.ts'
import {
  archiveTeam,
  confirmPurge,
  getRetentionPolicy,
  getStorageDashboard,
  getTeamLifecycle,
  LifecycleError,
  previewPurge,
  recoverPendingPurges,
  renameTeam,
  restoreTeam,
  runRetention,
  setRetentionPolicy,
  setTeamPinned,
  trashTeam,
  type LifecycleOptions,
  type PurgePolicyInput,
  type RetentionRunResult,
} from './team-lifecycle.ts'

export const LIFECYCLE_ROUTE_PREFIX = '/plugins/dsh-agent-teams/lifecycle'
export const LIFECYCLE_TEAM_ROUTE_PATH = LIFECYCLE_ROUTE_PREFIX + '/team'
export const LIFECYCLE_STORAGE_ROUTE_PATH = LIFECYCLE_ROUTE_PREFIX + '/storage'
export const LIFECYCLE_RETENTION_ROUTE_PATH = LIFECYCLE_ROUTE_PREFIX + '/retention'
export const LIFECYCLE_ACTIONS_ROUTE_PATH = LIFECYCLE_ROUTE_PREFIX + '/actions'

export type LifecycleRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>
export interface LifecycleRouteRegistration {
  kind: 'exact'
  path: string
  handler: LifecycleRouteHandler
}
export interface LifecycleRouteHost { register(route: LifecycleRouteRegistration): () => void }

/** Resolved workspace target. stateRoot is the absolute AgentTeams state directory (.agent-teams). */
export interface LifecycleTeamTarget { workspace: string; stateRoot: string }

export interface LifecycleRouteDeps {
  /**
   * Resolve a captain session's target. Must cover live, archived, trashed and
   * pending-purge (journal/tombstone only) teams the session may manage, and
   * must never resolve a team for a session that does not own it.
   */
  resolveTeamTarget(sessionId: string, teamId: string): Promise<LifecycleTeamTarget | undefined>
  /** Resolve the workspace for workspace-level operations (storage, retention). */
  resolveWorkspace?(sessionId: string): Promise<LifecycleTeamTarget | undefined>
  /** Optional live runtime activity check (running sessions/turns). */
  isTeamActive?(teamId: string, stateRoot: string): boolean | Promise<boolean>
  /** Injectable clock for tests; defaults to Date.now. */
  now?: number | (() => number)
  /** Fixed audit actor label for route-originated mutations. Default "owner-route". */
  actor?: string
  warn(message: string): void
}

const MAX_BODY_BYTES = 64 * 1024

const ACTION_KEYS: Readonly<Record<string, readonly string[]>> = {
  rename: ['action', 'sessionId', 'teamId', 'name'],
  pin: ['action', 'sessionId', 'teamId'],
  unpin: ['action', 'sessionId', 'teamId'],
  archive: ['action', 'sessionId', 'teamId'],
  trash: ['action', 'sessionId', 'teamId', 'reason'],
  restore: ['action', 'sessionId', 'teamId'],
  purge_preview: ['action', 'sessionId', 'teamId', 'policy'],
  purge_confirm: ['action', 'sessionId', 'teamId', 'token', 'confirm'],
  set_retention: ['action', 'sessionId', 'retentionDays'],
  run_retention: ['action', 'sessionId', 'dryRun', 'confirm', 'retentionDays', 'policy'],
  recover_purges: ['action', 'sessionId'],
}
const ACTIONS = Object.keys(ACTION_KEYS)
const TEAM_ACTIONS = new Set(['rename', 'pin', 'unpin', 'archive', 'trash', 'restore', 'purge_preview', 'purge_confirm'])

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

function optionsOf(deps: LifecycleRouteDeps): LifecycleOptions {
  const options: LifecycleOptions = { actor: deps.actor ?? 'owner-route' }
  if (deps.now !== undefined) options.now = deps.now
  if (deps.isTeamActive !== undefined) options.isTeamActive = deps.isTeamActive
  return options
}

function nowOfDeps(deps: LifecycleRouteDeps): number {
  if (typeof deps.now === 'function') return deps.now()
  if (typeof deps.now === 'number' && Number.isFinite(deps.now)) return deps.now
  return Date.now()
}

interface QueryTarget { sessionId: string; teamId?: string }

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

function errorResponse(res: ServerResponse, deps: LifecycleRouteDeps, error: unknown): void {
  if (error instanceof LifecycleError) {
    writeJson(res, error.status, { ...(error.details ?? {}), error: error.message, code: error.code })
    return
  }
  deps.warn('agent-teams: lifecycle request failed: ' + (error instanceof Error ? error.message : String(error)))
  writeJson(res, 500, { error: 'lifecycle request failed', code: 'internal_error' })
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow })
}

/** GET /team?sessionId=&teamId= — lifecycle view of one team (live, archived, trashed or purging). */
export function createLifecycleTeamRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId'], ['sessionId', 'teamId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const sessionId = query.value['sessionId'] as string
      const teamId = (query.value['teamId'] as string).toLowerCase()
      let target: LifecycleTeamTarget | undefined
      try { target = await deps.resolveTeamTarget(sessionId, teamId) } catch (error: unknown) {
        deps.warn('agent-teams: lifecycle target resolution failed: ' + (error instanceof Error ? error.message : String(error)))
        writeJson(res, 500, { error: 'target resolution failed', code: 'internal_error' }); return
      }
      if (target === undefined) { writeJson(res, 404, { error: 'team not found for this session', code: 'team_not_found' }); return }
      const team = await getTeamLifecycle(target.stateRoot, teamId, optionsOf(deps))
      writeJson(res, 200, { ok: true, generatedAt: nowOfDeps(deps), workspace: target.workspace, team })
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /storage?sessionId= — read-only workspace storage dashboard (teams, shared entries, orphans). */
export function createLifecycleStorageRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId'], ['sessionId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      if (deps.resolveWorkspace === undefined) { writeJson(res, 500, { error: 'workspace resolution is not configured for the lifecycle storage route', code: 'storage_unavailable' }); return }
      const sessionId = query.value['sessionId'] as string
      let target: LifecycleTeamTarget | undefined
      try { target = await deps.resolveWorkspace(sessionId) } catch (error: unknown) {
        deps.warn('agent-teams: lifecycle workspace resolution failed: ' + (error instanceof Error ? error.message : String(error)))
        writeJson(res, 500, { error: 'workspace resolution failed', code: 'internal_error' }); return
      }
      if (target === undefined) { writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' }); return }
      const dashboard = await getStorageDashboard(target.stateRoot, optionsOf(deps))
      writeJson(res, 200, { ...dashboard, workspace: target.workspace })
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** GET /retention?sessionId=&teamId= (teamId optional) — read-only stored policy and dry-run candidate selection. */
export function createLifecycleRetentionRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const query = readQuery(req, ['sessionId', 'teamId'], ['sessionId'])
      if (!query.ok) { writeJson(res, 400, { error: query.error, code: 'invalid_request' }); return }
      const sessionId = query.value['sessionId'] as string
      const teamId = query.value['teamId']
      let target: LifecycleTeamTarget | undefined
      try {
        target = teamId !== undefined ? await deps.resolveTeamTarget(sessionId, teamId.toLowerCase()) : await deps.resolveWorkspace?.(sessionId)
      } catch (error: unknown) {
        deps.warn('agent-teams: lifecycle workspace resolution failed: ' + (error instanceof Error ? error.message : String(error)))
        writeJson(res, 500, { error: 'workspace resolution failed', code: 'internal_error' }); return
      }
      if (target === undefined) { writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' }); return }
      const policy = await getRetentionPolicy(target.stateRoot)
      const now = nowOfDeps(deps)
      const selection = await runRetention(target.stateRoot, { now }, optionsOf(deps))
      writeJson(res, 200, { ok: true, generatedAt: now, workspace: target.workspace, policy, selection: selection.selection, retentionDays: selection.retentionDays })
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

function readActionPolicy(payload: Record<string, unknown>): PurgePolicyInput | undefined {
  const raw = payload['policy']
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new LifecycleError('invalid_options', 'policy must be an object with keepTemplate, keepTombstone and auditPolicy')
  return raw as PurgePolicyInput
}

/** POST /actions — rename, pin, unpin, archive, trash, restore, purge_preview, purge_confirm, set_retention, run_retention, recover_purges. */
export function createLifecycleActionsRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler {
  return async (req, res, peer) => {
    try {
      if (!authorize(res, peer)) return
      if (req.method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      let url: URL
      try { url = new URL(req.url ?? '/', 'http://localhost') } catch { writeJson(res, 400, { error: 'invalid request url', code: 'invalid_request' }); return }
      if (url.search !== '') { writeJson(res, 400, { error: 'POST /actions does not accept query parameters; send all fields in the JSON body', code: 'invalid_request' }); return }
      let payload: Record<string, unknown>
      try { payload = await readJsonRequest(req, MAX_BODY_BYTES) } catch (error: unknown) {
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
      if (typeof rawSession !== 'string' || rawSession.trim() === '' || rawSession.length > 256) {
        writeJson(res, 400, { error: 'sessionId is required and must be a string of at most 256 characters', code: 'invalid_request' }); return
      }
      const sessionId = rawSession.trim()
      const needsTeam = TEAM_ACTIONS.has(action)
      let teamId = ''
      if (needsTeam) {
        const rawTeam = payload['teamId']
        if (typeof rawTeam !== 'string' || rawTeam.trim() === '' || rawTeam.trim().length > 64) {
          writeJson(res, 400, { error: 'teamId is required and must be a non-empty string of at most 64 characters', code: 'invalid_request' }); return
        }
        teamId = rawTeam.trim().toLowerCase()
      }
      const resolveTarget = async (): Promise<LifecycleTeamTarget | undefined> => {
        try { return await deps.resolveTeamTarget(sessionId, teamId) } catch (error: unknown) {
          deps.warn('agent-teams: lifecycle target resolution failed: ' + (error instanceof Error ? error.message : String(error)))
          return undefined
        }
      }
      const resolveWorkspace = async (): Promise<LifecycleTeamTarget | undefined> => {
        if (deps.resolveWorkspace === undefined) return undefined
        try { return await deps.resolveWorkspace(sessionId) } catch (error: unknown) {
          deps.warn('agent-teams: lifecycle workspace resolution failed: ' + (error instanceof Error ? error.message : String(error)))
          return undefined
        }
      }
      const options = optionsOf(deps)
      if (needsTeam) {
        const target = await resolveTarget()
        if (target === undefined) { writeJson(res, 404, { error: 'team not found for this session', code: 'team_not_found' }); return }
        switch (action) {
          case 'rename': {
            const name = payload['name']
            if (typeof name !== 'string') { writeJson(res, 400, { error: 'name is required and must be a string', code: 'invalid_request' }); return }
            writeJson(res, 200, await renameTeam(target.stateRoot, teamId, name, options)); return
          }
          case 'pin':
          case 'unpin': {
            writeJson(res, 200, await setTeamPinned(target.stateRoot, teamId, action === 'pin', options)); return
          }
          case 'archive': {
            writeJson(res, 200, await archiveTeam(target.stateRoot, teamId, options)); return
          }
          case 'trash': {
            const reason = payload['reason']
            if (reason !== undefined && typeof reason !== 'string') { writeJson(res, 400, { error: 'reason must be a string', code: 'invalid_request' }); return }
            writeJson(res, 200, await trashTeam(target.stateRoot, teamId, reason, options)); return
          }
          case 'restore': {
            writeJson(res, 200, await restoreTeam(target.stateRoot, teamId, options)); return
          }
          case 'purge_preview': {
            const policy = readActionPolicy(payload)
            writeJson(res, 200, await previewPurge(target.stateRoot, teamId, policy, options)); return
          }
          case 'purge_confirm': {
            const token = payload['token']
            if (typeof token !== 'string' || token.length < 16 || token.length > 256) { writeJson(res, 400, { error: 'token must be the string issued by a purge preview', code: 'invalid_request' }); return }
            const confirm = payload['confirm']
            if (confirm !== undefined && typeof confirm !== 'boolean') { writeJson(res, 400, { error: 'confirm must be a boolean', code: 'invalid_request' }); return }
            writeJson(res, 200, await confirmPurge(target.stateRoot, teamId, { token, ...(confirm === true ? { confirm: true } : {}) }, options)); return
          }
          default: { writeJson(res, 400, { error: 'unsupported team action', code: 'invalid_request' }); return }
        }
      }
      // Workspace-level actions.
      const target = await resolveWorkspace()
      if (target === undefined) {
        const code = deps.resolveWorkspace === undefined ? 'workspace_unavailable' : 'workspace_not_found'
        const message = deps.resolveWorkspace === undefined ? 'workspace resolution is not configured for lifecycle actions' : 'workspace not found for this session'
        writeJson(res, deps.resolveWorkspace === undefined ? 500 : 404, { error: message, code }); return
      }
      if (action === 'set_retention' || action === 'run_retention') {
        const retentionDays = payload['retentionDays']
        if (retentionDays !== undefined && typeof retentionDays !== 'number') { writeJson(res, 400, { error: 'retentionDays must be a number', code: 'invalid_request' }); return }
        if (action === 'set_retention') {
          if (retentionDays === undefined) { writeJson(res, 400, { error: 'retentionDays is required', code: 'invalid_retention_days' }); return }
          writeJson(res, 200, await setRetentionPolicy(target.stateRoot, retentionDays, options)); return
        }
        const dryRun = payload['dryRun']
        const confirm = payload['confirm']
        if (dryRun !== undefined && typeof dryRun !== 'boolean') { writeJson(res, 400, { error: 'dryRun must be a boolean', code: 'invalid_request' }); return }
        if (confirm !== undefined && typeof confirm !== 'boolean') { writeJson(res, 400, { error: 'confirm must be a boolean', code: 'invalid_request' }); return }
        const policy = readActionPolicy(payload)
        const result: RetentionRunResult = await runRetention(target.stateRoot, {
          ...(retentionDays !== undefined ? { retentionDays } : {}),
          ...(dryRun !== undefined ? { dryRun } : {}),
          ...(confirm !== undefined ? { confirm } : {}),
          ...(policy !== undefined ? { policy } : {}),
        }, options)
        writeJson(res, 200, result); return
      }
      if (action === 'recover_purges') {
        writeJson(res, 200, await recoverPendingPurges(target.stateRoot, options)); return
      }
      writeJson(res, 400, { error: 'unsupported action', code: 'invalid_request' })
    } catch (error: unknown) { errorResponse(res, deps, error) }
  }
}

/** Build the four exact-path lifecycle routes for registration behind authenticatedWebRoutes. */
export function createLifecycleRoutes(deps: LifecycleRouteDeps): LifecycleRouteRegistration[] {
  return [
    { kind: 'exact', path: LIFECYCLE_TEAM_ROUTE_PATH, handler: createLifecycleTeamRoute(deps) },
    { kind: 'exact', path: LIFECYCLE_STORAGE_ROUTE_PATH, handler: createLifecycleStorageRoute(deps) },
    { kind: 'exact', path: LIFECYCLE_RETENTION_ROUTE_PATH, handler: createLifecycleRetentionRoute(deps) },
    { kind: 'exact', path: LIFECYCLE_ACTIONS_ROUTE_PATH, handler: createLifecycleActionsRoute(deps) },
  ]
}

/** Register all lifecycle routes on a host server that is (or will be) wrapped by authenticatedWebRoutes. */
export function registerLifecycleRoutes(host: LifecycleRouteHost, deps: LifecycleRouteDeps): () => void {
  const disposers = createLifecycleRoutes(deps).map((route) => host.register(route))
  return () => { for (const dispose of disposers) { try { dispose() } catch { /* best effort */ } } }
}
