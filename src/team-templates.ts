/**
 * Persistent, versioned custom team-template library plus read-only built-ins.
 *
 * A template is a reusable team definition: goal, roster (members with
 * role/persona instructions, model route, fallback, tool policy) and an
 * optional seed DAG carrying the same quality contracts as
 * `agent_teams_create_task`. The store lives outside every workspace so a
 * template saved in one workspace can be staged in another; writes are
 * serialized by an in-process chain plus an exclusive lock file and committed
 * through the same atomic temp-file replacement team state uses.
 *
 * Built-ins are compiled into the plugin and can never be updated or deleted;
 * duplicate them to customize.
 * @module dsh-agent-teams/team-templates
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { normalizeTeamProfileConfig, type TeamProfileConfig, type TeamProfileMemberConfig, type TeamProfileTaskConfig } from './profiles.ts'
import { atomicWriteText } from './state.ts'
import { discardIncompleteLockFile, isLockContentionError, reclaimStaleLockFile, releaseOwnedLockFile, retryLockFilesystemOperation } from './file-lock.ts'
import { TASK_KINDS, type ReviewPolicy, type TaskKind, type TeamMember, type TeamState, type TeamTask } from './types.ts'

/** Schema version written into every stored template and the store file. */
export const TEMPLATE_SCHEMA_VERSION = 1 as const
/** Hard cap on custom templates held by one store. Built-ins are not counted. */
export const MAX_CUSTOM_TEMPLATES = 100
/** Hard ceiling for template members; the runtime still enforces config.maxMembers when staging. */
export const MAX_TEMPLATE_MEMBERS = 16
export const MAX_TEMPLATE_NAME = 120
export const MAX_TEMPLATE_GOAL = 4000
export const MAX_TEMPLATE_DESCRIPTION = 1000
export const MAX_TEMPLATE_PROTOCOL = 4000
export const MAX_TEMPLATE_EXECUTION_PROMPT = 8000
export const MAX_TEMPLATE_ROLE = 2000
export const MAX_TEMPLATE_SUBJECT = 500
export const MAX_TEMPLATE_OBJECTIVE = 4000
export const MAX_TEMPLATE_TEXT = 8000
export const MAX_TEMPLATE_LIST_ITEMS = 64
export const MAX_TEMPLATE_LIST_ITEM = 2000
export const MAX_TEMPLATE_FIELD = 200
/** Custom template ids: lowercase slug, at most 64 characters. */
export const CUSTOM_TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
/** Lock file older than this is considered abandoned by a crashed writer. */
export const TEMPLATE_LOCK_STALE_MS = 30_000
export const TEMPLATE_LOCK_TIMEOUT_MS = 5_000

export type TemplateSource = 'manual' | 'snapshot'

/** One roster member as stored in a template (canonical profile spelling). */
export interface TeamTemplateMember {
  name: string
  /** Short persona label; exact reviewer/tester/coder also selects that built-in tool preset. */
  role?: string
  provider?: string
  model?: string
  reasoning_effort?: string
  /** Persona / instructions injected into this member. */
  executionPrompt?: string
  fallback?: { provider: string; model: string }
  /** Configured tool-policy id only; raw tool lists never travel in a template. */
  tool_policy?: string
}

/** One seed task with an optional quality-gate contract. */
export interface TeamTemplateTask {
  id: string
  subject: string
  description?: string
  assignee: string
  dependencies: string[]
  kind?: TaskKind
  round?: number
  objective?: string
  inScope?: string[]
  outOfScope?: string[]
  acceptance?: string[]
  verify?: string[]
  deliverables?: string[]
  nonGoals?: string[]
  reviewedTaskId?: string
  sourceTaskId?: string
  sourceFindingIds?: string[]
  coverageOf?: string[]
}

/** The reusable definition of a team: goal + roster + optional seed DAG. */
export interface TeamTemplateDefinition {
  goal: string
  description?: string
  protocol?: string
  executionPrompt?: string
  fallback?: { provider: string; model: string }
  taskPlanning: 'captain' | 'seed'
  reviewPolicy?: ReviewPolicy
  members: TeamTemplateMember[]
  tasks: TeamTemplateTask[]
}

/** Public template view returned by every read/write tool and route. */
export interface TeamTemplateView {
  id: string
  name: string
  builtin: boolean
  readOnly: boolean
  schemaVersion: number
  version: number
  createdAt?: string
  updatedAt?: string
  source?: TemplateSource
  definition: TeamTemplateDefinition
}

/** Envelope persisted for each custom template. */
export interface CustomTeamTemplate {
  schemaVersion: typeof TEMPLATE_SCHEMA_VERSION
  id: string
  name: string
  version: number
  createdAt: string
  updatedAt: string
  source: TemplateSource
  definition: TeamTemplateDefinition
}

interface TemplateStoreFile {
  schemaVersion: typeof TEMPLATE_SCHEMA_VERSION
  templates: CustomTeamTemplate[]
}

export type TeamTemplateErrorCode =
  | 'invalid'
  | 'not_found'
  | 'immutable'
  | 'conflict'
  | 'limit'
  | 'busy'
  | 'io'

const ERROR_STATUS: Record<TeamTemplateErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  immutable: 403,
  conflict: 409,
  limit: 409,
  busy: 503,
  io: 500,
}

/** Typed failure carrying a stable code and the HTTP status routes should use. */
export class TeamTemplateError extends Error {
  readonly code: TeamTemplateErrorCode
  readonly status: number
  constructor(code: TeamTemplateErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'TeamTemplateError'
    this.code = code
    this.status = status ?? ERROR_STATUS[code]
  }
}

export interface TemplateStoreOptions {
  /** Override the store file path (tests, embedding). Defaults to $DSH_HOME/agent-teams/templates.json. */
  path?: string
  /** Roster ceiling applied when validating inputs. Defaults to MAX_TEMPLATE_MEMBERS. */
  maxMembers?: number
}

