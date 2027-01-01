# Per-agent controls backend contract (AgentTeams v0.3.0)

Status: implemented backend for per-agent messaging, stop, retry, eligibility snapshots and idempotency. This document is the integration contract for the Web UI and the captain tools. No client code is specified here.

## Public surfaces

### Authenticated Web routes

All routes are registered as exact paths under the existing authenticated plugin surface (`authenticatedWebRoutes`): missing authentication is `503`, rejected authentication `401`/`403`. Request bodies are JSON up to 1 MB. Responses are JSON with `content-type: application/json; charset=utf-8` and `cache-control: no-store`.

| Method and exact path | Purpose |
| --- | --- |
| `GET /plugins/dsh-agent-teams/agent-controls?sessionId=…&teamId=…&messageLimit=…` | Read-only per-agent controls snapshot. |
| `POST /plugins/dsh-agent-teams/message` | Existing direct user message to a member or `captain`; now accepts optional `requestId`. |
| `POST /plugins/dsh-agent-teams/stop-member` | Stop only one member's unfinished work. |
| `POST /plugins/dsh-agent-teams/retry-task` | Retry one failed/cancelled task. |
| `POST /plugins/dsh-agent-teams/retry-member` | Retry every eligible task assigned to one member. |

Do not add a trailing slash to any path. Wrong HTTP methods on these five routes return `405` with `Allow` and an empty body. `sessionId` and `teamId` are resolved against the live captain/team; a missing or foreign team returns `404 {code:'team_not_found'}` before runtime access.

POST bodies:

- `message`: `{ sessionId, teamId, to, content, requestId? }`. `to` is an active member name or the literal `captain`. `to` and `content` are trimmed; empty values return `400 {code:'invalid_request'}`.
- `stop-member`: `{ sessionId, teamId, memberName, reason?, requestId? }`.
- `retry-task`: `{ sessionId, teamId, taskId, reason?, requestId? }`.
- `retry-member`: `{ sessionId, teamId, memberName, reason?, requestId? }`.

Non-string optional `reason`/`requestId` returns `400 {code:'invalid_reason' | 'invalid_request_id'}`. Missing/blank `memberName` returns `400 invalid_member`; missing/blank `taskId` returns `400 invalid_task`. `messageLimit` is decimal digits only, integer 1–500; default 100. Invalid values return `400 {code:'invalid_message_limit'}`. Unknown runtime failures return `500 {error:<generic operation message>,code:'internal_error'}`; internal exception text/paths are logged, never sent to the browser.

### Captain-only AI tools

Four new v0.3 tools are in `TEAM_TOOL_NAMES` (24 total including the captain-only control-center tool) and never in `MEMBER_TOOL_NAMES` (members keep four tools). They require the active captain session and its current team.

- `agent_teams_agent_controls({ message_limit? })` — read-only snapshot with snake_case fields.
- `agent_teams_stop_member({ member_name, reason?, request_id? })`.
- `agent_teams_retry_task({ task_id, reason?, request_id? })`.
- `agent_teams_retry_member({ member_name, reason?, request_id? })`.

Existing `agent_teams_send_message` remains the captain/member mailbox tool; it was not replaced. UI/direct user messages use the shared runtime path documented below.

The model-facing captain protocol now tells captains to inspect controls first, directs guidance to one member, stop only that member when asked, retry failed/cancelled work explicitly, and never bypass paused/halted/staged gates.

## Idempotency and receipts

Optional `requestId` / `request_id` is a non-empty string of at most 128 characters matching `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`. Values are not trimmed: whitespace invalidates them. `undefined`/`null` means no idempotency key; omitted keys are never deduplicated.

With a key, the first response is stored as a durable receipt on the team (`TeamState.controlReceipts`, bounded to the newest 100) under the same per-team lock as the mutation. It survives host/app restart and is included in existing team state validation. A new request with the same key, action and semantic payload returns the stored response with `replayed: true` and performs no second mutation, dispatch, cancel or notification. `requestId` is tracked across actions for one team: reusing it for another action or changed payload returns `409 code:'idempotency_conflict'`, with `details.requestId`. Corrupt receipt JSON returns `500 code:'receipt_corrupt'`. Receipts older than the newest 100 are evicted, so a very late replay can execute again; use fresh unique keys for new user intents.

