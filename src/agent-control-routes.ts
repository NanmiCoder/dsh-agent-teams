/**
 * Authenticated web handlers for per-agent controls (direct message, controls
 * snapshot, stop member, retry task, retry member). Kept separate from the
 * host plugin wiring so the exact handlers can be exercised through the real
 * WebRouteHost authentication wrapper in tests.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RuntimeControlError } from './control-error.ts'
import { readJsonRequest, RequestBodyError } from './web-routes.ts'

export type ControlRouteTarget = { workspace: string; stateRoot: string; captain?: Agent }

export interface AgentControlRouteRuntime {
  sendDirectMessage(input: { workspace: string; teamId: string; captain?: Agent; to: string; content: string; requestId?: string; signal?: AbortSignal }): Promise<unknown>
  stopMember(input: { workspace: string; teamId: string; memberName: string; reason?: string; requestId?: string; captain?: Agent; signal?: AbortSignal }): Promise<unknown>
  retryTask(input: { workspace: string; teamId: string; taskId: string; reason?: string; requestId?: string; captain?: Agent; signal?: AbortSignal }): Promise<unknown>
  retryMember(input: { workspace: string; teamId: string; memberName: string; reason?: string; requestId?: string; captain?: Agent; signal?: AbortSignal }): Promise<unknown>
  agentControls(input: { workspace: string; teamId: string; messageLimit?: number }): Promise<unknown>
}

export interface AgentControlRoutesDeps {
  readonly runtime: AgentControlRouteRuntime
  readonly resolveTeamTarget: (sessionId: string, teamId: string) => Promise<ControlRouteTarget | undefined>
  readonly warn: (message: string) => void
}

export interface AgentControlRoute { readonly path: string; readonly label: string; readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }

export const AGENT_CONTROL_ROUTE_PATHS = [
  '/plugins/dsh-agent-teams/message',
  '/plugins/dsh-agent-teams/agent-controls',
  '/plugins/dsh-agent-teams/stop-member',
  '/plugins/dsh-agent-teams/retry-task',
  '/plugins/dsh-agent-teams/retry-member',
] as const

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

function writeJsonError(res: ServerResponse, status: number, message: string, extra?: Record<string, unknown>): void {
  writeJson(res, status, { error: message, ...extra })
}

function writeControlError(res: ServerResponse, error: unknown, fallbackMessage: string): void {
  if (error instanceof RuntimeControlError) {
    const extra: Record<string, unknown> = {}
    if (error.revision !== undefined) extra['revision'] = error.revision
    if (error.code !== undefined) extra['code'] = error.code
    if (error.details !== undefined) extra['details'] = error.details
    writeJsonError(res, error.status, error.message, extra)
    return
  }
  // Unexpected exceptions may contain host paths or secrets: log only, expose a stable generic message.
  writeJsonError(res, 500, fallbackMessage, { code: 'internal_error' })
}

export function createAgentControlRoutes(deps: AgentControlRoutesDeps): AgentControlRoute[] {
  const { runtime } = deps
  const readPostTarget = async (req: IncomingMessage, res: ServerResponse): Promise<{ payload: Record<string, unknown>; sessionId: string; teamId: string; target: ControlRouteTarget } | undefined> => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return undefined
    }
    let payload: Record<string, unknown>
    try {
      payload = await readJsonRequest(req)
    } catch (error: unknown) {
      writeJsonError(res, error instanceof RequestBodyError ? error.status : 400, error instanceof Error ? error.message : 'invalid request body')
      return undefined
    }
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
    const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : ''
    if (sessionId === '' || teamId === '') {
      writeJsonError(res, 400, 'sessionId and teamId are required', { code: 'invalid_request' })
      return undefined
    }
    const target = await deps.resolveTeamTarget(sessionId, teamId)
    if (target === undefined) {
      writeJsonError(res, 404, 'team not found for this captain', { code: 'team_not_found' })
      return undefined
    }
    return { payload, sessionId, teamId, target }
  }
  const optionalStringField = (payload: Record<string, unknown>, key: 'reason' | 'requestId', res: ServerResponse): boolean => {
    if (payload[key] !== undefined && typeof payload[key] !== 'string') {
      writeJsonError(res, 400, key + ' must be a string', { code: key === 'reason' ? 'invalid_reason' : 'invalid_request_id' })
      return false
    }
    return true
  }
  const optionalString = (payload: Record<string, unknown>, key: 'reason' | 'requestId'): string | undefined => (typeof payload[key] === 'string' ? payload[key] : undefined)

  return [
    {
      path: AGENT_CONTROL_ROUTE_PATHS[0], label: 'agent-teams: message route',
      async handler(req, res) {
        const parsed = await readPostTarget(req, res)
        if (parsed === undefined) return
        const to = typeof parsed.payload['to'] === 'string' ? parsed.payload['to'].trim() : ''
        const content = typeof parsed.payload['content'] === 'string' ? parsed.payload['content'].trim() : ''
        if (to === '' || content === '') {
          writeJsonError(res, 400, 'to and content are required', { code: 'invalid_request' })
          return
        }
        if (!optionalStringField(parsed.payload, 'requestId', res)) return
        const requestId = optionalString(parsed.payload, 'requestId')
        try {
          const result = await runtime.sendDirectMessage({ workspace: parsed.target.workspace, teamId: parsed.teamId, captain: parsed.target.captain, to, content, ...requestId === undefined ? {} : { requestId } })
          writeJson(res, 200, result)
        } catch (error: unknown) {
          deps.warn(`agent-teams: direct message failed for ${parsed.teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to send direct message')
        }
      },
    },
    {
      path: AGENT_CONTROL_ROUTE_PATHS[1], label: 'agent-teams: agent-controls route',
      async handler(req, res) {
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
          res.end()
          return
        }
        const url = new URL(req.url ?? '/', 'http://x')
        const sessionId = url.searchParams.get('sessionId')?.trim() ?? ''
        const teamId = url.searchParams.get('teamId')?.trim() ?? ''
        if (sessionId === '' || teamId === '') {
          writeJsonError(res, 400, 'sessionId and teamId are required', { code: 'invalid_request' })
          return
        }
        const rawLimit = url.searchParams.get('messageLimit')
        let messageLimit: number | undefined
        if (rawLimit !== null) {
          if (!/^[0-9]+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 500) {
            writeJsonError(res, 400, 'messageLimit must be an integer from 1 to 500', { code: 'invalid_message_limit' })
            return
          }
          messageLimit = Number(rawLimit)
        }
        const target = await deps.resolveTeamTarget(sessionId, teamId)
        if (target === undefined) {
          writeJsonError(res, 404, 'team not found for this captain', { code: 'team_not_found' })
          return
        }
        try {
          const result = await runtime.agentControls({ workspace: target.workspace, teamId, ...messageLimit === undefined ? {} : { messageLimit } })
          writeJson(res, 200, result)
        } catch (error: unknown) {
          deps.warn(`agent-teams: controls snapshot failed for ${teamId}: ${String(error)}`)
          writeControlError(res, error, 'failed to read agent controls')
        }
      },
    },
    {
      path: AGENT_CONTROL_ROUTE_PATHS[2], label: 'agent-teams: stop-member route',
      async handler(req, res) {
        const parsed = await readPostTarget(req, res)
        if (parsed === undefined) return
        const memberName = typeof parsed.payload['memberName'] === 'string' ? parsed.payload['memberName'].trim() : ''
        if (memberName === '') { writeJsonError(res, 400, 'memberName is required', { code: 'invalid_member' }); return }
        if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res)) return
        const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined
        const requestId = optionalString(parsed.payload, 'requestId')
        try {
          const result = await runtime.stopMember({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, memberName, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } })
          writeJson(res, 200, result)
        } catch (error: unknown) {
          deps.warn(`agent-teams: stop member failed for ${parsed.teamId}/${memberName}: ${String(error)}`)
          writeControlError(res, error, 'failed to stop member')
        }
      },
    },
    {
      path: AGENT_CONTROL_ROUTE_PATHS[3], label: 'agent-teams: retry-task route',
      async handler(req, res) {
        const parsed = await readPostTarget(req, res)
        if (parsed === undefined) return
        const taskId = typeof parsed.payload['taskId'] === 'string' ? parsed.payload['taskId'].trim() : ''
        if (taskId === '') { writeJsonError(res, 400, 'taskId is required', { code: 'invalid_task' }); return }
        if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res)) return
        const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined
        const requestId = optionalString(parsed.payload, 'requestId')
        try {
          const result = await runtime.retryTask({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, taskId, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } })
          writeJson(res, 200, result)
        } catch (error: unknown) {
          deps.warn(`agent-teams: retry task failed for ${parsed.teamId}/${taskId}: ${String(error)}`)
          writeControlError(res, error, 'failed to retry task')
        }
      },
    },
    {
      path: AGENT_CONTROL_ROUTE_PATHS[4], label: 'agent-teams: retry-member route',
      async handler(req, res) {
        const parsed = await readPostTarget(req, res)
        if (parsed === undefined) return
        const memberName = typeof parsed.payload['memberName'] === 'string' ? parsed.payload['memberName'].trim() : ''
        if (memberName === '') { writeJsonError(res, 400, 'memberName is required', { code: 'invalid_member' }); return }
        if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res)) return
        const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined
        const requestId = optionalString(parsed.payload, 'requestId')
        try {
          const result = await runtime.retryMember({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, memberName, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } })
          writeJson(res, 200, result)
        } catch (error: unknown) {
          deps.warn(`agent-teams: retry member failed for ${parsed.teamId}/${memberName}: ${String(error)}`)
          writeControlError(res, error, 'failed to retry member')
        }
      },
    },
  ]
}