/** Resolve the persistent store location. Never workspace-relative. */
export function resolveTemplateStorePath(override?: string): string {
  const explicit = override?.trim()
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const home = process.env.DSH_HOME?.trim()
  const base = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'agent-teams', 'templates.json')
}

function isReservedTemplateId(id: string): boolean {
  return id.startsWith('builtin-') || id === 'from-team'
}

/** Derive a stable custom id slug from a template name. */
export function templateIdFromName(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  let slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/g, '')
  if (slug === '') {
    slug = `template-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
  }
  if (isReservedTemplateId(slug)) slug = `t-${slug}`
  return slug
}

// ---------------------------------------------------------------------------
// Secret redaction (snapshots only)
// ---------------------------------------------------------------------------

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/giu
const BEARER_TOKEN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/giu
const PREFIXED_TOKEN = /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})\b/gu
const ASSIGNED_SECRET = /\b((?:[A-Za-z0-9]+_)*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|CLIENT[_-]?SECRET|SECRET|PASSWORD|PASSWD|TOKEN))\b(\s*[:=]\s*)(["']?)([^\s"'&,;]{6,})\3/giu

/** Replace obvious credential material with a fixed marker. */
export function redactTemplateSecrets(text: string): string {
  return text
    .replace(PRIVATE_KEY_BLOCK, '[REDACTED PRIVATE KEY]')
    .replace(URL_CREDENTIALS, '$1$2:[REDACTED]@')
    .replace(BEARER_TOKEN, '$1 [REDACTED]')
    .replace(PREFIXED_TOKEN, '[REDACTED]')
    .replace(ASSIGNED_SECRET, '$1$2$3[REDACTED]$3')
}

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

const DEFINITION_KEYS = ['goal', 'description', 'protocol', 'executionPrompt', 'fallback', 'taskPlanning', 'reviewPolicy', 'members', 'tasks'] as const
const ENVELOPE_KEYS = ['id', 'name', ...DEFINITION_KEYS] as const
const STORED_KEYS = ['schemaVersion', 'id', 'name', 'version', 'createdAt', 'updatedAt', 'source', 'definition'] as const
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TeamTemplateError('invalid', `${path} must be an object`)
  return value
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const allow = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) throw new TeamTemplateError('invalid', `${path}.${key} is not allowed`)
  }
}

function bounded(value: string, path: string, max: number): string {
  if (value.length > max) throw new TeamTemplateError('invalid', `${path} exceeds the ${max}-character limit`)
  if (CONTROL_CHARS.test(value)) throw new TeamTemplateError('invalid', `${path} contains unsupported control characters`)
  return value
}

function requiredText(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string') throw new TeamTemplateError('invalid', `${path} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new TeamTemplateError('invalid', `${path} must not be empty`)
  return bounded(trimmed, path, max)
}

