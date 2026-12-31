/**
 * Authenticated read-only HTTP surface for AgentTeams runtime observability:
 * correlation traces (query + canonical replay bundle export) and durable
 * usage/budget reports. All routes are GET; mutations are never exposed here.
 *
 * The route handlers are wrapped by authenticatedWebRoutes() in index.ts, so
 * every request is gated by the host principal before reaching this module.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  TraceStoreError,
  TRACE_EVENT_KINDS,
  TRACE_EVENT_STATUSES,
  type TraceExportFilter,
  type TraceQueryFilter,
} from './trace-store.ts'
import {
  UsageBudgetLedgerError,
  type ObservabilityStatus,
  type RuntimeObservability,
} from './runtime-observability.ts'

export const OBSERVABILITY_ROUTE_PATH = '/plugins/dsh-agent-teams/observability'
export const OBSERVABILITY_EXPORT_ROUTE_PATH = '/plugins/dsh-agent-teams/observability/export'

export interface ObservabilityRouteTarget {
  readonly workspace: string
  readonly stateRoot: string
}

export interface ObservabilityRouteDeps {
  readonly observability: Pick<RuntimeObservability, 'status' | 'queryTraces' | 'exportTraces' | 'budgetReport' | 'exportBudgetReport'>
  resolveTeamTarget(sessionId: string, teamId: string): Promise<ObservabilityRouteTarget | undefined> | ObservabilityRouteTarget | undefined
  warn(message: string): void
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } as const
const MAX_QUERY_LENGTH = 256
const MAX_LIMIT = 1000

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers })
  res.end(JSON.stringify(body))
}

function writeError(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  writeJson(res, status, { error: message, code }, headers)
}

function headerSafe(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'team'
}

function parseListParam(url: URL, name: string, allowed: readonly string[], res: ServerResponse): string[] | undefined | false {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return undefined
  const values = raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
  if (values.length === 0 || values.length > 32) {
    writeError(res, 400, 'invalid_request', name + ' must be a comma separated list of at most 32 values')
    return false
  }
  for (const value of values) {
    if (!allowed.includes(value)) {
      writeError(res, 400, 'invalid_request', name + ' contains unsupported value "' + value.slice(0, 40) + '"')
      return false
    }
  }
  return values
}

function parseTextParam(url: URL, name: string, res: ServerResponse): string | undefined | false {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  const value = raw.trim()
  if (value === '') return undefined
  if (value.length > MAX_QUERY_LENGTH) {
    writeError(res, 400, 'invalid_request', name + ' exceeds ' + String(MAX_QUERY_LENGTH) + ' characters')
    return false
  }
  return value
}

function parseIntegerParam(url: URL, name: string, res: ServerResponse, min: number, max: number): number | undefined | false {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return undefined
  if (!/^-?\d+$/.test(raw.trim())) {
    writeError(res, 400, 'invalid_request', name + ' must be an integer')
    return false
  }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    writeError(res, 400, 'invalid_request', name + ' must be an integer between ' + String(min) + ' and ' + String(max))
    return false
  }
  return value
}

interface ParsedFilter {
  readonly query: TraceQueryFilter
  readonly exportFilter: TraceExportFilter
}

/** Build and validate trace filters from query parameters. Returns false after writing a 400/413 response. */
function parseTraceFilter(url: URL, res: ServerResponse, maxLimit: number): ParsedFilter | false {
  const kinds = parseListParam(url, 'kinds', TRACE_EVENT_KINDS, res)
  if (kinds === false) return false
  const statuses = parseListParam(url, 'statuses', TRACE_EVENT_STATUSES, res)
  if (statuses === false) return false
  const memberId = parseTextParam(url, 'memberId', res)
  if (memberId === false) return false
  const taskId = parseTextParam(url, 'taskId', res)
  if (taskId === false) return false
  const attemptId = parseTextParam(url, 'attemptId', res)
  if (attemptId === false) return false
  const requestId = parseTextParam(url, 'requestId', res)
  if (requestId === false) return false
  const spanId = parseTextParam(url, 'spanId', res)
  if (spanId === false) return false
  const parentSpanId = parseTextParam(url, 'parentSpanId', res)
  if (parentSpanId === false) return false
  const from = parseIntegerParam(url, 'from', res, 0, Number.MAX_SAFE_INTEGER)
  if (from === false) return false
  const to = parseIntegerParam(url, 'to', res, 0, Number.MAX_SAFE_INTEGER)
  if (to === false) return false
  const afterSeq = parseIntegerParam(url, 'afterSeq', res, 0, Number.MAX_SAFE_INTEGER)
  if (afterSeq === false) return false
  const pageLimit = parseIntegerParam(url, 'limit', res, 1, Math.min(maxLimit, MAX_LIMIT))
  if (pageLimit === false) return false
  const cursor = parseTextParam(url, 'cursor', res)
  if (cursor === false) return false
  if (cursor !== undefined && cursor.length > 512) {
    writeError(res, 400, 'invalid_request', 'cursor is too long')
    return false
  }
  const exportFilter: TraceExportFilter = {
    ...kinds === undefined ? {} : { kinds: kinds as TraceQueryFilter['kinds'] },
    ...statuses === undefined ? {} : { statuses: statuses as TraceQueryFilter['statuses'] },
    ...memberId === undefined ? {} : { memberId },
    ...taskId === undefined ? {} : { taskId },
    ...attemptId === undefined ? {} : { attemptId },
    ...requestId === undefined ? {} : { requestId },
    ...spanId === undefined ? {} : { spanId },
    ...parentSpanId === undefined ? {} : { parentSpanId },
    ...from === undefined ? {} : { from },
    ...to === undefined ? {} : { to },
    ...afterSeq === undefined ? {} : { afterSeq },
  }
  const query: TraceQueryFilter = {
    ...exportFilter,
    ...pageLimit === undefined ? {} : { limit: pageLimit },
    ...cursor === undefined ? {} : { cursor },
  }
  return { query, exportFilter }
}

