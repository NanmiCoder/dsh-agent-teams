# Resource governor integration contract (AgentTeams v0.3.0)

Status: pure domain engine implemented in **src/resource-governor.ts** with focused tests in **scripts/resource-governor.test.mjs**. Integration into host telemetry, timers, member control and persistence belongs to **t7**; this task changes no existing runtime/shared file and no client file.

## 1. Scope and guarantees

The governor is a framework-agnostic, pure, deterministic state machine. It performs no I/O, reads no clock, starts no timers, never calls the host and never stops a member by itself.

What it guarantees:

- Validated team defaults plus per-member overrides for optional token, estimated-cost, wall-time and stall budgets.
- Idempotent per-member usage accounting across the four explicit token categories; replay and checkpoint restore cannot double-count.
- Deterministic ok / warning / exhausted states with explicit canonical reasons: token, cost, wall, stalled.
- Exact comparisons at equality boundaries, including exact decimal cost arithmetic (no floating-point drift).
- Monotonic logical time: backward host clock readings are clamped, never rewound; forward jumps are observed immediately.
- On exhaustion, one member-scoped action proposal (stop_member) naming only the offending member and its current task id. Unrelated members are never targeted.
- Terminal members never produce action proposals; reset starts a new budget epoch while retaining event-id memory.

What it does NOT guarantee or perform:

- It does not stop, pause, cancel or steer any agent. t7 must execute the proposed action against exactly action.target.memberId and nothing else.
- It is not a provider billing statement, price lookup, tokenizer or cost predictor. Cost is always an estimate from caller-supplied explicit rates and reported token counts; missing rates never imply a price.
- It does not decide whether a heartbeat is truthful. t7 must send heartbeats only for genuine member/session liveness evidence, never merely because its own timer fired.
- It does not add an OS sandbox, worktree isolation, process containment or preemption guarantee. Those are separate mechanisms verified separately.
- It does not persist itself. Use exportState / ResourceGovernor.restore with the durable layer (t5).

## 2. Module exports

Import in backend source with **./resource-governor.ts** (the repository rewrites extensions on build to **lib/resource-governor.js** / **lib/types/resource-governor.d.ts**).

Main exports:

- **ResourceGovernor** - stateful facade. All mutating calls take explicit timestamps.
- **resolveGovernorBudget(config, memberId)** - pure effective-budget resolution; validates config.
- **validateGovernorConfig(config)** - throws ResourceGovernorConfigError on invalid config.
- **ResourceGovernorConfigError** - code invalid_config, path identifies the offending field.
- **ResourceGovernorInputError** - code invalid_input; malformed imperative calls or corrupt restore state.
- Constants: **TOKEN_CATEGORIES**, **BUDGET_REASONS**, **MEMBER_OUTCOMES**, **DEFAULT_WARNING_RATIO** (0.8), **GOVERNOR_STATE_VERSION** (1).
- All interfaces/types: config, status, cost estimate, action proposal, snapshot, tick result, event inputs/results and serialized checkpoint types.

## 3. Configuration

~~~ts
interface ResourceGovernorConfig {
  teamDefaults?: BudgetLimits
  members?: Record<string, BudgetLimits>       // per-member overrides
  modelRates?: Record<string, ModelRate>       // explicit USD per 1M tokens
  warningRatio?: number                        // 0 < ratio < 1, default 0.8
}
interface BudgetLimits {
  maxTokens?: number | null                    // positive safe integer
  maxCostUsd?: number | null                   // positive finite number, requires explicit modelRates
  maxWallTimeMs?: number | null                // positive safe integer
  stallTimeoutMs?: number | null               // positive safe integer
  stallGraceMs?: number | null                 // positive safe integer; default 0
}
interface ModelRate {
  inputUsdPerMillion: number                   // required, explicit, finite, >= 0 (0 is free)
  outputUsdPerMillion: number                  // required, explicit, finite, >= 0
  cacheReadUsdPerMillion?: number              // optional; omitted means cacheRead tokens are unpriced
  cacheWriteUsdPerMillion?: number             // optional; omitted means cacheWrite tokens are unpriced
}
~~~