function optionalText(value: unknown, path: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TeamTemplateError('invalid', `${path} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new TeamTemplateError('invalid', `${path} must not be empty`)
  return bounded(trimmed, path, max)
}

function optionalList(value: unknown, path: string, itemMax: number): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TeamTemplateError('invalid', `${path} must be an array of strings`)
  if (value.length > MAX_TEMPLATE_LIST_ITEMS) {
    throw new TeamTemplateError('invalid', `${path} has ${value.length} items; the limit is ${MAX_TEMPLATE_LIST_ITEMS}`)
  }
  return value.map((item, index) => requiredText(item, `${path}[${index}]`, itemMax))
}

function checkFallbackBounds(fallback: { provider: string; model: string } | undefined, path: string): void {
  if (fallback === undefined) return
  bounded(fallback.provider, `${path}.provider`, MAX_TEMPLATE_FIELD)
  bounded(fallback.model, `${path}.model`, MAX_TEMPLATE_FIELD)
}

/**
 * Strictly validate and canonicalize a template definition. Profile rules
 * (roster bounds, reserved captain name, provider/model pairing, assignee
 * resolution, acyclic dependencies, quality contracts) are applied by the
 * same resolver plugin profiles use; template-specific text bounds and list
 * limits are enforced here.
 */
export function normalizeTemplateDefinition(raw: unknown, maxMembers: number = MAX_TEMPLATE_MEMBERS): TeamTemplateDefinition {
  const record = asRecord(raw, 'template')
  assertKeys(record, DEFINITION_KEYS, 'template')
  const goal = requiredText(record['goal'], 'template.goal', MAX_TEMPLATE_GOAL)
  const description = optionalText(record['description'], 'template.description', MAX_TEMPLATE_DESCRIPTION)
  const protocol = optionalText(record['protocol'], 'template.protocol', MAX_TEMPLATE_PROTOCOL)
  const executionPrompt = optionalText(record['executionPrompt'], 'template.executionPrompt', MAX_TEMPLATE_EXECUTION_PROMPT)
  if (record['members'] !== undefined && !Array.isArray(record['members'])) {
    throw new TeamTemplateError('invalid', 'template.members must be an array')
  }
  if (record['tasks'] !== undefined && !Array.isArray(record['tasks'])) {
    throw new TeamTemplateError('invalid', 'template.tasks must be an array')
  }
  // Copy only known keys so prototype-polluting or hostile extras never reach the resolver.
  const candidate: TeamProfileConfig = {
    description,
    protocol,
    executionPrompt,
    fallback: record['fallback'] as TeamProfileConfig['fallback'],
    taskPlanning: record['taskPlanning'] as TeamProfileConfig['taskPlanning'],
    reviewPolicy: record['reviewPolicy'] as TeamProfileConfig['reviewPolicy'],
    members: record['members'] as TeamProfileMemberConfig[],
    tasks: record['tasks'] as TeamProfileTaskConfig[] | undefined,
  }
  let profile: ReturnType<typeof normalizeTeamProfileConfig>
  try {
    profile = normalizeTeamProfileConfig('template', candidate, Math.min(maxMembers, MAX_TEMPLATE_MEMBERS))
  } catch (error: unknown) {
    if (error instanceof TeamTemplateError) throw error
    throw new TeamTemplateError('invalid', error instanceof Error ? error.message : String(error))
  }
  if (profile.description !== undefined) bounded(profile.description, 'template.description', MAX_TEMPLATE_DESCRIPTION)
  if (profile.protocol !== undefined) bounded(profile.protocol, 'template.protocol', MAX_TEMPLATE_PROTOCOL)
  if (profile.executionPrompt !== undefined) bounded(profile.executionPrompt, 'template.executionPrompt', MAX_TEMPLATE_EXECUTION_PROMPT)
  checkFallbackBounds(profile.fallback, 'template.fallback')
  const members: TeamTemplateMember[] = profile.members.map((member, index) => {
    const path = `template.members[${index}]`
    bounded(member.name, `${path}.name`, MAX_TEMPLATE_NAME)
    if (member.role !== undefined) bounded(member.role, `${path}.role`, MAX_TEMPLATE_ROLE)
    if (member.provider !== undefined) bounded(member.provider, `${path}.provider`, MAX_TEMPLATE_FIELD)
    if (member.model !== undefined) bounded(member.model, `${path}.model`, MAX_TEMPLATE_FIELD)
    if (member.reasoningEffort !== undefined) bounded(member.reasoningEffort, `${path}.reasoning_effort`, 100)
    if (member.executionPrompt !== undefined) bounded(member.executionPrompt, `${path}.executionPrompt`, MAX_TEMPLATE_EXECUTION_PROMPT)
    if (member.toolPolicy !== undefined) bounded(member.toolPolicy, `${path}.tool_policy`, 120)
    checkFallbackBounds(member.fallback, `${path}.fallback`)
    return omitUndefined({
      name: member.name,
      role: member.role,
      provider: member.provider,
      model: member.model,
      reasoning_effort: member.reasoningEffort,
      executionPrompt: member.executionPrompt,
      fallback: member.fallback === undefined ? undefined : { provider: member.fallback.provider, model: member.fallback.model },
      tool_policy: member.toolPolicy,
    })
  })
  const tasks: TeamTemplateTask[] = profile.tasks.map((task, index) => {
    const path = `template.tasks[${index}]`
    bounded(task.id, `${path}.id`, 80)
    bounded(task.subject, `${path}.subject`, MAX_TEMPLATE_SUBJECT)
    if (task.description !== undefined) bounded(task.description, `${path}.description`, MAX_TEMPLATE_TEXT)
    if (task.assignee === undefined) throw new TeamTemplateError('invalid', `${path}.assignee is required`)
    bounded(task.assignee, `${path}.assignee`, MAX_TEMPLATE_NAME)
    if (task.objective !== undefined) bounded(task.objective, `${path}.objective`, MAX_TEMPLATE_OBJECTIVE)
    for (const list of ['inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals', 'coverageOf'] as const) {
      const items = task[list]
      if (items === undefined) continue
      if (items.length > MAX_TEMPLATE_LIST_ITEMS) {
        throw new TeamTemplateError('invalid', `${path}.${list} has ${items.length} items; the limit is ${MAX_TEMPLATE_LIST_ITEMS}`)
      }
      for (const item of items) bounded(item, `${path}.${list}[]`, MAX_TEMPLATE_LIST_ITEM)
    }
    if (task.sourceFindingIds !== undefined) {
      if (task.sourceFindingIds.length > MAX_TEMPLATE_LIST_ITEMS) {
        throw new TeamTemplateError('invalid', `${path}.sourceFindingIds has ${task.sourceFindingIds.length} items; the limit is ${MAX_TEMPLATE_LIST_ITEMS}`)
      }
      for (const item of task.sourceFindingIds) bounded(item, `${path}.sourceFindingIds[]`, 120)
    }
    if (task.reviewedTaskId !== undefined) bounded(task.reviewedTaskId, `${path}.reviewedTaskId`, 80)
    if (task.sourceTaskId !== undefined) bounded(task.sourceTaskId, `${path}.sourceTaskId`, 80)
    return omitUndefined({
      id: task.id,
      subject: task.subject,
      description: task.description,
      assignee: task.assignee,
      dependencies: [...task.dependencies],
      kind: task.kind,
      round: task.round,
      objective: task.objective,
      inScope: task.inScope === undefined ? undefined : [...task.inScope],
      outOfScope: task.outOfScope === undefined ? undefined : [...task.outOfScope],
      acceptance: task.acceptance === undefined ? undefined : [...task.acceptance],
      verify: task.verify === undefined ? undefined : [...task.verify],
      deliverables: task.deliverables === undefined ? undefined : [...task.deliverables],
      nonGoals: task.nonGoals === undefined ? undefined : [...task.nonGoals],
      reviewedTaskId: task.reviewedTaskId,
      sourceTaskId: task.sourceTaskId,
      sourceFindingIds: task.sourceFindingIds === undefined ? undefined : [...task.sourceFindingIds],
      coverageOf: task.coverageOf === undefined ? undefined : [...task.coverageOf],
    })
  })
  return omitUndefined({
    goal,
    description: profile.description,
    protocol: profile.protocol,
    executionPrompt: profile.executionPrompt,
    fallback: profile.fallback === undefined ? undefined : { provider: profile.fallback.provider, model: profile.fallback.model },
    taskPlanning: profile.taskPlanning,
    reviewPolicy: profile.reviewPolicy === undefined ? undefined : { ...profile.reviewPolicy },
    members,
    tasks,
  })
}

function normalizeTemplateName(value: unknown): string {
  return requiredText(value, 'template.name', MAX_TEMPLATE_NAME)
}

function pickDefinitionFields(record: Record<string, unknown>): Record<string, unknown> {
  const definition: Record<string, unknown> = {}
  for (const key of DEFINITION_KEYS) {
    if (record[key] !== undefined) definition[key] = record[key]
  }
  return definition
}

function cloneDefinition(definition: TeamTemplateDefinition): TeamTemplateDefinition {
  return JSON.parse(JSON.stringify(definition)) as TeamTemplateDefinition
}

// ---------------------------------------------------------------------------
// Built-in templates (read-only)
// ---------------------------------------------------------------------------

interface BuiltinSpec {
  id: string
  name: string
  definition: Record<string, unknown>
}

const BUILTIN_SPECS: readonly BuiltinSpec[] = [
  {
    id: 'builtin-research',
    name: 'Research Team',
    definition: {
      goal: 'Research a question, gather evidence from multiple sources, and deliver a concise cited findings brief.',
      description: 'Captain-planned research pod: a collector, an independent verifier, and a writer. The captain owns the task graph.',
      protocol: 'Separate evidence from claims. Cite every external source. Flag thin or contradictory evidence instead of papering over it.',
      taskPlanning: 'captain',
      members: [
        {
          name: 'researcher',
          role: 'researcher',
          executionPrompt: 'Collect primary sources for each sub-question. Record exact quotes, links and dates, and separate what the source states from what you infer.',
        },
        {
          name: 'verifier',
          role: 'reviewer',
          executionPrompt: 'Independently cross-check the key claims against their cited sources. Report unverified, outdated or contradictory claims as findings with required fixes.',
        },
        {
          name: 'writer',
          role: 'writer',
          executionPrompt: 'Synthesize only verified findings into a concise brief. Cite each source where it is used and state uncertainty plainly.',
        },
      ],
      tasks: [],
      reviewPolicy: { requirementsMinRounds: 1, requirementsMaxRounds: 2, requiredReviewers: ['verifier'] },
    },
  },
  {
    id: 'builtin-code-delivery',
    name: 'Code Delivery Team',
    definition: {
      goal: 'Deliver a reviewed, verified software change with explicit requirements, acceptance evidence and a guarded review gate.',
      description: 'Seeded delivery flow: requirements -> implementation -> verification -> independent review -> integration.',
      protocol: 'Keep quality contracts explicit. Never mark review or requirements complete without verdict=pass; repairs must cite the findings they address.',
      taskPlanning: 'seed',
      reviewPolicy: { requirementsMinRounds: 1, requirementsMaxRounds: 2, codeMaxRounds: 2, maxRepairAttempts: 2, requiredReviewers: ['reviewer'] },
      members: [
        {
          name: 'planner',
          role: 'requirements analyst',
          executionPrompt: 'Turn the goal into verifiable acceptance criteria, explicit scope and non-goals. Do not implement.',
        },
        {
          name: 'coder',
          role: 'coder',
          executionPrompt: 'Implement exactly the agreed scope. Record changed files and the commands you ran with their real results.',
        },
        {
          name: 'tester',
          role: 'tester',
          executionPrompt: 'Verify each acceptance criterion with recorded evidence. Report failed checks honestly; do not edit product code.',
        },
        {
          name: 'reviewer',
          role: 'reviewer',
          executionPrompt: 'Review the implementation independently against the requirements and acceptance criteria. Return verdict and structured findings.',
        },
      ],
      tasks: [
        {
          id: 'requirements',
          subject: 'Elicit requirements and acceptance criteria',
          assignee: 'planner',
          kind: 'requirements',
          objective: 'Define verifiable acceptance criteria, scope and non-goals for the requested change.',
          acceptance: ['Every requirement has a verifiable acceptance criterion', 'Scope and non-goals are explicit'],
        },
        {
          id: 'implementation',
          subject: 'Implement the change',
          assignee: 'coder',
          dependencies: ['requirements'],
          kind: 'implementation',
          objective: 'Implement the requested change within the agreed scope and acceptance criteria.',
          inScope: ['src/'],
          acceptance: ['Implementation satisfies every agreed acceptance criterion', 'Relevant tests pass'],
          verify: ['Run the relevant test command and record its real exit code and output summary'],
        },
        {
          id: 'verification',
          subject: 'Verify acceptance criteria',
          assignee: 'tester',
          dependencies: ['implementation'],
          kind: 'verification',
          objective: 'Verify the implementation against every acceptance criterion with recorded evidence.',
          acceptance: ['Each acceptance criterion has passed/failed evidence'],
        },
        {
          id: 'review',
          subject: 'Independent code review',
          assignee: 'reviewer',
          dependencies: ['implementation', 'verification'],
          kind: 'review',
          reviewedTaskId: 'implementation',
          objective: 'Review whether the latest implementation satisfies the requirements and acceptance criteria.',
          acceptance: ['Verdict is pass, or findings list each defect with a required fix'],
        },
        {
          id: 'integration',
          subject: 'Integrate and report delivery',
          assignee: 'coder',
          dependencies: ['review'],
          kind: 'integration',
          objective: 'Integrate the reviewed change and summarize delivery readiness.',
          acceptance: ['Review verdict is pass', 'Delivery summary lists changed files, checks and residual limits'],
        },
      ],
    },
  },
  {
    id: 'builtin-qa-review',
    name: 'QA Review Team',
    definition: {
      goal: 'Independently test and review a change or artifact for defects, regressions and missing tests, then report actionable findings.',
      description: 'Captain-planned QA pod: an independent reviewer and a tester. The captain supplies the review target and task graph.',
      protocol: 'Reviewers never approve their own work. Findings need id, severity, problem and requiredFix; a pass requires evidence.',
      taskPlanning: 'captain',
      members: [
        {
          name: 'qa-reviewer',
          role: 'reviewer',
          executionPrompt: 'Inspect the target against its stated requirements. Report concrete, reproducible defects as structured findings; never approve unverified work.',
        },
        {
          name: 'qa-tester',
          role: 'tester',
          executionPrompt: 'Exercise the target with focused checks for the acceptance criteria, regressions and missing tests. Record commands and real results.',
        },
      ],
      tasks: [],
      reviewPolicy: { codeMaxRounds: 2, maxRepairAttempts: 2, requiredReviewers: ['qa-reviewer'] },
    },
  },
]

let builtinCache: TeamTemplateView[] | undefined

function getBuiltinTemplates(): TeamTemplateView[] {
  if (builtinCache === undefined) {
    builtinCache = BUILTIN_SPECS.map((spec) => ({
      id: spec.id,
      name: spec.name,
      builtin: true,
      readOnly: true,
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      version: 1,
      definition: normalizeTemplateDefinition(spec.definition, MAX_TEMPLATE_MEMBERS),
    }))
  }
  return builtinCache.map((view) => ({ ...view, definition: cloneDefinition(view.definition) }))
}

function findBuiltin(id: string): TeamTemplateView | undefined {
  return getBuiltinTemplates().find((view) => view.id === id)
}

// ---------------------------------------------------------------------------
// Store persistence
// ---------------------------------------------------------------------------

function omitUndefined<T extends object>(value: T): T {
  for (const key of Object.keys(value) as Array<keyof T>) {
    if (value[key] === undefined) delete value[key]
  }
  return value
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => { setTimeout(resolveDelay, ms) })
}

function normalizeStoredTemplate(value: unknown, maxMembers: number): CustomTeamTemplate {
  const record = asRecord(value, 'stored template')
  assertKeys(record, STORED_KEYS, 'stored template')
  if (record['schemaVersion'] !== TEMPLATE_SCHEMA_VERSION) throw new Error('unsupported stored template schemaVersion')
  const id = record['id']
  if (typeof id !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(id) || isReservedTemplateId(id)) {
    throw new Error('stored template id is invalid')
  }
  const name = normalizeTemplateName(record['name'])
  const version = record['version']
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new Error('stored template version is invalid')
  const createdAt = requiredText(record['createdAt'], 'stored template.createdAt', 64)
  const updatedAt = requiredText(record['updatedAt'], 'stored template.updatedAt', 64)
  const source = record['source']
  if (source !== 'manual' && source !== 'snapshot') throw new Error('stored template source is invalid')
  const definition = normalizeTemplateDefinition(record['definition'], maxMembers)
  return { schemaVersion: TEMPLATE_SCHEMA_VERSION, id, name, version, createdAt, updatedAt, source, definition }
}

async function quarantineCorruptStore(file: string): Promise<string | undefined> {
  const target = `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
  try {
    await rename(file, target)
    return target
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return undefined
    // Never destroy unreadable bytes when moving them aside is impossible.
    return undefined
  }
}

async function readStoreFile(file: string): Promise<{ templates: CustomTeamTemplate[]; recovered?: string }> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return { templates: [] }
    throw new TeamTemplateError('io', `cannot read template store: ${error instanceof Error ? error.message : String(error)}`, 500)
  }
  let corrupt = false
  let templates: CustomTeamTemplate[] = []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed) || parsed['schemaVersion'] !== TEMPLATE_SCHEMA_VERSION || !Array.isArray(parsed['templates'])) {
      throw new Error('invalid store envelope')
    }
    const seen = new Set<string>()
    for (const entry of parsed['templates']) {
      const template = normalizeStoredTemplate(entry, MAX_TEMPLATE_MEMBERS)
      if (seen.has(template.id)) throw new Error('duplicate template id in store')
      seen.add(template.id)
      templates.push(template)
    }
  } catch {
    corrupt = true
  }
  if (corrupt) {
    const recovered = await quarantineCorruptStore(file)
    return recovered === undefined ? { templates: [], recovered: undefined } : { templates: [], recovered }
  }
  return { templates }
}