Fingerprints use trimmed semantic fields: message `{to,content}`; stop `{memberName,reason}`; task retry `{taskId,reason}`; member retry `{memberName,reason}`. A blank/omitted `reason` normalizes to the same empty reason. `reason` on retries qualifies the intent/deduplication fingerprint and is not a durable task evidence field; retry clears automatic retry budget metadata. On `stop-member`, the trimmed reason (or a default stop message) is written to each cancelled task's `output`.

### Error envelope

Typed control failures are HTTP `{ error: <human message>, code?: <stable code>, revision?: <team runtime revision>, details?: <object> }` with status `400`, `404`, `409`, or `500`. `revision` appears where a runtime revision is relevant. Codes clients should branch on: `invalid_request`, `invalid_request_id`, `invalid_reason`, `invalid_message_limit`, `invalid_member`, `invalid_task`, `team_not_found`, `team_staged`, `team_halted`, `team_not_running`, `member_not_found`, `member_stopping`, `member_removed`, `no_retryable_tasks`, `task_not_found`, `task_completed`, `task_running`, `task_pending`, `task_reassigning`, `assignee_missing`, `captain_assignee`, `assignee_unavailable`, `dependencies_unsatisfied`, `quality_contract_violation`, `idempotency_conflict`, `interrupt_failed`, `receipt_corrupt`, `internal_error`.

For direct message state failures (`staged`, `halted`, missing member/team), the legacy message strings remain; the new route still exposes `code`/`revision` when the runtime supplied them. Pin the HTTP status and message where existing tests already depend on legacy direct-message responses.

## Snapshot: `GET agent-controls` (camelCase) and AI mapping

The runtime/route object is `AgentControlSnapshot`:

```ts
interface AgentControlSnapshot {
  ok: true; teamId: string; teamName: string; phase: 'staged' | 'running'
  runtime: { status: 'running'|'paused'|'partial'|'halted'|'resuming'; revision: number; epoch: number; halted: boolean; ownerRestarted: boolean; pausedAt?: number; activeMemberNames: string[] }
  members: Array<{ memberName: string; memberId: string; role?: string; status: 'idle'|'working'|'removed'; stopping: boolean; liveStatus: 'running'|'idle'|'absent'; currentTaskId?: string; stop: { eligible: boolean; disabledReasons: {code,message}[] }; retry: { eligible: boolean; disabledReasons: {code,message}[]; eligibleTaskIds: string[] } }>
  tasks: Array<{ taskId: string; subject: string; status: TaskStatus; assignee?: string; attempt: number; attemptId?: string; kind?: string; dependencies: string[]; unsatisfiedDependencies: string[]; eligible: boolean; disabledReasons: {code,message}[] }>
  messages: Array<{ id: string; from: string; to: string; content: string; ts: number; requestId?: string; taskId?: string; attemptId?: string; deliveryState: 'queued'|'sending'|'delivered'|'read'|'discarded'|'invalidated'; deliveredAt?: number; readAt?: number; discardedAt?: number; deliveryClaimedAt?: number }>
  totalMessages: number; truncatedMessages: boolean
}
```

The snapshot is computed under the team lock from persisted state plus live agent presence; it never mutates state, receipts or mailbox. `runtime.halted` overlays a halted team. `ownerRestarted` marks a process ownership change (the effective runtime then reads as paused and retry is blocked). `messageLimit` returns the most recent N messages in chronological order; `totalMessages` is the full mailbox count and `truncatedMessages` is true when older messages were omitted. Delivery state precedence: discarded → invalidated when its task attempt/target is stale → claimed/sending → delivered/read → queued. The snapshot never exposes receipt fingerprints or internal host objects.

AI tool mapping: top-level `team_id,team_name,phase,runtime_status,revision,epoch,halted,paused`; member `{member_name,status,live_status,current_task_id?,can_stop,stop_blocked_by:[code],can_retry,retry_blocked_by:[code]}`; task `{task_id,subject,status,assignee?,attempt,can_retry,retry_blocked_by:[code]}`; messages `{message_id,from,to,delivery_state,request_id?,task_id?}`; `total_messages,truncated_messages`. Use route camelCase in the client; use snake_case only for model tool results.

### Eligibility reason codes (UI disables an action and may display messages)