Resolution rules:

- A member override field that is a number replaces the team default; **undefined inherits**; **null disables** that dimension for the member even when the team default enables it.
- A member override can enable a dimension the team defaults disable.
- Omitted or null means disabled/unlimited. Zero, negative, fractional, NaN, Infinity, numeric strings and unsafe integers are rejected for all limits. warningRatio must be strictly between 0 and 1.
- **maxCostUsd requires modelRates with at least one explicit model entry**, for team defaults and for any member override. Otherwise ResourceGovernorConfigError is thrown with the offending path (for example teamDefaults.maxCostUsd or members.alice.maxCostUsd). Prices are never inferred.
- Unknown top-level config keys, unknown budget fields (for example maxToken instead of maxTokens), unknown rate fields, empty model/member ids and malformed containers are rejected. Typos cannot silently disable budgets.
- stallTimeoutMs + stallGraceMs must stay in the safe integer range; validated for team defaults and every override.
- A member without any config entry (or auto-created on first event) receives teamDefaults. budgetFor(memberId) / resolveGovernorBudget(config, memberId) return the effective ResolvedBudget with null for disabled dimensions and 0 grace when stall detection is disabled.
- Config objects are normalized and copied at construction; later mutation of the caller's config object has no effect.

## 4. Token accounting and idempotency

Categories are non-overlapping:

| Category | Meaning | DSH tokenUsage mapping (uncached totals) |
| --- | --- | --- |
| input | uncached input tokens | uncachedInputTokens |
| output | generated output tokens | outputTokens |
| cacheRead | cache-read input tokens | cacheReadTokens |
| cacheWrite | cache-write input tokens | cacheWriteTokens |

maxTokens limits the sum of all four categories. Each category is also reported separately, per model.

Usage event:

~~~ts
interface UsageEventInput {
  id: string            // idempotency key, unique per member
  memberId: string
  taskId?: string       // current task assignment when known
  atMs: number          // finite number in [0, Number.MAX_SAFE_INTEGER]
  model: string         // model that produced this event's token usage
  tokens: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>>
}
~~~

- Event ids are scoped per member: (memberId, id) is the dedupe key. Two sessions/members can legitimately both report step id "1" without colliding. t7 must supply stable ids for each telemetry event (for example session/member + step/turn/message identity), and must not reuse the same id for different usage of the same member.
- First valid occurrence: result { accepted: true, duplicate: false, code: 'recorded', status }.
- Replay of a seen (memberId, id): result { accepted: false, duplicate: true, code: 'duplicate', status }. Token/cost totals and eventCount are unchanged; payload/model changes on the replay are ignored; duplicateEventsIgnored increments. The logical clock is not advanced by a duplicate. (If duplicateEventsIgnored matters for byte-identical comparisons, ignore that diagnostic counter; all accounting is idempotent.)
- Malformed events return { accepted: false, duplicate: false, code: 'invalid_event', message } without mutating clock, members, seen ids or accounting. Unknown categories, negative/fractional/non-finite/unsafe counts and cumulative overflow past Number.MAX_SAFE_INTEGER are rejected. A rejected id is not burned; a corrected event with that id is accepted.
- Zero-token events are valid and recorded once.
- recordUsage auto-creates an unknown member as active with baseline at the effective event time. t7 should still call registerMember when a member starts so wall time starts even before first usage.
- Usage is accounted even when the member is terminal (late telemetry for audit), but never creates an action and does not change a terminal member's task id or phase. Usage never counts as meaningful progress or heartbeat.

## 5. Cost estimate semantics (no invented prices)