async function writeStoreFile(file: string, templates: CustomTeamTemplate[]): Promise<void> {
  const payload: TemplateStoreFile = { schemaVersion: TEMPLATE_SCHEMA_VERSION, templates }
  try {
    await mkdir(dirname(file), { recursive: true })
    await atomicWriteText(file, `${JSON.stringify(payload, null, 2)}\n`)
  } catch (error: unknown) {
    throw new TeamTemplateError('io', `cannot write template store: ${error instanceof Error ? error.message : String(error)}`, 500)
  }
}

const processLocks = new Map<string, Promise<void>>()

async function acquireFileLock(lockPath: string): Promise<string> {
  try {
    await mkdir(dirname(lockPath), { recursive: true })
  } catch (error: unknown) {
    throw new TeamTemplateError('io', `cannot prepare template lock directory: ${String(error)}`, 500)
  }
  const token = randomUUID()
  const deadline = Date.now() + TEMPLATE_LOCK_TIMEOUT_MS
  let observedLock = false
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(lockPath, 'wx')
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code !== 'EEXIST' && !isLockContentionError(error)) {
        throw new TeamTemplateError('io', `cannot create template store lock: ${error instanceof Error ? error.message : String(error)}`, 500)
      }
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await retryLockFilesystemOperation(() => stat(lockPath), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 2, maxDelayMs: 15 })
      } catch (statError: unknown) {
        if (errorCode(statError) === 'ENOENT') {
          if (Date.now() >= deadline) {
            if (code === 'EEXIST' || observedLock) throw new TeamTemplateError('busy', 'template store is busy; retry shortly', 503)
            throw new TeamTemplateError('io', `cannot create template store lock: ${error instanceof Error ? error.message : String(error)}`, 500)
          }
          await delay(15 + Math.floor(Math.random() * 20))
          continue
        }
        throw new TeamTemplateError('io', `cannot inspect template store lock: ${statError instanceof Error ? statError.message : String(statError)}`, 500)
      }
      observedLock = true
      if (Date.now() - info.mtimeMs > TEMPLATE_LOCK_STALE_MS) {
        let reclaimed: boolean
        try {
          reclaimed = await reclaimStaleLockFile(lockPath, { staleMs: TEMPLATE_LOCK_STALE_MS, deadline })
        } catch (recoveryError: unknown) {
          throw new TeamTemplateError('io', `cannot recover stale template store lock: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`, 500)
        }
        if (reclaimed) continue
      }
      if (Date.now() > deadline) {
        throw new TeamTemplateError('busy', 'template store is busy; retry shortly', 503)
      }
      await delay(15 + Math.floor(Math.random() * 20))
      continue
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }), 'utf8')
    } catch (error) {
      try { await handle.close() } catch { /* original write failure wins */ }
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    try {
      await handle.close()
    } catch (error) {
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    return token
  }
}