- Team retry gate: `team_staged`, `team_halted`, `team_not_running` (includes paused, partial or stale-owner effective pause). Retry never resumes a team.
- Task: `task_completed`, `task_running` (claimed/in_progress), `task_pending`, `task_reassigning`, `assignee_missing`, `captain_assignee`, `assignee_unavailable`, `dependencies_unsatisfied`, `quality_contract_violation` (review independence rules), plus the team gate. Only failed/cancelled tasks assigned to an active non-captain member can be retried.
- Member stop: `member_removed`, `team_staged`, `team_halted`, `no_unfinished_work`. Stop is allowed for running, paused and partial teams; it does not change global runtime status. Stop is refused for staged or halted teams. `member_stopping` is a retry blocker for a member with a pending/failed stop fence.
- Member retry: `member_removed`, team gate, `member_stopping`, and `no_retryable_tasks` when none of its assigned tasks is individually eligible. `retry.eligibleTaskIds` lists the currently eligible ones; skipped tasks explain why.

## Direct message (`POST message`, runtime `sendDirectMessage`)

Body fields above. `to:'captain'` steers the live captain with a `[AgentTeams direct message from user]` prompt. A member target must be active and not removed; the mailbox message is appended for durable pickup, associated with its current open claimed/in_progress task and attempt when present. Delivery to a live member attempts a step-boundary steer through the existing dispatch boundary; offline/failed dispatch is accepted as durable queued mail and `delivered:false`, `deliveryState:'queued'`. `delivered:true` sets `deliveryState:'delivered'`; the member marks it read when consumed. Sending while `paused`/`partial` selectively admits only this member (plus already admitted teammates) as `runtimeControl.status='partial'`, bumps revision and returns `selectiveWake:true`; other paused members stay asleep. Staged/halted teams reject messages. Receipt is written before external dispatch; an exact replay does not deliver again. Response: `{ok:true,messageId,delivered,selectiveWake,requestId?,deliveryState,replayed?}`. Retrofit: existing clients that omit `requestId` keep prior behavior.

## Stop member (`POST stop-member`, runtime `stopMember`, tool `agent_teams_stop_member`)

Inputs: `memberName` trimmed active non-captain name; optional trimmed reason and requestId.

Atomic durable phase (one team lock): validate team/member; find every task assigned to that member in `pending`, `claimed` or `in_progress`; mark them `cancelled` through `cancelUnfinishedTask` (no `attemptId`, stale `retryAfter` removed, output = reason or `Stopped for member "<name>" from the user control.`); discard unread mailbox messages for that member (record `discardedMessageIds`); set `member.stopping=true` and durable status `idle` (fences new dispatch); if runtime is `partial`, remove this member from `activeMemberNames` and resume.startedMemberNames, increment revision, preserve other admitted teammates; write provisional receipt and team. Other members and their tasks/mail are untouched. Team halt/pause state is not toggled; a `partial` team remains partial while others run.

External phase (outside lock): resolve live agent by member id; if live status is `running`, call `cancel({kind:'user'},{keepInbox:true})`, record `interrupted:true`; always drain that child's subagent descendants via the captain anchor; deliver one queued durable control notice through host FIFO followup (not steer) that lists cancelled task ids and says not to continue them; `notified` reflects accepted delivery. Other members are never cancelled or messaged.

Final durable phase (team lock): refresh team; delete `member.stopping`, ensure member idle; store final response and receipt; write team. Result: `{ok:true,teamId,memberName,requestId?,replayed:false,cancelledTasks:[{taskId,subject,previousStatus,previousAttempt,previousAttemptId?}],cancelledCount,discardedMessageIds,interrupted,notified,runtime:{status,revision,epoch}}`.

Failure recovery: if interruption/drain/notice throws after cancellation committed, provisional receipt is removed if possible and the call returns `409 code:'interrupt_failed'` with `details:{teamId,memberName,cancelledTasks}`. The tasks remain cancelled and `stopping` remains true, so retry refuses with `member_stopping`. Retrying the SAME stop intent (same requestId, or any matching stop call) finishes cleanup and notice for the already-stopping member; its final `cancelledCount` can be 0 and it clears the fence. A first call to an already-idle member with no open work succeeds with zero cancellations plus a notice. Stop response shown by AI maps task ids to `cancelled_task_ids`, counts and `runtime_status`.

## Retry task (`POST retry-task`, runtime `retryTask`, tool `agent_teams_retry_task`)

