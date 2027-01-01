/** Authenticated read-only member security and audit snapshot route. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AgentTeamsRuntime } from './tools.ts'

export const SECURITY_ROUTE_PATH = '/plugins/dsh-agent-teams/security'
export interface SecurityRouteDeps {
  readonly runtime: Pick<AgentTeamsRuntime, 'securitySnapshot'>
  resolveTeamTarget(sessionId: string, teamId: string): Promise<{ workspace: string; stateRoot: string } | undefined>
  warn(message: string): void
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

export function createSecurityRoute(deps: SecurityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' }); return }
    let query: URLSearchParams
    try { query = new URL(req.url ?? '/', 'http://localhost').searchParams } catch { writeJson(res, 400, { error: 'invalid request URL', code: 'invalid_request' }); return }
    const sessionId = (query.get('sessionId') ?? '').trim()
    const teamId = (query.get('teamId') ?? '').trim()
    if (sessionId === '' || teamId === '') { writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' }); return }
    let limit = 100
    const rawLimit = query.get('limit')
    if (rawLimit !== null) {
      if (!/^\d{1,4}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 500) { writeJson(res, 400, { error: 'limit must be an integer from 1 to 500', code: 'invalid_limit' }); return }
      limit = Number(rawLimit)
    }
    try {
      const target = await deps.resolveTeamTarget(sessionId, teamId)
      if (target === undefined) { writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' }); return }
      const snapshot = await deps.runtime.securitySnapshot({ workspace: target.workspace, teamId, limit })
      writeJson(res, 200, snapshot)
    } catch (error: unknown) {
      deps.warn(`agent-teams: security snapshot failed: ${String(error)}`)
      writeJson(res, 500, { error: 'security snapshot is unavailable', code: 'internal_error' })
    }
  }
}