/** Serialize a store mutation across async callers in this process and other processes. */
async function withTemplateStoreLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const previous = processLocks.get(file) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => { release = resolveGate })
  const tail = previous.then(() => gate, () => gate)
  processLocks.set(file, tail)
  await previous.catch(() => undefined)
  try {
    const lockPath = `${file}.lock`
    const token = await acquireFileLock(lockPath)
    try {
      return await fn()
    } finally {
      try {
        // Only remove the lock while its on-disk token still names this acquisition.
        await releaseOwnedLockFile(lockPath, token)
      } catch (releaseError: unknown) {
        throw new TeamTemplateError('io', `cannot release template store lock: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`, 500)
      }
    }
  } finally {
    release()
    if (processLocks.get(file) === tail) processLocks.delete(file)
  }
}

function storePathOf(options: TemplateStoreOptions | undefined): string {
  return resolveTemplateStorePath(options?.path)
}

function toView(template: CustomTeamTemplate): TeamTemplateView {
  return {
    id: template.id,
    name: template.name,
    builtin: false,
    readOnly: false,
    schemaVersion: template.schemaVersion,
    version: template.version,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
    source: template.source,
    definition: cloneDefinition(template.definition),
  }
}

function requireFreeTemplateId(templates: readonly CustomTeamTemplate[], id: string): void {
  if (templates.some((template) => template.id === id) || findBuiltin(id) !== undefined) {
    throw new TeamTemplateError('conflict', `template "${id}" already exists; update that template or choose a different name/id`)
  }
}