- Cost is always labelled **cost.kind === 'estimate'**. No currency conversion, provider pricing lookup or default price exists.
- For each applied usage event, priced cost is computed with that event's own model rates:
  cost USD contribution = tokens * rate / 1,000,000, per category. Cache categories without an explicit rate are unpriced rather than assumed equal to input rate. Explicit 0 is a valid free rate and makes the estimate complete for that category.
- Arithmetic uses exact BigInt fixed-point units derived from the configured decimal rates and limits (costScale = maximum configured decimal scale + 6). Comparisons at the limit and warning boundary are exact; estimatedUsd is the numeric conversion while exactUsd is the trimmed exact decimal string.
- **complete** is true only when modelRates are configured and every consumed token category had an explicit rate for its event's model. **unpricedTokens** counts consumed tokens excluded from the estimate. estimatedUsd / exactUsd are null when no modelRates are configured.
- When the estimate is incomplete, estimatedUsd is a **priced lower bound**: unpriced tokens contribute nothing (they are not guessed). Cost warning/exhaustion use this lower bound. Reaching the limit with priced tokens alone is sufficient to exhaust cost; unpriced tokens alone never trigger cost exhaustion. UIs must show complete=false / unpricedTokens so users do not mistake the number for a full bill.
- Model changes: each event is priced at its own model rate. byModel reports per-model category counts. Replaying an old event id after a model change is ignored and never re-priced or double-counted. New events use the new model's rates; switching to an unconfigured model adds unpricedTokens and flips complete to false without changing already-priced cost.

## 6. States, warnings and equality boundaries

Canonical reason order is always: **token, cost, wall, stalled**.

| Dimension | Warning (band) | Exhausted (equality included) |
| --- | --- | --- |
| token | totalTokens / maxTokens >= warningRatio and totalTokens < maxTokens | totalTokens >= maxTokens |
| cost | pricedCost / maxCostUsd >= warningRatio and pricedCost < maxCostUsd | pricedCost >= maxCostUsd (exact units) |
| wall | wallTimeMs / maxWallTimeMs >= warningRatio and wallTimeMs < maxWallTimeMs | wallTimeMs >= maxWallTimeMs |
| stalled | sinceLastProgressMs >= stallTimeoutMs and not hard-stalled | hard stall condition observed (below) |

- warningRatio comparison is exact rational arithmetic; for example limit 100 at default 0.8: 79 ok, 80 warning, 99 warning, 100 exhausted, 101 exhausted. Fractional timestamps compare exactly from their decimal representation.
- state = 'exhausted' if any exhausted reason exists; else 'warning' if any warning reason exists; else 'ok'.
- reasons explains only the current state: exhausted reasons when exhausted, warning reasons when warning, empty when ok. exhaustedReasons and warningReasons are always available separately. An exhausted dimension does not also appear in warningReasons.
- warning is recoverable only for a stall warning before hard exhaustion (meaningful progress resets the progress timer). Token, cost and wall are cumulative/monotonic and do not recover without resetMember. Exhaustion of any kind is irreversible until resetMember (new epoch).
- Terminal members still report their computed budget state for audit, but are counted under summary.terminal (not ok/warning/exhausted) and never produce actions.

### Stall timeout with grace