`taskId` trimmed; optional reason/requestId. Only a running, non-halted, non-staged, current-owner team is eligible. Target task must exist and be retryable: failed or cancelled, assigned to an active non-captain member, not reassigning, every dependency exists with status `completed` (failed/cancelled/pending/running or missing dependencies remain unsatisfied and block retry), and valid under review-independence quality gates. Pending, completed and claimed/in_progress tasks return `409` with the first blocker code and `details.disabledReasons`. Unknown task `404 task_not_found`; absent/wrong-assignee member references return their corresponding 409 codes.

Atomic reset under lock: invalidate the old attempt (new handoff identity, status pending, assignee retained, attemptId removed), clear prior result evidence (`output`, `verdict`, `findings`, `changedPaths`, `acceptanceResults`, `commandsRun`, `reviewedAttempt`), clear automatic retry budget fields (`retryCount`, `retryReason`, `retryCode`, `retryAfter`) and handoff progress, write provisional receipt and durable state. The old attempt_id/handoff is revoked immediately: late updates from it are rejected. After commit, ask the scheduler to `kickMember` once for that member; if the member/team is unavailable or gates do not allow dispatch, the task remains durably pending for later scheduling. `started` is true only when the task is now claimed/in_progress with a fresh attemptId. The persistent attempt counter never decreases; the first new scheduler activation increments it (e.g. failed attempt 1 → retry -> attempt 2). Response: `{ok:true,teamId,requestId?,replayed:false,task:{taskId,subject,previousStatus,previousAttempt,previousAttemptId?,status,assignee,attempt,attemptId?,started}}`. A replay returns the final stored response with `replayed:true` and does not kick again.

## Retry member (`POST retry-member`, runtime `retryMember`, tool `agent_teams_retry_member`)

`memberName` trimmed active non-captain name; optional reason/requestId. Under one lock validates the running team gate and active member (not removed), refuses a `member.stopping` fence, then evaluates every task assigned to that member. Eligible failed/cancelled tasks are reset atomically as above; ineligible tasks remain unchanged and are reported in `skipped:[{taskId,subject,status,code,message}]`. No eligible task (including a member with only completed/running/pending/gate-blocked work) returns `409 code:'no_retryable_tasks'` with `details.skipped` and mutates nothing. After commit kick that member once; result `{ok:true,teamId,memberName,requestId?,replayed:false,retried:[RetriedTaskSnapshot],skipped,startedCount}`. `startedCount` counts tasks observed claimed/in_progress on fresh attempts after the kick. Other assignees are untouched. Replays return final stored response with `replayed:true` and no second kick.

## Durability, concurrency and limits

- All mutations use the existing per-team lock and atomic team/mailbox persistence. Receipts are part of TeamState and validated on read; old state without `controlReceipts` remains valid. Mailbox idempotency is carried by the durable message/receipt and delivery lease, not an in-memory map.
- Receipt history per team: newest 100 across all four control actions. Request ids max 128 chars; mailbox snapshot default 100, max 500. Team members max existing config bound; stop cancels all unfinished tasks of the chosen member (no separate per-call task cap beyond team limits).
- Delivery is host-backed: `interrupted`/`notified` are reported honestly as booleans, not guarantees that a model stopped reasoning or read the notice. A failed notice does not undo cancellation. Terminal task updates from stale attempts are already rejected by the runtime capability checks.
- Retry is not a resurrect-completed-task or resume-team operation; use reassign/takeover or the explicit resume/approval flows for those. Stop is not team pause/halt/delete. Stopping a member while their task is pending cancels it too; retry can later reset failed/cancelled work.
- Snapshot live status depends on the host agent registry in the current process; after a restart an agent may be `absent` while its persisted tasks/messages remain inspectable. No background polling is introduced by these routes; callers refresh explicitly or use their existing team stream.
- `reason` on retry calls is not persisted as task text or shown in the snapshot; it participates in the idempotency fingerprint. Stop reason is persisted only on cancelled tasks' `output`.

## Files and verification

Backend modules: `src/control-error.ts`, `src/control-receipts.ts`, `src/agent-controls.ts`, `src/agent-control-routes.ts`; integrated through `src/runtime-control.ts`, `src/state.ts`, `src/types.ts`, `src/tools.ts`, `src/tool-names.ts`, `src/index.ts`. Tests: `scripts/agent-controls.test.mjs` (unit/runtime/scheduler), `scripts/agent-controls-integration.test.mjs` (real tool host + auth route harness). No client source was edited by this backend task.