// ---------------------------------------------------------------------------
// Public CRUD
// ---------------------------------------------------------------------------

/** All templates: read-only built-ins first, then custom templates sorted by name. */
export async function listTemplates(options: TemplateStoreOptions = {}): Promise<TeamTemplateView[]> {
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const custom = [...templates].sort((left, right) => left.name.localeCompare(right.name)).map(toView)
    return [...getBuiltinTemplates(), ...custom]
  })
}

/** Look up one built-in or custom template; undefined when absent. */
export async function getTemplate(id: string, options: TemplateStoreOptions = {}): Promise<TeamTemplateView | undefined> {
  const builtin = findBuiltin(id)
  if (builtin !== undefined) return builtin
  if (!CUSTOM_TEMPLATE_ID_PATTERN.test(id) || isReservedTemplateId(id)) return undefined
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const found = templates.find((template) => template.id === id)
    return found === undefined ? undefined : toView(found)
  })
}

interface NormalizedTemplateInput {
  name: string
  explicitId?: string
  definition: TeamTemplateDefinition
}

function normalizeTemplateInput(raw: unknown, options: { maxMembers: number; existingName?: string; allowId: boolean }): NormalizedTemplateInput {
  const record = asRecord(raw, 'template')
  const allowed = options.allowId ? ENVELOPE_KEYS : (['name', ...DEFINITION_KEYS] as const)
  assertKeys(record, allowed, 'template')
  const name = record['name'] === undefined
    ? (options.existingName === undefined ? undefined : normalizeTemplateName(options.existingName))
    : normalizeTemplateName(record['name'])
  if (name === undefined) throw new TeamTemplateError('invalid', 'template.name is required')
  let explicitId: string | undefined
  if (record['id'] !== undefined) {
    if (typeof record['id'] !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(record['id'])) {
      throw new TeamTemplateError('invalid', 'template.id must match ' + String(CUSTOM_TEMPLATE_ID_PATTERN))
    }
    if (isReservedTemplateId(record['id'])) throw new TeamTemplateError('invalid', `template id "${record['id']}" uses a reserved prefix`)
    explicitId = record['id']
  }
  const definition = normalizeTemplateDefinition(pickDefinitionFields(record), options.maxMembers)
  return explicitId === undefined ? { name, definition } : { name, explicitId, definition }
}

/** Create a custom template. `input` is `{ id?, name, goal, ...definition }`. */
export async function createTemplate(
  input: unknown,
  options: TemplateStoreOptions & { source?: TemplateSource } = {},
): Promise<TeamTemplateView> {
  const file = storePathOf(options)
  const normalized = normalizeTemplateInput(input, { maxMembers: options.maxMembers ?? MAX_TEMPLATE_MEMBERS, allowId: true })
  const id = normalized.explicitId ?? templateIdFromName(normalized.name)
  if (isReservedTemplateId(id)) throw new TeamTemplateError('invalid', `template id "${id}" uses a reserved prefix`)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    requireFreeTemplateId(templates, id)
    if (templates.length >= MAX_CUSTOM_TEMPLATES) {
      throw new TeamTemplateError('limit', `custom template limit reached (${MAX_CUSTOM_TEMPLATES}); delete one before creating another`)
    }
    const now = new Date().toISOString()
    const template: CustomTeamTemplate = {
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      id,
      name: normalized.name,
      version: 1,
      createdAt: now,
      updatedAt: now,
      source: options.source ?? 'manual',
      definition: normalized.definition,
    }
    await writeStoreFile(file, [...templates, template])
    return toView(template)
  })
}

