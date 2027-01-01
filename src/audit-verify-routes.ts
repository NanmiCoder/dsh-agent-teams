/** Authenticated read-only verification of the local team security audit hash chain. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { verifySecurityAudit } from './security-audit.ts'
export const AUDIT_VERIFY_ROUTE_PATH = '/plugins/dsh-agent-teams/security/audit/verify'
export interface AuditVerifyRouteDeps {
  resolveTeamTarget(sessionId: string, teamId: string): Promise<{ workspace: string; stateRoot: string; captain?: Agent } | undefined>
  warn(message: string): void
}
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
export function createAuditVerifyRoute(deps: AuditVerifyRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: { readonly principal?: { readonly kind?: string }; readonly signal?: AbortSignal }) => Promise<void> {
  return async (req, res, peer) => {
    try {
      if (peer?.signal?.aborted === true) { writeJson(res, 401, { error: 'unauthorized', code: 'unauthorized' }); return }
      if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') { writeJson(res, 403, { error: 'forbidden', code: 'forbidden' }); return }
      if (req.method !== 'GET') { res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'GET' }); res.end(JSON.stringify({ error: 'method not allowed', code: 'method_not_allowed' })); return }
      const url = new URL(req.url ?? '/', 'http://localhost')
      if ([...url.searchParams.keys()].some(key => !['sessionId', 'teamId'].includes(key))) { writeJson(res, 400, { error: 'unexpected query parameter', code: 'invalid_request' }); return }
      const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
      const teamId = (url.searchParams.get('teamId') ?? '').trim()
      if (sessionId === '' || teamId === '' || sessionId.length > 256 || teamId.length > 256) { writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' }); return }
      const target = await deps.resolveTeamTarget(sessionId, teamId)
      if (target === undefined) { writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' }); return }
      // Verification reads the workspace-wide hash chain and anchor; the response contains integrity metadata, never raw audit records or secrets.
      const verification = verifySecurityAudit(target.stateRoot)
      writeJson(res, 200, { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: Date.now(), ok: verification.ok, status: verification.status, algorithm: verification.algorithm, verification })
    } catch (error: unknown) {
      deps.warn('agent-teams: audit verification failed (' + (error instanceof Error ? error.name : 'unknown') + ')')
      writeJson(res, 500, { error: 'audit verification failed', code: 'internal_error' })
    }
  }
}