function mapError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof TraceStoreError) {
    const status = error.code === 'lock_timeout' ? 503 : error.code === 'invalid_query' || error.code === 'invalid_bundle' ? 400 : 409
    return { status, code: error.code, message: error.message }
  }
  if (error instanceof UsageBudgetLedgerError) {
    const status = error.code === 'lock_timeout' ? 503 : error.code === 'invalid_input' ? 400 : 409
    return { status, code: 'budget_' + error.code, message: 'durable budget state is unavailable (' + error.code + '); state was left untouched' }
  }
  return { status: 500, code: 'internal_error', message: 'observability request failed' }
}

export function createObservabilityRoute(deps: ObservabilityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method_not_allowed', 'method not allowed', { allow: 'GET' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
      const teamId = (url.searchParams.get('teamId') ?? '').trim()
      if (sessionId === '' || teamId === '') {
        writeError(res, 400, 'invalid_request', 'sessionId and teamId are required')
        return
      }
      if (sessionId.length > 256 || teamId.length > 160) {
        writeError(res, 400, 'invalid_request', 'sessionId or teamId is too long')
        return
      }
      const target = await deps.resolveTeamTarget(sessionId, teamId)
      if (target === undefined) {
        writeError(res, 404, 'team_not_found', 'team not found for this caller')
        return
      }
      const view = (url.searchParams.get('view') ?? 'overview').trim().toLowerCase()
      if (view !== 'overview' && view !== 'status' && view !== 'traces' && view !== 'budget') {
        writeError(res, 400, 'invalid_request', 'view must be overview, status, traces or budget')
        return
      }
      const stateRoot = target.stateRoot
      const status = deps.observability.status()
      if (view === 'status') {
        writeJson(res, 200, { schema: status.schema, version: status.version, generatedAtMs: status.generatedAtMs, teamId, stateRoot, status })
        return
      }
      const wantsTraces = view === 'traces' || view === 'overview'
      const wantsBudget = view === 'budget' || view === 'overview'
      let traces: Record<string, unknown> | undefined
      if (wantsTraces) {
        const parsed = parseTraceFilter(url, res, Math.min(status.budgets.enabled ? MAX_LIMIT : MAX_LIMIT, MAX_LIMIT))
        if (parsed === false) return
        const page = await deps.observability.queryTraces(stateRoot, { ...parsed.query, teamId })
        traces = { enabled: page.enabled, records: page.records, nextCursor: page.nextCursor, hasMore: page.hasMore, diagnostics: page.diagnostics }
        if (view === 'traces') {
          writeJson(res, 200, { schema: status.schema, version: status.version, generatedAtMs: status.generatedAtMs, teamId, stateRoot, traces })
          return
        }
      }
      let budget: Record<string, unknown> | undefined
      if (wantsBudget) {
        const report = await deps.observability.budgetReport(stateRoot)
        budget = report === undefined ? { enabled: false } : { enabled: true, ...report }
        if (view === 'budget') {
          writeJson(res, 200, { schema: status.schema, version: status.version, generatedAtMs: status.generatedAtMs, teamId, stateRoot, budget })
          return
        }
      }
      writeJson(res, 200, {
        schema: status.schema,
        version: status.version,
        generatedAtMs: status.generatedAtMs,
        teamId,
        stateRoot,
        status: {
          tracing: status.tracing,
          budgets: status.budgets,
          diagnostics: status.diagnostics.filter(entry => entry.stateRoot === undefined || entry.stateRoot === stateRoot),
          notices: status.notices.filter(entry => entry.stateRoot === stateRoot),
        },
        traces,
        budget,
      })
    } catch (error: unknown) {
      const mapped = mapError(error)
      if (mapped.code === 'internal_error' || mapped.code.startsWith('budget_')) deps.warn('agent-teams: observability request failed: ' + mapped.code)
      if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
      writeError(res, mapped.status, mapped.code, mapped.message)
    }
  }
}