- Only **recordProgress** (meaningful progress: completed step/tool/turn, task moved forward, substantive output) resets lastProgressAtMs and the soft stall timer. Register/reset establish the initial lastProgressAtMs baseline. Usage does not reset it.
- **recordHeartbeat** records liveness only: it never counts as meaningful progress and never clears a stall warning.
- Soft stall: now - lastProgressAtMs >= stallTimeoutMs -> warning reason stalled (if not already hard exhausted).
- Hard stall (exhausted, unless already latched): now - lastProgressAtMs >= stallTimeoutMs + stallGraceMs AND (no heartbeat has ever been recorded OR now - lastHeartbeatAtMs >= stallGraceMs). Equivalently the hard deadline is max(lastProgressAtMs + stallTimeoutMs, lastHeartbeatAtMs) + stallGraceMs.
- Consequences: a heartbeat before the soft timeout does not extend the hard deadline; a heartbeat strictly inside the grace window moves the hard deadline to heartbeat time + stallGraceMs; heartbeats arriving strictly before each new deadline can hold a member in warning indefinitely without exhaustion (the warning remains because there is no meaningful progress); once heartbeats stop, exhaustion occurs at lastHeartbeatAtMs + stallGraceMs. Heartbeats at or after the hard deadline cannot rescue the member because mutating operations latch stall exhaustion at the event timestamp before applying the activity.
- stallGraceMs omitted or 0 means exhaustion directly at stallTimeoutMs with no warning-only window (equality: elapsed == timeout is exhausted). Grace has no effect without stallTimeoutMs.
- Critical equality boundary: a heartbeat/progress event timestamped exactly at the current hard deadline latches exhaustion before the update. It must be strictly earlier to extend/reset. t7 should call recordProgress/recordHeartbeat with the actual observation time, not artificially floor it earlier.
- Latching: tick() latches hard stall for active members at the tick time; recordUsage/recordProgress/recordHeartbeat/settleMember latch for that member at the event time before applying. Once latched, stalled remains an exhausted reason until resetMember, even if later progress/heartbeat would otherwise satisfy the deadline. A read-only snapshot()/getStatus() evaluates the hard condition hypothetically but does NOT latch or advance the clock.
- If stall detection is disabled, progress/heartbeat timestamps are still recorded for observability but never create stall reasons.

## 7. Monotonic clock policy and clock jumps

- The governor holds a logical clock starting at options.nowMs (default 0). It never calls Date.now().
- Every valid mutating input timestamp t is clamped to max(clock, t). If t is behind the clock it is applied at the clock (for usage: usage still counts, timing is observed at the clock; for progress/heartbeat: timestamp updates to the current clock, never backwards). The clock is the high-water mark of all observed timestamps. Invalid events/calls do not move it.
- tick(nowMs) returns requestedNowMs, previousNowMs, clockAdjusted (true when requestedNowMs < previous clock) and nowMs (effective, = previous clock when clamped). A backwards host-clock or timer reading is reported but changes nothing else; elapsed/wall/stall never decrease, latched/exhausted reasons never clear.
- A forward clock jump is applied immediately: wall and stall conditions may jump straight to warning/exhausted on the next tick/event. t7 must tolerate wall/stall exhaustion caused by suspend/resume or clock jumps and show the observed timestamps; the governor does not try to distinguish suspend time from running time.
- Read-only snapshot(nowMs?) / getStatus(memberId, nowMs?) evaluate at max(logicalClock, nowMs) without changing clock or latching state. Omit nowMs to evaluate at the current logical clock. Passing a future time yields a hypothetical result only.
- tick(nowMs) is the timer entry point: it advances the clock, latches stall exhaustion for active members and returns the snapshot. Call it periodically, and also immediately before/after executing actions.

## 8. Member lifecycle, reset and terminal states