/** Full replacement update of a custom template; version increments monotonically. */
export async function updateTemplate(id: string, input: unknown, options: TemplateStoreOptions = {}): Promise<TeamTemplateView> {
  if (findBuiltin(id) !== undefined) {
    throw new TeamTemplateError('immutable', `built-in template "${id}" is read-only; duplicate it to customize`)
  }
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const index = templates.findIndex((template) => template.id === id)
    if (index < 0) throw new TeamTemplateError('not_found', `template "${id}" not found`)
    const existing = templates[index]!
    const normalized = normalizeTemplateInput(input, {
      maxMembers: options.maxMembers ?? MAX_TEMPLATE_MEMBERS,
      existingName: existing.name,
      allowId: false,
    })
    const updated: CustomTeamTemplate = {
      ...existing,
      name: normalized.name,
      version: existing.version + 1,
      updatedAt: new Date().toISOString(),
      definition: normalized.definition,
    }
    const next = [...templates]
    next[index] = updated
    await writeStoreFile(file, next)
    return toView(updated)
  })
}

/** Copy any template (including a built-in) into a new custom template. */
export async function duplicateTemplate(
  id: string,
  input: unknown = {},
  options: TemplateStoreOptions = {},
): Promise<TeamTemplateView> {
  const file = storePathOf(options)
  const builtin = findBuiltin(id)
  const body = input === undefined || input === null ? {} : asRecord(input, 'duplicate')
  assertKeys(body, ['name', 'id'], 'duplicate')
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const source = builtin !== undefined ? { name: builtin.name, definition: builtin.definition } : undefined
    const custom = source === undefined ? templates.find((template) => template.id === id) : undefined
    if (source === undefined && custom === undefined) throw new TeamTemplateError('not_found', `template "${id}" not found`)
    if (source === undefined && custom !== undefined && templates.length >= MAX_CUSTOM_TEMPLATES) {
      throw new TeamTemplateError('limit', `custom template limit reached (${MAX_CUSTOM_TEMPLATES}); delete one before duplicating another`)
    }
    const sourceName = source?.name ?? custom!.name
    const requestedName = body['name'] === undefined ? `${sourceName} copy` : normalizeTemplateName(body['name'])
    let targetId: string | undefined
    if (body['id'] !== undefined) {
      if (typeof body['id'] !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(body['id'])) {
        throw new TeamTemplateError('invalid', 'duplicate.id must match ' + String(CUSTOM_TEMPLATE_ID_PATTERN))
      }
      if (isReservedTemplateId(body['id'])) throw new TeamTemplateError('invalid', `template id "${body['id']}" uses a reserved prefix`)
      requireFreeTemplateId(templates, body['id'])
      targetId = body['id']
    } else {
      const base = templateIdFromName(requestedName)
      let candidate = base
      let suffix = 2
      while (templates.some((template) => template.id === candidate) || findBuiltin(candidate) !== undefined) {
        const tail = `-${suffix}`
        candidate = `${base.slice(0, 64 - tail.length)}${tail}`
        suffix += 1
        if (suffix > 1000) throw new TeamTemplateError('conflict', 'cannot allocate a free template id; pass an explicit id')
      }
      targetId = candidate
    }
    if (templates.length >= MAX_CUSTOM_TEMPLATES) {
      throw new TeamTemplateError('limit', `custom template limit reached (${MAX_CUSTOM_TEMPLATES}); delete one before duplicating another`)
    }
    const now = new Date().toISOString()
    const definition = source !== undefined ? cloneDefinition(source.definition) : cloneDefinition(custom!.definition)
    const template: CustomTeamTemplate = {
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      id: targetId,
      name: requestedName,
      version: 1,
      createdAt: now,
      updatedAt: now,
      source: 'manual',
      definition,
    }
    await writeStoreFile(file, [...templates, template])
    return toView(template)
  })
}

/** Delete a custom template. Built-ins are immutable and cannot be deleted. */
export async function deleteTemplate(id: string, options: TemplateStoreOptions = {}): Promise<{ id: string; deleted: true }> {
  if (findBuiltin(id) !== undefined) {
    throw new TeamTemplateError('immutable', `built-in template "${id}" is read-only; duplicate it to customize`)
  }
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const next = templates.filter((template) => template.id !== id)
    if (next.length === templates.length) throw new TeamTemplateError('not_found', `template "${id}" not found`)
    await writeStoreFile(file, next)
    return { id, deleted: true }
  })
}

// ---------------------------------------------------------------------------
// Snapshot from a team
// ---------------------------------------------------------------------------

function redactOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : redactTemplateSecrets(value)
}

function redactList(values: readonly string[] | undefined): string[] | undefined {
  return values === undefined ? undefined : values.map((item) => redactTemplateSecrets(item))
}

function memberToolPolicyId(member: TeamMember): string | undefined {
  const policy = (member as { toolPolicy?: unknown }).toolPolicy
  return typeof policy === 'string' && policy.trim() !== '' ? policy.trim() : undefined
}

/**
 * Project a staged or live team onto a reusable template input (`{ name, ...definition }`).
 * Only definition fields are copied: team/member ids, task statuses, attempts,
 * messages, findings, artifacts, outputs and runtime switches never travel.
 * Obvious credential material in free text is redacted. The result is
 * validated against the template schema (including quality contracts).
 */