export function createObservabilityExportRoute(deps: ObservabilityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method_not_allowed', 'method not allowed', { allow: 'GET' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
      const teamId = (url.searchParams.get('teamId') ?? '').trim()
      if (sessionId === '' || teamId === '') {
        writeError(res, 400, 'invalid_request', 'sessionId and teamId are required')
        return
      }
      if (sessionId.length > 256 || teamId.length > 160) {
        writeError(res, 400, 'invalid_request', 'sessionId or teamId is too long')
        return
      }
      const target = await deps.resolveTeamTarget(sessionId, teamId)
      if (target === undefined) {
        writeError(res, 404, 'team_not_found', 'team not found for this caller')
        return
      }
      const format = (url.searchParams.get('format') ?? 'traces').trim().toLowerCase()
      if (format !== 'traces' && format !== 'budget') {
        writeError(res, 400, 'invalid_request', 'format must be traces or budget')
        return
      }
      const safeTeam = headerSafe(teamId)
      if (format === 'budget') {
        const text = await deps.observability.exportBudgetReport(target.stateRoot)
        if (text === undefined) {
          writeError(res, 404, 'budget_export_unavailable', 'usage budgets are not configured for this workspace')
          return
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="agent-teams-' + safeTeam + '-budget-report.json"',
        })
        res.end(text)
        return
      }
      const status = deps.observability.status()
      const parsed = parseTraceFilter(url, res, MAX_LIMIT)
      if (parsed === false) return
      const exported = await deps.observability.exportTraces(target.stateRoot, { ...parsed.exportFilter, teamId })
      if (exported === undefined) {
        writeError(res, 404, 'trace_export_unavailable', 'tracing is not enabled for this AgentTeams runtime')
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="agent-teams-' + safeTeam + '-trace-bundle.json"',
        'x-agent-teams-trace-events': String(exported.eventCount),
        'x-agent-teams-trace-schema-version': String(status.version),
      })
      res.end(exported.text)
    } catch (error: unknown) {
      const mapped = mapError(error)
      if (mapped.code === 'internal_error' || mapped.code.startsWith('budget_')) deps.warn('agent-teams: observability export failed: ' + mapped.code)
      if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
      writeError(res, mapped.status, mapped.code, mapped.message)
    }
  }
}

/** Convenience helper returning both handlers keyed by route path. */
export function createObservabilityRoutes(deps: ObservabilityRouteDeps): Record<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>> {
  return {
    [OBSERVABILITY_ROUTE_PATH]: createObservabilityRoute(deps),
    [OBSERVABILITY_EXPORT_ROUTE_PATH]: createObservabilityExportRoute(deps),
  }
}

export type { ObservabilityStatus }