- Phases: active, completed, failed, cancelled. epoch starts at 0 and increments on every resetMember for an existing member.
- registerMember({ memberId, taskId?, atMs }) creates an active member with baseline atMs (clamped). Re-registering an existing active member does not reset accounting, timestamps or epoch; it may update taskId. Registering a terminal id returns its terminal status unchanged; call resetMember to reopen.
- settleMember(memberId, outcome, { atMs, taskId? }) with outcome completed | failed | cancelled latches stall at atMs, sets phase/terminalAtMs, optionally updates taskId, and returns { accepted: true, code: 'settled', status }. Unknown member -> code unknown_member; already terminal -> accepted false, code already_terminal, state untouched; malformed outcome/input -> invalid_event. Terminal members never appear in actions, regardless of budget state or elapsed time. Late usage is still counted for audit; recordProgress/recordHeartbeat return accepted false, code 'terminal' and do not change timestamps.
- resetMember(memberId, { atMs, taskId? }) starts a new budget epoch: zeroes token categories, totalTokens, byModel, eventCount, duplicatesIgnored, costUnits, unpricedTokens; clears lastModel, lastHeartbeatAtMs, terminalAtMs, terminal phase, stalled latch and all warning/exhaustion; sets startedAtMs = lastProgressAtMs = effective atMs; preserves taskId unless taskId is provided (string sets, null clears); increments epoch for an existing member. An unknown member id creates a fresh active member with epoch 0.
- Reset retains the seenEventIds set from all previous epochs. Replaying an old event after reset returns duplicate and cannot double-count into the new epoch. New usage must use new event ids. Memory for seen ids therefore grows for the lifetime of a governor instance/checkpoint; t7 can discard a governor checkpoint once a member is permanently retired, but must not reuse old event ids in a new governor for the same telemetry.
- Action proposal ids are stop-member:<memberId>:epoch-<epoch>. They are stable across ticks within an epoch and change after reset.

## 9. Action proposals and isolation

An active member whose computed state is exhausted yields exactly one proposal per tick/snapshot, sorted with members by memberId:

~~~ts
interface BudgetActionProposal {
  id: string                                // stop-member:<memberId>:epoch-<epoch>
  kind: 'stop_member'
  scope: 'member'
  target: { memberId: string; taskId: string | null }
  reasons: BudgetReason[]                   // exhausted reasons only, canonical order
  proposedAtMs: number                      // evaluation time (effective nowMs)
  summary: string
}
~~~

- target contains only the offending member and its current task id (null when unknown). The proposal is never team-scoped and never lists unrelated members. t7 must apply a proposal only to target.memberId/taskId; it must not stop, pause, cancel, disable or reduce budgets of other members. Exhaustion of one member has no effect on other members' statuses, budgets, usage, timing or actions.
- Member statuses and snapshots are immutable-by-copy: returned objects can be mutated by callers without changing governor state. exportState returns defensive copies.
- action.id is stable while the member stays in the same epoch/exhaustion, so t7 can dedupe repeated proposals. The proposal is recomputed on every tick while the member is active and exhausted; the governor does not remember acknowledgement. Once t7 settles the member terminal, proposals stop. Calling resetMember before t7 has enforced the stop starts a new epoch (old stop action id no longer valid); t7 should enforce budget stops promptly rather than resetting exhausted members implicitly.

## 10. Snapshot, tick and checkpoint APIs

~~~ts
class ResourceGovernor {
  constructor(config?: ResourceGovernorConfig, options?: { nowMs?: number })
  readonly nowMs: number
  budgetFor(memberId: string): ResolvedBudget
  registerMember(input: { memberId: string; taskId?: string; atMs: number }): MemberBudgetStatus
  recordUsage(event: UsageEventInput): UsageRecordResult
  recordProgress(event: { memberId: string; taskId?: string; atMs: number }): ActivityResult
  recordHeartbeat(event: { memberId: string; taskId?: string; atMs: number }): ActivityResult
  settleMember(memberId: string, outcome: 'completed' | 'failed' | 'cancelled', input: { atMs: number; taskId?: string }): SettleResult
  resetMember(memberId: string, input: { atMs: number; taskId?: string | null }): MemberBudgetStatus
  tick(nowMs: number): GovernanceTickResult
  snapshot(nowMs?: number): GovernanceSnapshot
  getStatus(memberId: string, nowMs?: number): MemberBudgetStatus | undefined
  exportState(): SerializedGovernorState
  static restore(config: ResourceGovernorConfig, state: SerializedGovernorState): ResourceGovernor
}
~~~

Error handling contract:

- Config validation / constructor / validateGovernorConfig / resolveGovernorBudget: throw ResourceGovernorConfigError with path. Catch at config load and surface a user-facing configuration error; do not silently drop budgets.
- Imperative calls (registerMember, resetMember, tick, snapshot/getStatus with invalid nowMs or memberId, bad options): throw ResourceGovernorInputError. These indicate host programming errors.
- Passive telemetry (recordUsage, recordProgress, recordHeartbeat, settleMember malformed input): never throw for malformed payloads; return accepted false with code invalid_event / unknown_member / already_terminal / terminal. t7 can log/audit the rejection and keep running.

MemberBudgetStatus fields:

- Identity/lifecycle: memberId, taskId (string|null), phase, terminal, epoch.
- State: state (ok|warning|exhausted), reasons, exhaustedReasons, warningReasons.
- budget: resolved maxTokens, maxCostUsd, maxWallTimeMs, stallTimeoutMs, stallGraceMs, warningRatio (null = disabled).
- usage: totalTokens, tokensByCategory, byModel { totalTokens, tokensByCategory }, eventCount, duplicateEventsIgnored, lastModel.
- cost: { kind: 'estimate', estimatedUsd, exactUsd, limitUsd, complete, unpricedTokens }.
- timing: startedAtMs, observedAtMs, wallTimeMs, lastProgressAtMs, sinceLastProgressMs, lastHeartbeatAtMs, sinceLastHeartbeatMs, terminalAtMs.

GovernanceSnapshot: { nowMs, members: MemberBudgetStatus[] (sorted by memberId), actions: BudgetActionProposal[], summary: { ok, warning, exhausted, terminal } }. summary ok/warning/exhausted count active members by state; terminal counts terminal members regardless of their computed budget state. GovernanceTickResult adds requestedNowMs, previousNowMs, clockAdjusted.

Checkpoint:

- exportState() returns a JSON-safe SerializedGovernorState: version 1, costScale, clockMs, sorted members with all counters, costUnits as an exact integer string, byModel, stalledExhausted, seenEventIds sorted. It is deterministic for identical operation sequences. JSON.stringify/parse round-trips safely.
- ResourceGovernor.restore(config, state) validates version, costScale, clock/member invariants, token sums, byModel consistency and cost integer string, rebuilding internal Maps/Sets/BigInt. Corrupt or incompatible state throws ResourceGovernorInputError with 'Invalid governor state'.
- costScale is derived from the configuration's explicit rate and cost-limit decimal scales. Restore requires the same costScale (same/equivalent precision config); restoring under a config with different costScale is rejected rather than silently reinterpreting cost units. Other limits may be reconfigured with the same costScale if desired (already accumulated usage is then evaluated against the new limits).
- Persist the checkpoint with the team's durable state (t5) together with config; after crash/resume restore before feeding new telemetry so event-id dedupe and latched exhaustion survive.

## 11. t7 integration checklist

1. Build a ResourceGovernor from the team's validated template/runtime budget config when the team runtime starts (or restore its checkpoint first). Keep config validation errors visible to the caller. A team with no budgets uses an empty config and behaves as unlimited/ok except for audit reporting.
2. On member start/assignment: governor.registerMember({ memberId, taskId, atMs: hostNow }). If the member is intentionally restarted for a new budget period (retry/reassignment), call resetMember with the new task id and new epoch timestamp.
3. Feed telemetry deltas as usage events with stable per-member ids, the event's effective model id, the observation timestamp and token counts mapped as in section 4. DSH tokenUsage projections are cumulative: compute deltas against the last ingested snapshot and derive stable ids, or persist and restore the governor so replays are ignored. Never emit one event per poll with the same cumulative total.
4. Call recordProgress only on meaningful progress (completed turn/step/tool result, substantive assistant output, task state transitions), not on mere polling or token dribble. Call recordHeartbeat only when the member/session itself provides liveness evidence (stream/heartbeat signal), not on host timer ticks. Use the actual observation time.
5. Run a periodic timer that calls tick(hostNowIntegerOrFiniteMs). Web UI can poll snapshot(now) read-only or reuse the last tick result; do not use snapshot(future) as the enforcement trigger.
6. For each tick result: surface all member statuses/warnings (ok/warning/exhausted, reasons, cost.kind === 'estimate', cost.complete/unpricedTokens, stall timing). For each action in actions, execute the stop against action.target.memberId only. Dedupe on action.id per epoch as appropriate. Never stop unrelated members or the team. After the stop is enforced, call settleMember(memberId, 'cancelled' | 'failed' | 'completed', { atMs }).
7. On member completion/failure/cancel for any other reason, call settleMember so terminal members stop producing proposals. On explicit resume/new epoch call resetMember (old event ids stay ignored).
8. Persist exportState() in durable checkpoints (t5) and restore on resume. Audit action proposals/rejections/state transitions in the host audit trail (t4) if required; the governor returns data only.
9. Warnings: there is no separate alert callback. t7 timer/UI derives alerts from status.state === 'warning' or warningReasons (including stalled soft timeout) and from exhausted actions. Policy for what a warning does (notify captain/UI, steer message) is t7's decision; the governor only reports.