export function snapshotTeamDefinition(team: TeamState, options: { name?: string; goal?: string } = {}): { name: string } & TeamTemplateDefinition {
  const name = normalizeTemplateName(options.name !== undefined && options.name.trim() !== '' ? options.name : team.name)
  const activeMembers = team.members.filter((member) => member.status !== 'removed' && member.name.trim() !== '')
  if (activeMembers.length === 0) {
    throw new TeamTemplateError('invalid', 'team has no members to snapshot; add members before saving it as a template')
  }
  const memberNames = new Set(activeMembers.map((member) => member.name))
  const goalText = options.goal !== undefined && options.goal.trim() !== ''
    ? options.goal
    : (team.description ?? team.profile?.description ?? team.name)
  const goal = bounded(redactTemplateSecrets(goalText.trim()), 'template.goal', MAX_TEMPLATE_GOAL)
  if (goal === '') throw new TeamTemplateError('invalid', 'team has no goal; pass goal when saving it as a template')
  const localIds = new Map(team.tasks.map((task, index) => [task.id, `t${index + 1}`] as const))
  const localRef = (id: string | undefined): string | undefined => id === undefined ? undefined : localIds.get(id)
  const tasks: Record<string, unknown>[] = []
  for (const task of team.tasks) {
    const localId = localIds.get(task.id)!
    if (task.assignee === undefined || task.assignee.trim() === '' || !memberNames.has(task.assignee)) {
      throw new TeamTemplateError('invalid', `task "${task.id}" has no assignee in the current roster; assign every task to a team member before saving it as a template`)
    }
    if (task.dependencies.some((dep) => !localIds.has(dep))) {
      throw new TeamTemplateError('invalid', `task "${task.id}" depends on a task that is not in the team`)
    }
    const kind = task.kind !== undefined && (TASK_KINDS as readonly string[]).includes(task.kind) ? task.kind : undefined
    tasks.push(omitUndefined({
      id: localId,
      subject: redactTemplateSecrets(task.subject),
      description: redactOptional(task.description),
      assignee: task.assignee,
      dependencies: task.dependencies.map((dep) => localIds.get(dep)!),
      kind,
      round: task.round,
      objective: redactOptional(task.objective),
      inScope: redactList(task.inScope),
      outOfScope: redactList(task.outOfScope),
      acceptance: redactList(task.acceptance),
      verify: redactList(task.verify),
      deliverables: redactList(task.deliverables),
      nonGoals: redactList(task.nonGoals),
      reviewedTaskId: localRef(task.reviewedTaskId),
      sourceTaskId: localRef(task.sourceTaskId),
      sourceFindingIds: task.sourceFindingIds === undefined ? undefined : [...task.sourceFindingIds],
      coverageOf: redactList(task.coverageOf),
    }))
  }
  const members: Record<string, unknown>[] = activeMembers.map((member) => omitUndefined({
    name: member.name,
    role: redactOptional(member.role),
    provider: member.provider,
    model: member.model,
    reasoning_effort: member.reasoningEffort,
    executionPrompt: redactOptional(member.executionPrompt),
    fallback: member.fallback === undefined ? undefined : { provider: member.fallback.provider, model: member.fallback.model },
    tool_policy: memberToolPolicyId(member),
  }))
  const profile = team.profile
  const rawDefinition: Record<string, unknown> = omitUndefined({
    goal,
    description: redactOptional(profile?.description),
    protocol: redactOptional(profile?.protocol),
    executionPrompt: redactOptional(profile?.executionPrompt),
    fallback: profile?.fallback === undefined ? undefined : { provider: profile.fallback.provider, model: profile.fallback.model },
    taskPlanning: profile?.taskPlanning ?? (tasks.length > 0 ? 'seed' : 'captain'),
    reviewPolicy: profile?.reviewPolicy ?? team.reviewPolicy,
    members,
    tasks,
  })
  const definition = normalizeTemplateDefinition(rawDefinition, MAX_TEMPLATE_MEMBERS)
  return { name, ...definition }
}

/**
 * Build a profile seed config from a stored template definition so the runtime
 * can stage it through the same `initializeProfileTeam` path as inline plans.
 */
export function templateToProfileConfig(definition: TeamTemplateDefinition): TeamProfileConfig {
  const members: TeamProfileMemberConfig[] = definition.members.map((member) => omitUndefined({
    name: member.name,
    role: member.role,
    provider: member.provider,
    model: member.model,
    reasoning_effort: member.reasoning_effort,
    executionPrompt: member.executionPrompt,
    fallback: member.fallback === undefined ? undefined : { provider: member.fallback.provider, model: member.fallback.model },
    tool_policy: member.tool_policy,
  }))
  const tasks: TeamProfileTaskConfig[] = definition.tasks.map((task) => omitUndefined({
    id: task.id,
    subject: task.subject,
    description: task.description,
    assignee: task.assignee,
    dependencies: [...task.dependencies],
    kind: task.kind,
    round: task.round,
    objective: task.objective,
    inScope: task.inScope === undefined ? undefined : [...task.inScope],
    outOfScope: task.outOfScope === undefined ? undefined : [...task.outOfScope],
    acceptance: task.acceptance === undefined ? undefined : [...task.acceptance],
    verify: task.verify === undefined ? undefined : [...task.verify],
    deliverables: task.deliverables === undefined ? undefined : [...task.deliverables],
    nonGoals: task.nonGoals === undefined ? undefined : [...task.nonGoals],
    reviewedTaskId: task.reviewedTaskId,
    sourceTaskId: task.sourceTaskId,
    sourceFindingIds: task.sourceFindingIds === undefined ? undefined : [...task.sourceFindingIds],
    coverageOf: task.coverageOf === undefined ? undefined : [...task.coverageOf],
  }))
  return omitUndefined({
    description: definition.description,
    protocol: definition.protocol,
    executionPrompt: definition.executionPrompt,
    fallback: definition.fallback === undefined ? undefined : { provider: definition.fallback.provider, model: definition.fallback.model },
    taskPlanning: definition.taskPlanning,
    reviewPolicy: definition.reviewPolicy === undefined ? undefined : { ...definition.reviewPolicy },
    members,
    tasks,
  })
}

/** List only the immutable built-in templates. */
export function builtinTemplates(): TeamTemplateView[] {
  return getBuiltinTemplates()
}