Minimal wiring sketch:

~~~ts
const governor = ResourceGovernor.restore(config, checkpoint) // or new ResourceGovernor(config, { nowMs })
governor.registerMember({ memberId, taskId, atMs: now })
governor.recordUsage({ id: eventId, memberId, taskId, atMs: now, model, tokens: {
  input: delta.uncachedInputTokens, output: delta.outputTokens,
  cacheRead: delta.cacheReadTokens, cacheWrite: delta.cacheWriteTokens,
}})
governor.recordProgress({ memberId, taskId, atMs: now })
const result = governor.tick(now)
for (const action of result.actions) {
  // host executes stop for action.target.memberId only, never for other members
  await hostControl.stopMemberOnly(action.target.memberId, action.reasons)
  governor.settleMember(action.target.memberId, 'cancelled', { atMs: hostNow() })
}
persistCheckpoint(governor.exportState())
~~~

## 12. Verification performed for t2

- Focused unit tests: node --test scripts/resource-governor.test.mjs (66 tests; all pass on Node v24.24.0). Covered config validation, defaults/overrides/null disable, warning/exhaustion equality boundaries for all four reasons, unlimited budgets, idempotent replay including duplicated sequences, per-member id scoping, invalid events without mutation, cumulative overflow, explicit-rate cost estimate exactness, partial/missing rates, explicit zero rates, model changes, backward/forward clock jumps, fractional timestamps, stall grace/heartbeat/progress/latching, concurrent member isolation, terminal/reset epochs and checkpoint round-trip/corruption rejection.
- Isolated strict typecheck of src/resource-governor.ts with the repository's strict flags and NodeNext resolution passes (see final task report for exact commands/results).
- Tests import the source module directly via Node's type stripping so this task needs no shared build or lib edits; the normal repository build compiles the module to lib/resource-governor.js for t7/runtime tests.

## 13. Known boundaries / unsupported host behavior

- No actual member control, timer scheduling, persistence, telemetry translation or UI is implemented here; t7 and later tasks own those.
- No OS-level sandbox/worktree/process guarantee is implied by any governor state. Exhaustion only yields a proposal for the host to enforce; if the host fails to act, the agent keeps running and remains exhausted.
- Cost is an estimate only; when complete=false it is a lower bound. Provider invoices may differ (caching, rounding, provider-side fees, unpriced models).
- Clock jumps forward are treated as elapsed time; suspend/resume may therefore exhaust wall/stall budgets immediately. Backward jumps are clamped to the high-water mark.
- Heartbeats are trusted liveness evidence from t7. Heartbeats arriving strictly before each hard deadline can hold a warning indefinitely; if policy requires a hard cap on heartbeats, t7 must enforce that separately or feed only genuine liveness.
- Seen event ids persist for the governor lifetime/checkpoint to guarantee replay safety across resets; this is intentional memory growth bounded by the number of distinct telemetry events.
