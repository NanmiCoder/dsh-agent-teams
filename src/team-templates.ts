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

/**
 * Schema version written into every stored template and the store file.
 * v2 adds declared variables, immutable revisions and portability metadata;
 * v1 stores/records are still read and are upgraded in memory (their history
 * starts at the version they were stored at).
 */
export const TEMPLATE_SCHEMA_VERSION = 2 as const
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
/** Maximum number of declared variables per template. */
export const MAX_TEMPLATE_VARIABLES = 32
/** Hard cap on one substituted variable value (characters). */
export const MAX_TEMPLATE_VARIABLE_VALUE = 4000
/** Maximum immutable revisions retained per custom template. */
export const MAX_TEMPLATE_REVISIONS = 100
/** Variable names usable as {{name}} placeholders. */
export const TEMPLATE_VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export const TEMPLATE_VARIABLE_TYPES = ['string', 'number', 'integer', 'boolean', 'enum'] as const
/** Portability package identity and format version. */
export const TEMPLATE_PACKAGE_KIND = 'agent-teams-template'
export const TEMPLATE_PACKAGE_SCHEMA_VERSION = 1
export const TEMPLATE_IMPORT_COLLISION_MODES = ['error', 'rename', 'overwrite', 'skip'] as const
/** Shared label attached to every dry-run estimate. */
export const TEMPLATE_ESTIMATE_BASIS = 'Planning estimates only: not a quote, invoice or measured usage.'

export type TemplateSource = 'manual' | 'snapshot'

export type TemplateVariableType = (typeof TEMPLATE_VARIABLE_TYPES)[number]

/** One declared template variable. Values are validated and rendered to text at staging. */
export interface TemplateVariable {
  name: string
  type: TemplateVariableType
  description?: string
  /** True when the variable must be supplied (no default). */
  required: boolean
  /** Canonical string form of the default; validated against the same rules as supplied values. */
  default?: string
  /** Allowed values for type "enum". */
  options?: string[]
  /** Regular expression (unanchored) applied to string/enum values. */
  pattern?: string
  minLength?: number
  maxLength?: number
  min?: number
  max?: number
}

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
  /** Declared {{name}} variables; omitted when the template declares none. */
  variables?: TemplateVariable[]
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

export type TemplateRevisionAction = 'create' | 'update' | 'rollback' | 'import' | 'clone'

export interface TemplateRevisionOrigin {
  templateId: string
  version: number
}

/** One immutable revision. Existing entries are never rewritten; new versions append. */
export interface TemplateRevision {
  version: number
  createdAt: string
  action: TemplateRevisionAction
  name: string
  definition: TeamTemplateDefinition
  /** sha256 over the canonical JSON of {name, definition}. */
  digest: string
  rollbackOf?: number
  clonedFrom?: TemplateRevisionOrigin
  note?: string
}

/** Public revision view; createdAt is absent for the synthetic built-in revision. */
export interface TemplateRevisionView {
  version: number
  createdAt?: string
  action: TemplateRevisionAction
  name: string
  definition: TeamTemplateDefinition
  digest: string
  rollbackOf?: number
  clonedFrom?: TemplateRevisionOrigin
  note?: string
  builtin?: boolean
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
  /** Append-only history; strictly increasing versions ending at `version`. */
  revisions: TemplateRevision[]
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

const DEFINITION_KEYS = ['goal', 'description', 'protocol', 'executionPrompt', 'fallback', 'taskPlanning', 'reviewPolicy', 'members', 'tasks', 'variables'] as const
const ENVELOPE_KEYS = ['id', 'name', ...DEFINITION_KEYS] as const
const STORED_KEYS_V1 = ['schemaVersion', 'id', 'name', 'version', 'createdAt', 'updatedAt', 'source', 'definition'] as const
const STORED_KEYS = [...STORED_KEYS_V1, 'revisions'] as const
const REVISION_KEYS = ['version', 'createdAt', 'action', 'name', 'definition', 'digest', 'rollbackOf', 'clonedFrom', 'note'] as const
const REVISION_ACTIONS: readonly TemplateRevisionAction[] = ['create', 'update', 'rollback', 'import', 'clone']
const VARIABLE_KEYS = ['name', 'type', 'description', 'required', 'default', 'options', 'pattern', 'minLength', 'maxLength', 'min', 'max'] as const
const VARIABLE_NAME_BLOCKLIST = new Set(['__proto__', 'prototype', 'constructor'])
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gu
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
 * Validate and canonicalize one supplied variable value. Returns undefined
 * when the value is absent (undefined, null, empty/whitespace string).
 * Throws a TeamTemplateError('invalid') with a human-readable reason otherwise.
 */
function canonicalVariableValue(variable: TemplateVariable, raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const label = `variable "${variable.name}"`
  if (variable.type === 'boolean') {
    if (typeof raw === 'boolean') return raw ? 'true' : 'false'
    if (typeof raw === 'string') {
      const text = raw.trim().toLowerCase()
      if (text === '') return undefined
      if (text === 'true') return 'true'
      if (text === 'false') return 'false'
    }
    throw new TeamTemplateError('invalid', `${label} must be true or false`)
  }
  if (variable.type === 'number' || variable.type === 'integer') {
    const integer = variable.type === 'integer'
    let value: number
    if (typeof raw === 'number') {
      value = raw
    } else if (typeof raw === 'string') {
      const text = raw.trim()
      if (text === '') return undefined
      const pattern = integer ? /^[+-]?\d+$/ : /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
      if (!pattern.test(text)) throw new TeamTemplateError('invalid', `${label} must be ${integer ? 'an integer' : 'a number'}`)
      value = Number(text)
    } else {
      throw new TeamTemplateError('invalid', `${label} must be ${integer ? 'an integer' : 'a number'}`)
    }
    if (!Number.isFinite(value)) throw new TeamTemplateError('invalid', `${label} must be finite`)
    if (integer && !Number.isSafeInteger(value)) throw new TeamTemplateError('invalid', `${label} must be a safe integer`)
    if (variable.min !== undefined && value < variable.min) throw new TeamTemplateError('invalid', `${label} must be at least ${variable.min}`)
    if (variable.max !== undefined && value > variable.max) throw new TeamTemplateError('invalid', `${label} must be at most ${variable.max}`)
    return String(value)
  }
  if (typeof raw !== 'string') throw new TeamTemplateError('invalid', `${label} must be a string`)
  if (CONTROL_CHARS.test(raw)) throw new TeamTemplateError('invalid', `${label} contains unsupported control characters`)
  const value = raw.trim()
  if (value === '') return undefined
  const limit = variable.maxLength ?? MAX_TEMPLATE_VARIABLE_VALUE
  if (value.length > limit) throw new TeamTemplateError('invalid', `${label} exceeds the ${limit}-character limit`)
  if (variable.minLength !== undefined && value.length < variable.minLength) {
    throw new TeamTemplateError('invalid', `${label} must be at least ${variable.minLength} characters`)
  }
  if (variable.type === 'enum' && (variable.options === undefined || !variable.options.includes(value))) {
    throw new TeamTemplateError('invalid', `${label} must be one of: ${(variable.options ?? []).join(', ')}`)
  }
  if (variable.pattern !== undefined) {
    let expression: RegExp
    try {
      expression = new RegExp(variable.pattern)
    } catch {
      throw new TeamTemplateError('invalid', `${label} has an invalid validation pattern`)
    }
    if (!expression.test(value)) throw new TeamTemplateError('invalid', `${label} does not match the required pattern ${variable.pattern}`)
  }
  return value
}

/** Validate declared variables. Returns undefined when none are declared. */
function normalizeTemplateVariables(raw: unknown): TemplateVariable[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new TeamTemplateError('invalid', 'template.variables must be an array')
  if (raw.length === 0) return undefined
  if (raw.length > MAX_TEMPLATE_VARIABLES) {
    throw new TeamTemplateError('invalid', `template.variables has ${raw.length} entries; the limit is ${MAX_TEMPLATE_VARIABLES}`)
  }
  const seen = new Set<string>()
  const result: TemplateVariable[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const path = `template.variables[${index}]`
    const record = asRecord(raw[index], path)
    assertKeys(record, VARIABLE_KEYS, path)
    const name = requiredText(record['name'], `${path}.name`, 64)
    if (!TEMPLATE_VARIABLE_NAME_PATTERN.test(name) || VARIABLE_NAME_BLOCKLIST.has(name)) {
      throw new TeamTemplateError('invalid', `${path}.name must match ${String(TEMPLATE_VARIABLE_NAME_PATTERN)} and must not be a reserved object key`)
    }
    if (seen.has(name)) throw new TeamTemplateError('invalid', `${path}.name "${name}" is declared more than once`)
    seen.add(name)
    let type: TemplateVariableType = 'string'
    if (record['type'] !== undefined) {
      if (typeof record['type'] !== 'string' || !(TEMPLATE_VARIABLE_TYPES as readonly string[]).includes(record['type'])) {
        throw new TeamTemplateError('invalid', `${path}.type must be one of ${TEMPLATE_VARIABLE_TYPES.join(', ')}`)
      }
      type = record['type'] as TemplateVariableType
    }
    const description = optionalText(record['description'], `${path}.description`, 300)
    let required: boolean
    if (record['required'] === undefined) required = record['default'] === undefined
    else if (typeof record['required'] === 'boolean') required = record['required']
    else throw new TeamTemplateError('invalid', `${path}.required must be a boolean`)
    if (required && record['default'] !== undefined) {
      throw new TeamTemplateError('invalid', `${path}: a required variable must not declare a default`)
    }
    const textual = type === 'string' || type === 'enum'
    let options: string[] | undefined
    if (record['options'] !== undefined) {
      if (type !== 'enum') throw new TeamTemplateError('invalid', `${path}.options is only allowed for type "enum"`)
      if (!Array.isArray(record['options'])) throw new TeamTemplateError('invalid', `${path}.options must be an array of strings`)
      if (record['options'].length === 0) throw new TeamTemplateError('invalid', `${path}.options must list at least one allowed value`)
      if (record['options'].length > 128) throw new TeamTemplateError('invalid', `${path}.options has too many entries (limit 128)`)
      options = []
      for (let optionIndex = 0; optionIndex < record['options'].length; optionIndex += 1) {
        const option = requiredText(record['options'][optionIndex], `${path}.options[${optionIndex}]`, 200)
        if (options.includes(option)) throw new TeamTemplateError('invalid', `${path}.options contains duplicate value "${option}"`)
        options.push(option)
      }
    }
    if (type === 'enum' && options === undefined) throw new TeamTemplateError('invalid', `${path}.options is required for type "enum"`)
    let pattern: string | undefined
    if (record['pattern'] !== undefined) {
      if (!textual) throw new TeamTemplateError('invalid', `${path}.pattern is only allowed for type "string" or "enum"`)
      pattern = requiredText(record['pattern'], `${path}.pattern`, 200)
      try {
        new RegExp(pattern)
      } catch {
        throw new TeamTemplateError('invalid', `${path}.pattern is not a valid regular expression`)
      }
    }
    let minLength: number | undefined
    let maxLength: number | undefined
    for (const key of ['minLength', 'maxLength'] as const) {
      const value = record[key]
      if (value === undefined) continue
      if (!textual) throw new TeamTemplateError('invalid', `${path}.${key} is only allowed for type "string" or "enum"`)
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_TEMPLATE_VARIABLE_VALUE) {
        throw new TeamTemplateError('invalid', `${path}.${key} must be an integer between 0 and ${MAX_TEMPLATE_VARIABLE_VALUE}`)
      }
      if (key === 'minLength') minLength = value
      else maxLength = value
    }
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
      throw new TeamTemplateError('invalid', `${path}.minLength must not exceed maxLength`)
    }
    let min: number | undefined
    let max: number | undefined
    for (const key of ['min', 'max'] as const) {
      const value = record[key]
      if (value === undefined) continue
      if (textual || type === 'boolean') throw new TeamTemplateError('invalid', `${path}.${key} is only allowed for type "number" or "integer"`)
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new TeamTemplateError('invalid', `${path}.${key} must be a finite number`)
      if (type === 'integer' && !Number.isSafeInteger(value)) throw new TeamTemplateError('invalid', `${path}.${key} must be a safe integer for type "integer"`)
      if (key === 'min') min = value
      else max = value
    }
    if (min !== undefined && max !== undefined && min > max) throw new TeamTemplateError('invalid', `${path}.min must not exceed max`)
    const declaration: TemplateVariable = omitUndefined({ name, type, description, required, options, pattern, minLength, maxLength, min, max })
    if (record['default'] !== undefined) {
      let canonical: string | undefined
      try {
        canonical = canonicalVariableValue(declaration, record['default'])
      } catch (error: unknown) {
        throw new TeamTemplateError('invalid', `${path}.default is invalid: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (canonical === undefined) throw new TeamTemplateError('invalid', `${path}.default must not be empty`)
      declaration.default = canonical
    }
    result.push(declaration)
  }
  return result
}

/** Collect the placeholder names referenced by text. */
function placeholderNames(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(PLACEHOLDER)) names.push(match[1]!)
  return names
}

/** Throw when any nested string holds a {{variable}} placeholder. */
function forbidPlaceholders(value: unknown, path: string): void {
  if (value === undefined) return
  if (typeof value === 'string') {
    for (const match of value.matchAll(PLACEHOLDER)) {
      throw new TeamTemplateError('invalid', `${path} cannot use template variable "${match[1]}"; variables apply only to goal, descriptions, roles and task text fields`)
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => forbidPlaceholders(item, `${path}[${index}]`))
    return
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) forbidPlaceholders(value[key], `${path}.${key}`)
  }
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
  const variables = normalizeTemplateVariables(record['variables'])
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
  if (variables !== undefined) {
    // Variables are only meaningful in free text. Identifiers, assignments,
    // providers, models, tool policies and task wiring stay literal so a
    // value can never silently change who runs what.
    const declared = new Set(variables.map(variable => variable.name))
    const checkAllowed = (text: string | undefined, path: string): void => {
      if (text === undefined) return
      for (const name of placeholderNames(text)) {
        if (!declared.has(name)) throw new TeamTemplateError('invalid', `${path} references undeclared template variable "${name}"`)
      }
    }
    checkAllowed(goal, 'template.goal')
    checkAllowed(profile.description, 'template.description')
    checkAllowed(profile.protocol, 'template.protocol')
    checkAllowed(profile.executionPrompt, 'template.executionPrompt')
    forbidPlaceholders(profile.fallback, 'template.fallback')
    forbidPlaceholders(profile.reviewPolicy, 'template.reviewPolicy')
    profile.members.forEach((member, index) => {
      const path = `template.members[${index}]`
      checkAllowed(member.role, `${path}.role`)
      checkAllowed(member.executionPrompt, `${path}.executionPrompt`)
      forbidPlaceholders({
        name: member.name,
        provider: member.provider,
        model: member.model,
        reasoningEffort: member.reasoningEffort,
        toolPolicy: member.toolPolicy,
        fallback: member.fallback,
      }, path)
    })
    profile.tasks.forEach((task, index) => {
      const path = `template.tasks[${index}]`
      checkAllowed(task.subject, `${path}.subject`)
      checkAllowed(task.description, `${path}.description`)
      checkAllowed(task.objective, `${path}.objective`)
      for (const list of ['inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals'] as const) {
        const items = task[list]
        if (items === undefined) continue
        items.forEach((item, itemIndex) => checkAllowed(item, `${path}.${list}[${itemIndex}]`))
      }
      forbidPlaceholders({
        id: task.id,
        assignee: task.assignee,
        dependencies: task.dependencies,
        kind: task.kind,
        round: task.round,
        reviewedTaskId: task.reviewedTaskId,
        sourceTaskId: task.sourceTaskId,
        sourceFindingIds: task.sourceFindingIds,
        coverageOf: task.coverageOf,
      }, path)
    })
  }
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
    variables,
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

/** Deterministic JSON (sorted object keys, undefined members omitted) used for digests and equality. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

/** sha256 digest over {name, definition} identifying one immutable revision. */
export function templateRevisionDigest(name: string, definition: TeamTemplateDefinition): string {
  return createHash('sha256').update(canonicalJson({ name, definition })).digest('hex')
}

function normalizeRevisionNote(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  return optionalText(value, path, 500)
}

function normalizeRevisionOrigin(value: unknown, path: string): TemplateRevisionOrigin | undefined {
  if (value === undefined) return undefined
  const record = asRecord(value, path)
  assertKeys(record, ['templateId', 'version'] as const, path)
  const templateId = requiredText(record['templateId'], `${path}.templateId`, 80)
  if (!CUSTOM_TEMPLATE_ID_PATTERN.test(templateId) && !isReservedTemplateId(templateId)) {
    throw new TeamTemplateError('invalid', `${path}.templateId is invalid`)
  }
  const version = record['version']
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new TeamTemplateError('invalid', `${path}.version must be a positive integer`)
  }
  return { templateId, version }
}

interface RevisionInput {
  version: number
  createdAt: string
  action: TemplateRevisionAction
  name: string
  definition: TeamTemplateDefinition
  rollbackOf?: number
  clonedFrom?: TemplateRevisionOrigin
  note?: string
}

function buildRevision(input: RevisionInput): TemplateRevision {
  return omitUndefined({
    version: input.version,
    createdAt: input.createdAt,
    action: input.action,
    name: input.name,
    definition: input.definition,
    digest: templateRevisionDigest(input.name, input.definition),
    rollbackOf: input.rollbackOf,
    clonedFrom: input.clonedFrom === undefined ? undefined : { ...input.clonedFrom },
    note: input.note,
  })
}

function normalizeStoredRevision(value: unknown, index: number, maxMembers: number): TemplateRevision {
  const path = `stored template revision ${index}`
  const record = asRecord(value, path)
  assertKeys(record, REVISION_KEYS, path)
  const version = record['version']
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new Error('stored template revision version is invalid')
  const createdAt = requiredText(record['createdAt'], `${path}.createdAt`, 64)
  const action = record['action']
  if (typeof action !== 'string' || !(REVISION_ACTIONS as readonly string[]).includes(action)) throw new Error('stored template revision action is invalid')
  const name = normalizeTemplateName(record['name'])
  const definition = normalizeTemplateDefinition(record['definition'], maxMembers)
  const digest = record['digest']
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('stored template revision digest is invalid')
  if (digest !== templateRevisionDigest(name, definition)) throw new Error('stored template revision digest mismatch')
  let rollbackOf: number | undefined
  if (record['rollbackOf'] !== undefined) {
    const target = record['rollbackOf']
    if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 1) throw new Error('stored template revision rollbackOf is invalid')
    rollbackOf = target
  }
  const clonedFrom = normalizeRevisionOrigin(record['clonedFrom'], `${path}.clonedFrom`)
  const note = normalizeRevisionNote(record['note'], `${path}.note`)
  return buildRevision({ version, createdAt, action: action as TemplateRevisionAction, name, definition, rollbackOf, clonedFrom, note })
}

function normalizeStoredTemplate(value: unknown, maxMembers: number, storeVersion: 1 | 2): CustomTeamTemplate {
  const record = asRecord(value, 'stored template')
  if (storeVersion === 1) {
    assertKeys(record, STORED_KEYS_V1, 'stored template')
    if (record['schemaVersion'] !== 1) throw new Error('unsupported stored template schemaVersion')
  } else {
    assertKeys(record, STORED_KEYS, 'stored template')
    if (record['schemaVersion'] !== TEMPLATE_SCHEMA_VERSION) throw new Error('unsupported stored template schemaVersion')
  }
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
  let revisions: TemplateRevision[]
  if (storeVersion === 1) {
    // v1 had no history: the stored version becomes both the first and the current revision.
    revisions = [buildRevision({ version, createdAt: updatedAt, action: version > 1 ? 'update' : 'create', name, definition })]
  } else {
    const rawRevisions = record['revisions']
    if (!Array.isArray(rawRevisions) || rawRevisions.length === 0) throw new Error('stored template revisions are invalid')
    if (rawRevisions.length > MAX_TEMPLATE_REVISIONS) throw new Error('stored template revisions exceed the limit')
    revisions = rawRevisions.map((entry, index) => normalizeStoredRevision(entry, index, maxMembers))
    for (let index = 1; index < revisions.length; index += 1) {
      if (revisions[index]!.version <= revisions[index - 1]!.version) throw new Error('stored template revisions are not strictly increasing')
    }
    const last = revisions[revisions.length - 1]!
    if (last.version !== version || last.name !== name || last.createdAt !== updatedAt) throw new Error('stored template head does not match its latest revision')
    if (canonicalJson(last.definition) !== canonicalJson(definition)) throw new Error('stored template definition does not match its latest revision')
  }
  return { schemaVersion: TEMPLATE_SCHEMA_VERSION, id, name, version, createdAt, updatedAt, source, definition, revisions }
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
    if (!isRecord(parsed) || (parsed['schemaVersion'] !== 1 && parsed['schemaVersion'] !== TEMPLATE_SCHEMA_VERSION) || !Array.isArray(parsed['templates'])) {
      throw new Error('invalid store envelope')
    }
    const storeVersion: 1 | 2 = parsed['schemaVersion'] === 1 ? 1 : 2
    const seen = new Set<string>()
    for (const entry of parsed['templates']) {
      const template = normalizeStoredTemplate(entry, MAX_TEMPLATE_MEMBERS, storeVersion)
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

/** Options accepted when creating a custom template (v2 adds revision provenance). */
export interface CreateTemplateOptions extends TemplateStoreOptions {
  source?: TemplateSource
  revisionAction?: 'create' | 'import' | 'clone'
  clonedFrom?: TemplateRevisionOrigin
  note?: string
}

function assertRevisionCapacity(existing: CustomTeamTemplate): void {
  if (existing.revisions.length >= MAX_TEMPLATE_REVISIONS) {
    throw new TeamTemplateError('limit', `revision history limit reached (${MAX_TEMPLATE_REVISIONS}) for template "${existing.id}"; clone it into a new template to continue editing`)
  }
}

/** Create a custom template. `input` is `{ id?, name, goal, ...definition }`. */
export async function createTemplate(
  input: unknown,
  options: CreateTemplateOptions = {},
): Promise<TeamTemplateView> {
  const revisionAction = options.revisionAction ?? 'create'
  if (revisionAction !== 'create' && revisionAction !== 'import' && revisionAction !== 'clone') {
    throw new TeamTemplateError('invalid', 'options.revisionAction must be one of create, import, clone')
  }
  const note = normalizeRevisionNote(options.note, 'options.note')
  const clonedFrom = normalizeRevisionOrigin(options.clonedFrom, 'options.clonedFrom')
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
      revisions: [buildRevision({
        version: 1,
        createdAt: now,
        action: revisionAction,
        name: normalized.name,
        definition: normalized.definition,
        clonedFrom,
        note,
      })],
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
    assertRevisionCapacity(existing)
    const normalized = normalizeTemplateInput(input, {
      maxMembers: options.maxMembers ?? MAX_TEMPLATE_MEMBERS,
      existingName: existing.name,
      allowId: false,
    })
    const updatedAt = new Date().toISOString()
    const version = existing.version + 1
    const revision = buildRevision({
      version,
      createdAt: updatedAt,
      action: 'update',
      name: normalized.name,
      definition: normalized.definition,
    })
    const updated: CustomTeamTemplate = {
      ...existing,
      name: normalized.name,
      version,
      updatedAt,
      definition: normalized.definition,
      revisions: [...existing.revisions, revision],
    }
    const next = [...templates]
    next[index] = updated
    await writeStoreFile(file, next)
    return toView(updated)
  })
}

interface CloneTemplateOptions extends TemplateStoreOptions {
  pathLabel: string
}

async function cloneTemplateInternal(id: string, input: unknown, options: CloneTemplateOptions): Promise<TeamTemplateView> {
  const label = options.pathLabel
  const file = storePathOf(options)
  const builtin = findBuiltin(id)
  const body = input === undefined || input === null ? {} : asRecord(input, label)
  assertKeys(body, ['name', 'id', 'version'], label)
  let pickedVersion: number | undefined
  if (body['version'] !== undefined) {
    if (typeof body['version'] !== 'number' || !Number.isSafeInteger(body['version']) || body['version'] < 1) {
      throw new TeamTemplateError('invalid', label + '.version must be a positive integer')
    }
    pickedVersion = body['version']
  }
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    let sourceName: string
    let sourceDefinition: TeamTemplateDefinition
    let originVersion: number
    if (builtin !== undefined) {
      if (pickedVersion !== undefined && pickedVersion !== 1) throw new TeamTemplateError('not_found', 'template "' + id + '" has no revision ' + pickedVersion)
      sourceName = builtin.name
      sourceDefinition = builtin.definition
      originVersion = 1
    } else {
      const custom = templates.find((template) => template.id === id)
      if (custom === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
      const revision = pickedVersion === undefined ? undefined : custom.revisions.find((entry) => entry.version === pickedVersion)
      if (pickedVersion !== undefined && revision === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" has no revision ' + pickedVersion)
      sourceName = revision === undefined ? custom.name : revision.name
      sourceDefinition = revision === undefined ? custom.definition : revision.definition
      originVersion = revision === undefined ? custom.version : revision.version
    }
    const requestedName = body['name'] === undefined ? sourceName + ' copy' : normalizeTemplateName(body['name'])
    let targetId: string
    if (body['id'] !== undefined) {
      if (typeof body['id'] !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(body['id'])) {
        throw new TeamTemplateError('invalid', label + '.id must match ' + String(CUSTOM_TEMPLATE_ID_PATTERN))
      }
      if (isReservedTemplateId(body['id'])) throw new TeamTemplateError('invalid', 'template id "' + body['id'] + '" uses a reserved prefix')
      requireFreeTemplateId(templates, body['id'])
      targetId = body['id']
    } else {
      const base = templateIdFromName(requestedName)
      let candidate = base
      let suffix = 2
      while (templates.some((template) => template.id === candidate) || findBuiltin(candidate) !== undefined) {
        const tail = '-' + suffix
        candidate = base.slice(0, 64 - tail.length) + tail
        suffix += 1
        if (suffix > 1000) throw new TeamTemplateError('conflict', 'cannot allocate a free template id; pass an explicit id')
      }
      targetId = candidate
    }
    if (templates.length >= MAX_CUSTOM_TEMPLATES) {
      throw new TeamTemplateError('limit', 'custom template limit reached (' + MAX_CUSTOM_TEMPLATES + '); delete one before duplicating another')
    }
    const now = new Date().toISOString()
    const definition = cloneDefinition(sourceDefinition)
    const template: CustomTeamTemplate = {
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      id: targetId,
      name: requestedName,
      version: 1,
      createdAt: now,
      updatedAt: now,
      source: 'manual',
      definition,
      revisions: [buildRevision({
        version: 1,
        createdAt: now,
        action: 'clone',
        name: requestedName,
        definition,
        clonedFrom: { templateId: id, version: originVersion },
      })],
    }
    await writeStoreFile(file, [...templates, template])
    return toView(template)
  })
}

/** Copy any template (built-in or custom, optionally a specific revision) into a new custom template at version 1. */
export async function cloneTemplate(id: string, input: unknown = {}, options: TemplateStoreOptions = {}): Promise<TeamTemplateView> {
  return cloneTemplateInternal(id, input, { ...options, pathLabel: 'clone' })
}

/** Backwards-compatible alias of cloneTemplate; validation messages keep the historical "duplicate." prefix. */
export async function duplicateTemplate(id: string, input: unknown = {}, options: TemplateStoreOptions = {}): Promise<TeamTemplateView> {
  return cloneTemplateInternal(id, input, { ...options, pathLabel: 'duplicate' })
}

/** Restore the name and definition of an earlier revision as a new version. History is never rewritten. */
export async function rollbackTemplate(id: string, input: unknown, options: TemplateStoreOptions = {}): Promise<TeamTemplateView> {
  if (findBuiltin(id) !== undefined) {
    throw new TeamTemplateError('immutable', 'built-in template "' + id + '" is read-only; duplicate it to customize')
  }
  const body = asRecord(input, 'rollback')
  assertKeys(body, ['version', 'note'], 'rollback')
  const targetVersion = body['version']
  if (typeof targetVersion !== 'number' || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
    throw new TeamTemplateError('invalid', 'rollback.version must be a positive integer')
  }
  const note = normalizeRevisionNote(body['note'], 'rollback.note')
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const index = templates.findIndex((template) => template.id === id)
    if (index < 0) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
    const existing = templates[index]!
    if (targetVersion === existing.version) {
      throw new TeamTemplateError('conflict', 'template "' + id + '" is already at version ' + targetVersion)
    }
    const target = existing.revisions.find((entry) => entry.version === targetVersion)
    if (target === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" has no revision ' + targetVersion)
    assertRevisionCapacity(existing)
    const now = new Date().toISOString()
    const version = existing.version + 1
    const definition = cloneDefinition(target.definition)
    const revision = buildRevision({
      version,
      createdAt: now,
      action: 'rollback',
      name: target.name,
      definition,
      rollbackOf: target.version,
      note,
    })
    const updated: CustomTeamTemplate = {
      ...existing,
      name: target.name,
      version,
      updatedAt: now,
      definition,
      revisions: [...existing.revisions, revision],
    }
    const next = [...templates]
    next[index] = updated
    await writeStoreFile(file, next)
    return toView(updated)
  })
}

function builtinRevision(builtin: TeamTemplateView): TemplateRevisionView {
  return {
    version: 1,
    action: 'create',
    name: builtin.name,
    definition: cloneDefinition(builtin.definition),
    digest: templateRevisionDigest(builtin.name, builtin.definition),
    builtin: true,
  }
}

function toRevisionView(revision: TemplateRevision): TemplateRevisionView {
  const view: TemplateRevisionView = {
    version: revision.version,
    createdAt: revision.createdAt,
    action: revision.action,
    name: revision.name,
    definition: cloneDefinition(revision.definition),
    digest: revision.digest,
  }
  if (revision.rollbackOf !== undefined) view.rollbackOf = revision.rollbackOf
  if (revision.clonedFrom !== undefined) view.clonedFrom = { ...revision.clonedFrom }
  if (revision.note !== undefined) view.note = revision.note
  return view
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** Immutable revision history, oldest first. Built-ins expose one synthetic read-only revision. */
export async function listTemplateRevisions(id: string, options: TemplateStoreOptions = {}): Promise<TemplateRevisionView[]> {
  const builtin = findBuiltin(id)
  if (builtin !== undefined) return [builtinRevision(builtin)]
  if (!CUSTOM_TEMPLATE_ID_PATTERN.test(id) || isReservedTemplateId(id)) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const found = templates.find((template) => template.id === id)
    if (found === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
    return found.revisions.map(toRevisionView)
  })
}

/** One revision of a built-in or custom template; undefined when the template or version is absent. */
export async function getTemplateRevision(id: string, version: number, options: TemplateStoreOptions = {}): Promise<TemplateRevisionView | undefined> {
  if (!isPositiveSafeInteger(version)) return undefined
  const builtin = findBuiltin(id)
  if (builtin !== undefined) return version === 1 ? builtinRevision(builtin) : undefined
  if (!CUSTOM_TEMPLATE_ID_PATTERN.test(id) || isReservedTemplateId(id)) return undefined
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const found = templates.find((template) => template.id === id)
    if (found === undefined) return undefined
    const revision = found.revisions.find((entry) => entry.version === version)
    return revision === undefined ? undefined : toRevisionView(revision)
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
  // Cancelled tasks are lifecycle noise, not part of the reusable team shape:
  // they are dropped together with every reference to them (dependencies,
  // review/source links and coverage) so a captain-owned or cancelled task can
  // never become a ghost entry in a snapshot.
  const cancelledRefs = new Set<string>()
  // Match by the task's stored id only. Positional aliases (t1, t2, ...) are
  // reassigned after cancelled tasks are dropped and would collide with the
  // new local ids of kept tasks.
  team.tasks.forEach((task) => {
    if (task.status === 'cancelled') cancelledRefs.add(task.id)
  })
  const keptTasks = team.tasks.filter((task) => task.status !== 'cancelled')
  const keptIds = new Set(keptTasks.map((task) => task.id))
  const localIds = new Map(keptTasks.map((task, index) => [task.id, `t${index + 1}`] as const))
  const localRef = (id: string | undefined): string | undefined => id === undefined ? undefined : localIds.get(id)
  // A kept quality task can point at a cancelled task that is no longer in the
  // snapshot. Such a task stays in the template as ordinary work (its subject,
  // objective and acceptance criteria are preserved), because a review without
  // its implementation target or a repair without its source task would be an
  // invalid contract. The demotion cascades: a review of a demoted repair can
  // no longer be an independent quality gate either.
  const effectiveKinds = new Map<string, string | undefined>()
  for (const task of keptTasks) {
    effectiveKinds.set(task.id, task.kind !== undefined && (TASK_KINDS as readonly string[]).includes(task.kind) ? task.kind : undefined)
  }
  let demoted = true
  while (demoted) {
    demoted = false
    for (const task of keptTasks) {
      const kind = effectiveKinds.get(task.id)
      if (kind !== 'review' && kind !== 'repair') continue
      let invalid = false
      if (kind === 'review' && task.reviewedTaskId !== undefined) {
        if (cancelledRefs.has(task.reviewedTaskId)) invalid = true
        else if (keptIds.has(task.reviewedTaskId)) {
          const targetKind = effectiveKinds.get(task.reviewedTaskId)
          if (targetKind !== 'implementation' && targetKind !== 'repair') invalid = true
        }
      }
      if (kind === 'repair' && task.sourceTaskId !== undefined && cancelledRefs.has(task.sourceTaskId)) invalid = true
      if (invalid) {
        effectiveKinds.set(task.id, undefined)
        demoted = true
      }
    }
  }
  const tasks: Record<string, unknown>[] = []
  for (const task of keptTasks) {
    const localId = localIds.get(task.id)!
    if (task.assignee === undefined || task.assignee.trim() === '' || !memberNames.has(task.assignee)) {
      throw new TeamTemplateError('invalid', `task "${task.id}" has no assignee in the current roster; assign every task to a team member before saving it as a template`)
    }
    if (task.dependencies.some((dep) => !localIds.has(dep) && !cancelledRefs.has(dep))) {
      throw new TeamTemplateError('invalid', `task "${task.id}" depends on a task that is not in the team`)
    }
    const originalKind = task.kind !== undefined && (TASK_KINDS as readonly string[]).includes(task.kind) ? task.kind : undefined
    tasks.push(omitUndefined({
      id: localId,
      subject: redactTemplateSecrets(task.subject),
      description: redactOptional(task.description),
      assignee: task.assignee,
      dependencies: task.dependencies.filter((dep) => localIds.has(dep)).map((dep) => localIds.get(dep)!),
      kind: effectiveKinds.get(task.id),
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
      // A repair demoted for losing its source task no longer carries finding ids.
      sourceFindingIds: originalKind === 'repair' && effectiveKinds.get(task.id) === undefined
        ? undefined
        : (task.sourceFindingIds === undefined ? undefined : [...task.sourceFindingIds]),
      coverageOf: redactList(task.coverageOf?.filter((ref) => !cancelledRefs.has(ref))),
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
 * Templates that declare variables must be resolved first: pass the user's
 * values (or rely on defaults) here and the definition is resolved strictly —
 * unresolved required variables or invalid values throw instead of staging a
 * literal {{placeholder}} goal.
 */
export function templateToProfileConfig(definition: TeamTemplateDefinition, values?: unknown): TeamProfileConfig {
  const source = definition.variables !== undefined && definition.variables.length > 0
    ? resolveTemplateDefinition(definition, values ?? {})
    : definition
  const members: TeamProfileMemberConfig[] = source.members.map((member) => omitUndefined({
    name: member.name,
    role: member.role,
    provider: member.provider,
    model: member.model,
    reasoning_effort: member.reasoning_effort,
    executionPrompt: member.executionPrompt,
    fallback: member.fallback === undefined ? undefined : { provider: member.fallback.provider, model: member.fallback.model },
    tool_policy: member.tool_policy,
  }))
  const tasks: TeamProfileTaskConfig[] = source.tasks.map((task) => omitUndefined({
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
    description: source.description,
    protocol: source.protocol,
    executionPrompt: source.executionPrompt,
    fallback: source.fallback === undefined ? undefined : { provider: source.fallback.provider, model: source.fallback.model },
    taskPlanning: source.taskPlanning,
    reviewPolicy: source.reviewPolicy === undefined ? undefined : { ...source.reviewPolicy },
    members,
    tasks,
  })
}

/** List only the immutable built-in templates. */
export function builtinTemplates(): TeamTemplateView[] {
  return getBuiltinTemplates()
}

// ---------------------------------------------------------------------------
// Template variables: preview, strict resolution and rendering
// ---------------------------------------------------------------------------

export type TemplateVariableSource = 'value' | 'default' | 'empty' | 'missing' | 'invalid'

/** Resolution state of one declared variable. */
export interface TemplateVariableState {
  name: string
  type: TemplateVariableType
  required: boolean
  description?: string
  /** True only when the caller supplied a usable or invalid non-empty value. */
  provided: boolean
  resolved: boolean
  source: TemplateVariableSource
  value?: string
  error?: string
}

export type TemplateRenderIssueCode = 'missing_required' | 'invalid_value' | 'unknown_variable' | 'unresolved_placeholder' | 'invalid_definition'

export interface TemplateRenderIssue {
  code: TemplateRenderIssueCode
  variable?: string
  path?: string
  message: string
}

/** Result of previewing a definition with a set of values. Never contains unresolved required state when ready is true. */
export interface TemplatePreview {
  definition: TeamTemplateDefinition
  variables: TemplateVariableState[]
  unresolved: string[]
  issues: TemplateRenderIssue[]
  ready: boolean
  warnings: string[]
}

const TEMPLATE_TEXT_LIST_FIELDS = ['inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals'] as const

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Names declared as {{name}} in the substitutable text fields of a definition. */
function scanTemplateText(definition: TeamTemplateDefinition): Set<string> {
  const found = new Set<string>()
  const scan = (text: string | undefined): void => {
    if (text === undefined) return
    for (const name of placeholderNames(text)) found.add(name)
  }
  scan(definition.goal)
  scan(definition.description)
  scan(definition.protocol)
  scan(definition.executionPrompt)
  for (const member of definition.members) {
    scan(member.role)
    scan(member.executionPrompt)
  }
  for (const task of definition.tasks) {
    scan(task.subject)
    scan(task.description)
    scan(task.objective)
    for (const field of TEMPLATE_TEXT_LIST_FIELDS) {
      const items = task[field]
      if (items === undefined) continue
      for (const item of items) scan(item)
    }
  }
  return found
}

/**
 * Substitute declared placeholders in the free-text fields only, in a single
 * pass, then drop the variable declarations. Injected values are never
 * rescanned, so a value containing {{other}} stays literal text.
 */
function renderDefinitionWithValues(definition: TeamTemplateDefinition, replacements: Map<string, string>): TeamTemplateDefinition {
  const rendered = cloneDefinition(definition)
  delete rendered.variables
  if (replacements.size === 0) return rendered
  const pattern = new RegExp('\\{\\{\\s*(' + [...replacements.keys()].map(escapeRegExp).join('|') + ')\\s*\\}\\}', 'g')
  const substitute = (text: string): string => text.replace(pattern, (whole: string, name: string) => {
    const value = replacements.get(name)
    return value === undefined ? whole : value
  })
  rendered.goal = substitute(rendered.goal)
  if (rendered.description !== undefined) rendered.description = substitute(rendered.description)
  if (rendered.protocol !== undefined) rendered.protocol = substitute(rendered.protocol)
  if (rendered.executionPrompt !== undefined) rendered.executionPrompt = substitute(rendered.executionPrompt)
  for (const member of rendered.members) {
    if (member.role !== undefined) member.role = substitute(member.role)
    if (member.executionPrompt !== undefined) member.executionPrompt = substitute(member.executionPrompt)
  }
  for (const task of rendered.tasks) {
    task.subject = substitute(task.subject)
    if (task.description !== undefined) task.description = substitute(task.description)
    if (task.objective !== undefined) task.objective = substitute(task.objective)
    for (const field of TEMPLATE_TEXT_LIST_FIELDS) {
      const items = task[field]
      if (items === undefined) continue
      task[field] = items.map(substitute)
    }
  }
  return rendered
}

/**
 * Render a definition with caller values without throwing for missing or
 * invalid individual values: those are reported in issues/unresolved and
 * ready=false, and the offending placeholder stays visible. Structural
 * definition errors and a non-object values argument still throw.
 */
export function previewTemplateDefinition(
  definition: TeamTemplateDefinition,
  values: unknown = {},
  options: { maxMembers?: number } = {},
): TemplatePreview {
  const maxMembers = options.maxMembers ?? MAX_TEMPLATE_MEMBERS
  const normalized = normalizeTemplateDefinition(definition, maxMembers)
  const declared = normalized.variables ?? []
  const suppliedValues: unknown = values === undefined || values === null ? {} : values
  if (!isRecord(suppliedValues)) throw new TeamTemplateError('invalid', 'template variables must be an object mapping variable names to values')
  const provided = suppliedValues as Record<string, unknown>
  const declaredNames = new Set(declared.map((variable) => variable.name))
  const issues: TemplateRenderIssue[] = []
  const unresolved: string[] = []
  const replacements = new Map<string, string>()
  const states: TemplateVariableState[] = []
  const warnings: string[] = []
  for (const key of Object.keys(provided)) {
    if (!declaredNames.has(key)) {
      issues.push({ code: 'unknown_variable', variable: key, message: 'value "' + key + '" does not match any declared template variable' })
    }
  }
  const used = scanTemplateText(normalized)
  for (const variable of declared) {
    const base = omitUndefined({ name: variable.name, type: variable.type, required: variable.required, description: variable.description })
    const hasOwn = Object.prototype.hasOwnProperty.call(provided, variable.name)
    const raw = hasOwn ? provided[variable.name] : undefined
    let handled = false
    if (hasOwn && raw !== undefined && raw !== null) {
      let canonical: string | undefined
      let error: string | undefined
      try {
        canonical = canonicalVariableValue(variable, raw)
      } catch (caught: unknown) {
        error = caught instanceof Error ? caught.message : String(caught)
      }
      if (error !== undefined) {
        states.push({ ...base, provided: true, resolved: false, source: 'invalid', error })
        issues.push({ code: 'invalid_value', variable: variable.name, message: error })
        if (variable.required) unresolved.push(variable.name)
        handled = true
      } else if (canonical !== undefined) {
        states.push({ ...base, provided: true, resolved: true, source: 'value', value: canonical })
        replacements.set(variable.name, canonical)
        handled = true
      }
    }
    if (handled) continue
    if (variable.default !== undefined) {
      let canonical: string | undefined
      let error: string | undefined
      try {
        canonical = canonicalVariableValue(variable, variable.default)
      } catch (caught: unknown) {
        error = caught instanceof Error ? caught.message : String(caught)
      }
      if (error !== undefined || canonical === undefined) {
        const message = error ?? ('variable "' + variable.name + '" default must not be empty')
        states.push({ ...base, provided: false, resolved: false, source: 'invalid', error: message })
        issues.push({ code: 'invalid_value', variable: variable.name, message })
        if (variable.required) unresolved.push(variable.name)
        continue
      }
      states.push({ ...base, provided: false, resolved: true, source: 'default', value: canonical })
      replacements.set(variable.name, canonical)
      continue
    }
    if (variable.required) {
      const message = 'required template variable "' + variable.name + '" was not provided'
      states.push({ ...base, provided: false, resolved: false, source: 'missing', error: message })
      unresolved.push(variable.name)
      issues.push({ code: 'missing_required', variable: variable.name, message })
      continue
    }
    states.push({ ...base, provided: false, resolved: true, source: 'empty', value: '' })
    replacements.set(variable.name, '')
  }
  for (const variable of declared) {
    if (!used.has(variable.name)) warnings.push('variable "' + variable.name + '" is declared but never used in the template')
  }
  let candidate: TeamTemplateDefinition
  try {
    candidate = renderDefinitionWithValues(normalized, replacements)
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught)
    issues.push({ code: 'invalid_definition', message: 'rendered template is invalid: ' + message })
    return { definition: normalized, variables: states, unresolved, issues, ready: false, warnings }
  }
  // A declared placeholder that survived substitution means a value was not
  // resolved; report it explicitly in addition to the specific issue. A name
  // that was substituted is skipped: any {{name}} left in the rendered text
  // came from an injected value and stays literal, never re-scanned.
  const leftover = scanTemplateText(candidate)
  for (const name of declaredNames) {
    if (replacements.has(name)) continue
    if (!leftover.has(name)) continue
    if (unresolved.includes(name)) continue
    unresolved.push(name)
    issues.push({ code: 'unresolved_placeholder', variable: name, message: 'template variable "' + name + '" could not be resolved' })
  }
  let rendered: TeamTemplateDefinition
  try {
    rendered = normalizeTemplateDefinition(candidate, maxMembers)
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught)
    issues.push({ code: 'invalid_definition', message: 'rendered template is invalid: ' + message })
    return { definition: candidate, variables: states, unresolved, issues, ready: false, warnings }
  }
  return { definition: rendered, variables: states, unresolved, issues, ready: unresolved.length === 0 && issues.length === 0, warnings }
}

/**
 * Strict resolution: returns the rendered definition (variables removed) or
 * throws TeamTemplateError('invalid') listing unresolved required variables,
 * invalid values, unknown keys or an invalid rendered result.
 */
export function resolveTemplateDefinition(definition: TeamTemplateDefinition, values: unknown = {}): TeamTemplateDefinition {
  const preview = previewTemplateDefinition(definition, values)
  if (preview.ready) return preview.definition
  const parts: string[] = []
  if (preview.unresolved.length > 0) parts.push('unresolved required template variables: ' + preview.unresolved.join(', '))
  for (const issue of preview.issues) {
    if (issue.code === 'missing_required' || issue.code === 'unresolved_placeholder') continue
    if (!parts.includes(issue.message)) parts.push(issue.message)
  }
  if (parts.length === 0) parts.push(preview.issues[0]?.message ?? 'template variables could not be resolved')
  throw new TeamTemplateError('invalid', parts.join('; '))
}

/** Preview of a stored template with values; built-ins and custom templates share the shape. */
export interface TemplatePreviewView extends TemplatePreview {
  templateId: string
  name: string
  builtin: boolean
  readOnly: boolean
  version: number
}

/** Preview any template by id without staging it. Missing/invalid values are reported, not thrown. */
export async function previewTemplate(id: string, values: unknown = {}, options: TemplateStoreOptions = {}): Promise<TemplatePreviewView> {
  const template = await getTemplate(id, options)
  if (template === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
  const preview = previewTemplateDefinition(template.definition, values, { maxMembers: options.maxMembers ?? MAX_TEMPLATE_MEMBERS })
  return { templateId: template.id, name: template.name, builtin: template.builtin, readOnly: template.readOnly, version: template.version, ...preview }
}

// ---------------------------------------------------------------------------
// Revision diffs
// ---------------------------------------------------------------------------

export interface TemplateDiffChange {
  /** JSON-pointer-like path, e.g. /members/reviewer/role or /tasks/t2/acceptance. */
  path: string
  kind: 'added' | 'removed' | 'changed'
  before?: unknown
  after?: unknown
}

function cloneJsonValue<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

/**
 * Structural diff between two template definitions. Members are keyed by name,
 * tasks by id and variables by variable name; a whole member/task/variable that
 * appears or disappears is reported at its container path, a changed field at
 * its field path. Output order is deterministic.
 */
export function diffTemplateDefinitions(before: TeamTemplateDefinition, after: TeamTemplateDefinition): TemplateDiffChange[] {
  const left = normalizeTemplateDefinition(before, MAX_TEMPLATE_MEMBERS)
  const right = normalizeTemplateDefinition(after, MAX_TEMPLATE_MEMBERS)
  const changes: TemplateDiffChange[] = []
  const leftRecord = left as unknown as Record<string, unknown>
  const rightRecord = right as unknown as Record<string, unknown>
  const compareWhole = (path: string, a: unknown, b: unknown): void => {
    if (a === undefined && b === undefined) return
    if (a === undefined) { changes.push({ path, kind: 'added', after: cloneJsonValue(b) }); return }
    if (b === undefined) { changes.push({ path, kind: 'removed', before: cloneJsonValue(a) }); return }
    if (!jsonValuesEqual(a, b)) changes.push({ path, kind: 'changed', before: cloneJsonValue(a), after: cloneJsonValue(b) })
  }
  const compareFields = (basePath: string, a: Record<string, unknown>, b: Record<string, unknown>): void => {
    const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort()
    for (const key of keys) {
      const beforeValue = a[key]
      const afterValue = b[key]
      if (beforeValue === undefined && afterValue === undefined) continue
      const path = basePath + '/' + key
      if (beforeValue === undefined) changes.push({ path, kind: 'added', after: cloneJsonValue(afterValue) })
      else if (afterValue === undefined) changes.push({ path, kind: 'removed', before: cloneJsonValue(beforeValue) })
      else if (!jsonValuesEqual(beforeValue, afterValue)) changes.push({ path, kind: 'changed', before: cloneJsonValue(beforeValue), after: cloneJsonValue(afterValue) })
    }
  }
  for (const key of ['goal', 'description', 'protocol', 'executionPrompt', 'taskPlanning', 'fallback', 'reviewPolicy']) {
    compareWhole('/' + key, leftRecord[key], rightRecord[key])
  }
  const diffKeyed = (segment: string, leftItems: Array<{ key: string; value: unknown }>, rightItems: Array<{ key: string; value: unknown }>): void => {
    const leftMap = new Map(leftItems.map((item) => [item.key, item.value] as const))
    const rightMap = new Map(rightItems.map((item) => [item.key, item.value] as const))
    const rightOnly: string[] = []
    for (const item of rightItems) if (!leftMap.has(item.key)) rightOnly.push(item.key)
    const leftOnly: string[] = []
    for (const item of leftItems) if (!rightMap.has(item.key)) leftOnly.push(item.key)
    for (const item of rightItems) {
      const basePath = '/' + segment + '/' + item.key
      if (!leftMap.has(item.key)) {
        changes.push({ path: basePath, kind: 'added', after: cloneJsonValue(item.value) })
        continue
      }
      compareFields(basePath, leftMap.get(item.key) as Record<string, unknown>, item.value as Record<string, unknown>)
    }
    for (const key of leftOnly) {
      changes.push({ path: '/' + segment + '/' + key, kind: 'removed', before: cloneJsonValue(leftMap.get(key)) })
    }
    void rightOnly
  }
  diffKeyed('members', left.members.map((member) => ({ key: member.name, value: member })), right.members.map((member) => ({ key: member.name, value: member })))
  diffKeyed('tasks', left.tasks.map((task) => ({ key: task.id, value: task })), right.tasks.map((task) => ({ key: task.id, value: task })))
  const leftVariables = new Map((left.variables ?? []).map((variable) => [variable.name, variable] as const))
  const rightVariables = new Map((right.variables ?? []).map((variable) => [variable.name, variable] as const))
  const variableNames: string[] = []
  for (const variable of right.variables ?? []) variableNames.push('u:' + variable.name)
  for (const variable of left.variables ?? []) if (!rightVariables.has(variable.name)) variableNames.push('u:' + variable.name)
  for (const tagged of variableNames) {
    const name = tagged.slice(2)
    compareWhole('/variables/' + name, leftVariables.get(name), rightVariables.get(name))
  }
  return changes
}

export interface TemplateRevisionDiffSummary { total: number; added: number; removed: number; changed: number }

export interface TemplateRevisionDiff {
  templateId: string
  fromVersion: number
  toVersion: number
  identical: boolean
  changes: TemplateDiffChange[]
  summary: TemplateRevisionDiffSummary
  from: TemplateRevisionView
  to: TemplateRevisionView
}

/** Compare two revisions of one template (built-ins expose revision 1 only). */
export async function diffTemplateRevisions(id: string, fromVersion: number, toVersion: number, options: TemplateStoreOptions = {}): Promise<TemplateRevisionDiff> {
  for (const pair of [['fromVersion', fromVersion], ['toVersion', toVersion]] as const) {
    if (typeof pair[1] !== 'number' || !Number.isSafeInteger(pair[1]) || pair[1] < 1) {
      throw new TeamTemplateError('invalid', 'revision diff ' + pair[0] + ' must be a positive integer')
    }
  }
  const from = await getTemplateRevision(id, fromVersion, options)
  if (from === undefined) {
    const template = await getTemplate(id, options)
    if (template === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
    throw new TeamTemplateError('not_found', 'template "' + id + '" has no revision ' + fromVersion)
  }
  const to = await getTemplateRevision(id, toVersion, options)
  if (to === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" has no revision ' + toVersion)
  const changes: TemplateDiffChange[] = []
  if (from.name !== to.name) changes.push({ path: '/name', kind: 'changed', before: from.name, after: to.name })
  if (!jsonValuesEqual(from.definition, to.definition)) changes.push(...diffTemplateDefinitions(from.definition, to.definition))
  const summary: TemplateRevisionDiffSummary = { total: changes.length, added: 0, removed: 0, changed: 0 }
  for (const change of changes) summary[change.kind] += 1
  return { templateId: id, fromVersion, toVersion, identical: changes.length === 0, changes, summary, from, to }
}

// ---------------------------------------------------------------------------
// Portable export / import packages
// ---------------------------------------------------------------------------

export interface TemplatePackageTemplate {
  schemaVersion: typeof TEMPLATE_SCHEMA_VERSION
  id: string
  name: string
  version: number
  definition: TeamTemplateDefinition
}

export interface TemplatePackageRedaction { applied: boolean; fields: string[]; warning: string | null }

export interface TemplatePackageWarning { code: string; message: string }

/** Portable single-template package. Only the head definition travels; history stays local. */
export interface TemplatePackage {
  kind: typeof TEMPLATE_PACKAGE_KIND
  packageVersion: typeof TEMPLATE_PACKAGE_SCHEMA_VERSION
  exportedAt: string
  template: TemplatePackageTemplate
  redaction: TemplatePackageRedaction
  warnings: TemplatePackageWarning[]
}

export type TemplateImportCollisionMode = (typeof TEMPLATE_IMPORT_COLLISION_MODES)[number]

export interface ImportTemplatePackageOptions extends TemplateStoreOptions {
  onCollision?: TemplateImportCollisionMode
  name?: string
  id?: string
}

export interface TemplateImportResult {
  action: 'created' | 'updated' | 'renamed' | 'skipped'
  collision: boolean
  template: TeamTemplateView
  renamedFrom?: { name: string; id: string }
  warnings: string[]
}

function scrubExportText(value: string | undefined, path: string, fields: string[]): string | undefined {
  if (value === undefined) return undefined
  const cleaned = redactTemplateSecrets(value)
  if (cleaned !== value) fields.push(path)
  return cleaned
}

/**
 * Redact credential-like material from every free-text field (and variable
 * descriptions) of a definition, recording JSON-pointer paths. A variable
 * default that contains credential-like material is rejected instead of being
 * silently rewritten: rewriting it could break enum/pattern validity.
 */
function redactDefinitionForSharing(definition: TeamTemplateDefinition): { definition: TeamTemplateDefinition; fields: string[] } {
  const clone = cloneDefinition(definition)
  const fields: string[] = []
  clone.goal = scrubExportText(clone.goal, '/goal', fields) ?? clone.goal
  clone.description = scrubExportText(clone.description, '/description', fields)
  clone.protocol = scrubExportText(clone.protocol, '/protocol', fields)
  clone.executionPrompt = scrubExportText(clone.executionPrompt, '/executionPrompt', fields)
  clone.members.forEach((member, index) => {
    member.role = scrubExportText(member.role, '/members/' + index + '/role', fields)
    member.executionPrompt = scrubExportText(member.executionPrompt, '/members/' + index + '/executionPrompt', fields)
  })
  clone.tasks.forEach((task, index) => {
    task.subject = scrubExportText(task.subject, '/tasks/' + index + '/subject', fields) ?? task.subject
    task.description = scrubExportText(task.description, '/tasks/' + index + '/description', fields)
    task.objective = scrubExportText(task.objective, '/tasks/' + index + '/objective', fields)
    for (const field of TEMPLATE_TEXT_LIST_FIELDS) {
      const items = task[field]
      if (items === undefined) continue
      const cleaned: string[] = []
      items.forEach((item, itemIndex) => {
        cleaned.push(scrubExportText(item, '/tasks/' + index + '/' + field + '/' + itemIndex, fields) ?? item)
      })
      task[field] = cleaned
    }
  })
  for (const variable of clone.variables ?? []) {
    if (variable.default !== undefined && redactTemplateSecrets(variable.default) !== variable.default) {
      throw new TeamTemplateError('invalid', 'variable "' + variable.name + '" default contains credential-like material; remove it from the template before sharing it')
    }
    const description = scrubExportText(variable.description, '/variables/' + variable.name + '/description', fields)
    if (description === undefined) delete variable.description
    else variable.description = description
  }
  return { definition: clone, fields }
}

/** Export one template (built-in or custom) as a portable, secret-redacted package. */
export async function exportTemplatePackage(id: string, options: TemplateStoreOptions = {}): Promise<TemplatePackage> {
  const template = await getTemplate(id, options)
  if (template === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
  const { definition, fields } = redactDefinitionForSharing(template.definition)
  const warnings: TemplatePackageWarning[] = []
  let warning: string | null = null
  if (fields.length > 0) {
    warning = 'credential-like material was redacted before export: ' + fields.join(', ')
    warnings.push({ code: 'secrets_redacted', message: warning })
  }
  return {
    kind: TEMPLATE_PACKAGE_KIND,
    packageVersion: TEMPLATE_PACKAGE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    template: { schemaVersion: TEMPLATE_SCHEMA_VERSION, id: template.id, name: template.name, version: template.version, definition },
    redaction: { applied: fields.length > 0, fields, warning },
    warnings,
  }
}

function allocateImportName(baseName: string, templates: readonly CustomTeamTemplate[]): string {
  const taken = new Set<string>()
  for (const builtin of getBuiltinTemplates()) taken.add(builtin.name)
  for (const template of templates) taken.add(template.name)
  const fit = (candidate: string): string => candidate.length <= MAX_TEMPLATE_NAME ? candidate : candidate.slice(0, MAX_TEMPLATE_NAME).trim()
  if (!taken.has(baseName)) return baseName
  const first = fit(baseName + ' (imported)')
  if (!taken.has(first)) return first
  for (let suffix = 2; suffix < 100000; suffix++) {
    const tail = ' (imported ' + suffix + ')'
    const stem = baseName.length + tail.length <= MAX_TEMPLATE_NAME ? baseName : baseName.slice(0, MAX_TEMPLATE_NAME - tail.length).trim()
    const candidate = stem + tail
    if (!taken.has(candidate)) return candidate
  }
  throw new TeamTemplateError('limit', 'cannot allocate a free template name for import')
}

function allocateFreeTemplateId(templates: readonly CustomTeamTemplate[], name: string): string {
  const taken = (candidate: string): boolean => templates.some((template) => template.id === candidate) || findBuiltin(candidate) !== undefined || isReservedTemplateId(candidate)
  const base = templateIdFromName(name)
  if (!taken(base)) return base
  for (let suffix = 2; suffix < 100000; suffix++) {
    const tail = '-' + suffix
    const candidate = base.slice(0, 64 - tail.length).replace(/-+$/g, '') + tail
    if (!taken(candidate)) return candidate
  }
  throw new TeamTemplateError('limit', 'cannot allocate a free template id for import')
}

/**
 * Import a single-template package (object or JSON string). The incoming
 * definition is fully validated and secret-redacted before it touches the
 * store. Id collisions are resolved by onCollision:
 * - error (default): fail with conflict;
 * - rename: import as a new template under a free name and id;
 * - overwrite: append a new revision to the existing custom template;
 * - skip: return the existing template untouched.
 * Built-in templates are never overwritten.
 */
export async function importTemplatePackage(input: unknown, options: ImportTemplatePackageOptions = {}): Promise<TemplateImportResult> {
  const mode: TemplateImportCollisionMode = options.onCollision ?? 'error'
  if (!(TEMPLATE_IMPORT_COLLISION_MODES as readonly string[]).includes(mode)) {
    throw new TeamTemplateError('invalid', 'options.onCollision must be one of ' + TEMPLATE_IMPORT_COLLISION_MODES.join(', '))
  }
  let parsed: unknown = input
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input)
    } catch {
      throw new TeamTemplateError('invalid', 'template package is not valid JSON')
    }
  }
  const pkg = asRecord(parsed, 'package')
  assertKeys(pkg, ['kind', 'packageVersion', 'exportedAt', 'template', 'redaction', 'warnings'], 'package')
  if (pkg['kind'] !== TEMPLATE_PACKAGE_KIND) throw new TeamTemplateError('invalid', 'package.kind must be "' + TEMPLATE_PACKAGE_KIND + '"')
  if (pkg['packageVersion'] !== TEMPLATE_PACKAGE_SCHEMA_VERSION) {
    throw new TeamTemplateError('invalid', 'unsupported template package version ' + JSON.stringify(pkg['packageVersion'] ?? null) + '; expected ' + TEMPLATE_PACKAGE_SCHEMA_VERSION)
  }
  if (pkg['exportedAt'] !== undefined && typeof pkg['exportedAt'] !== 'string') throw new TeamTemplateError('invalid', 'package.exportedAt must be a string')
  const rawTemplate = asRecord(pkg['template'], 'package.template')
  assertKeys(rawTemplate, ['schemaVersion', 'id', 'name', 'version', 'definition'], 'package.template')
  const schemaVersion = rawTemplate['schemaVersion']
  if (schemaVersion !== 1 && schemaVersion !== TEMPLATE_SCHEMA_VERSION) {
    throw new TeamTemplateError('invalid', 'unsupported template schemaVersion ' + JSON.stringify(schemaVersion ?? null) + ' in package')
  }
  const rawId = rawTemplate['id']
  if (typeof rawId !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(rawId)) {
    throw new TeamTemplateError('invalid', 'package.template.id must match ' + String(CUSTOM_TEMPLATE_ID_PATTERN))
  }
  const importedName = normalizeTemplateName(rawTemplate['name'])
  const rawVersion = rawTemplate['version']
  if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 1) {
    throw new TeamTemplateError('invalid', 'package.template.version must be a positive integer')
  }
  const maxMembers = options.maxMembers ?? MAX_TEMPLATE_MEMBERS
  const rawDefinition = rawTemplate['definition']
  if (!isRecord(rawDefinition)) throw new TeamTemplateError('invalid', 'package.template.definition must be an object')
  assertKeys(rawDefinition, DEFINITION_KEYS, 'package.template.definition')
  const normalizedDefinition = normalizeTemplateDefinition(rawDefinition, maxMembers)
  const { definition, fields } = redactDefinitionForSharing(normalizedDefinition)
  const warnings: string[] = []
  if (fields.length > 0) warnings.push('credential-like material was redacted on import from: ' + fields.join(', '))
  let overrideName: string | undefined
  if (options.name !== undefined) overrideName = normalizeTemplateName(options.name)
  let overrideId: string | undefined
  if (options.id !== undefined) {
    if (typeof options.id !== 'string' || !CUSTOM_TEMPLATE_ID_PATTERN.test(options.id)) {
      throw new TeamTemplateError('invalid', 'options.id must match ' + String(CUSTOM_TEMPLATE_ID_PATTERN))
    }
    if (isReservedTemplateId(options.id)) throw new TeamTemplateError('invalid', 'options.id uses a reserved prefix')
    overrideId = options.id
  }
  // A package keeps its own id unless the caller renames it. Deriving the id
  // from the name would make an exported built-in (id "builtin-...", any
  // display name) import as an unrelated custom template instead of hitting
  // the built-in collision rules. Unknown reserved ids fail closed.
  if (findBuiltin(rawId) === undefined && isReservedTemplateId(rawId)) {
    throw new TeamTemplateError('invalid', 'package.template.id uses a reserved prefix')
  }
  const chosenName = overrideName ?? importedName
  const chosenId = overrideId ?? (overrideName !== undefined ? templateIdFromName(chosenName) : rawId)
  const file = storePathOf(options)
  return withTemplateStoreLock(file, async () => {
    const { templates } = await readStoreFile(file)
    const existingCustom = templates.find((template) => template.id === chosenId)
    const existingBuiltin = findBuiltin(chosenId)
    const collides = existingCustom !== undefined || existingBuiltin !== undefined
    if (!collides) {
      if (templates.length >= MAX_CUSTOM_TEMPLATES) {
        throw new TeamTemplateError('limit', 'custom template limit reached (' + MAX_CUSTOM_TEMPLATES + '); delete one before importing another')
      }
      const now = new Date().toISOString()
      const template: CustomTeamTemplate = {
        schemaVersion: TEMPLATE_SCHEMA_VERSION,
        id: chosenId,
        name: chosenName,
        version: 1,
        createdAt: now,
        updatedAt: now,
        source: 'manual',
        definition,
        revisions: [buildRevision({ version: 1, createdAt: now, action: 'import', name: chosenName, definition })],
      }
      await writeStoreFile(file, [...templates, template])
      return { action: 'created', collision: false, template: toView(template), warnings }
    }
    if (mode === 'error') {
      throw new TeamTemplateError('conflict', 'template "' + chosenId + '" already exists; import with onCollision rename, overwrite or skip')
    }
    if (mode === 'skip') {
      const view = existingCustom !== undefined ? toView(existingCustom) : existingBuiltin!
      warnings.push('template "' + chosenId + '" already exists; import skipped')
      return { action: 'skipped', collision: true, template: view, warnings }
    }
    if (mode === 'overwrite') {
      if (existingCustom === undefined) {
        throw new TeamTemplateError('immutable', 'built-in template "' + chosenId + '" is read-only; import with onCollision rename to keep a copy')
      }
      if (templates.length > MAX_CUSTOM_TEMPLATES) throw new TeamTemplateError('limit', 'custom template limit reached (' + MAX_CUSTOM_TEMPLATES + ')')
      assertRevisionCapacity(existingCustom)
      const updatedAt = new Date().toISOString()
      const version = existingCustom.version + 1
      const revision = buildRevision({ version, createdAt: updatedAt, action: 'import', name: chosenName, definition })
      const updated: CustomTeamTemplate = { ...existingCustom, name: chosenName, version, updatedAt, definition, revisions: [...existingCustom.revisions, revision] }
      const next = templates.map((template) => template.id === updated.id ? updated : template)
      await writeStoreFile(file, next)
      warnings.push('template "' + chosenId + '" already existed; imported as revision ' + version)
      return { action: 'updated', collision: true, template: toView(updated), warnings }
    }
    // rename: allocate a free name and a free id; the colliding target is untouched.
    if (templates.length >= MAX_CUSTOM_TEMPLATES) {
      throw new TeamTemplateError('limit', 'custom template limit reached (' + MAX_CUSTOM_TEMPLATES + '); delete one before importing another')
    }
    const renamedName = allocateImportName(chosenName, templates)
    const renamedId = allocateFreeTemplateId(templates, renamedName)
    const now = new Date().toISOString()
    const template: CustomTeamTemplate = {
      schemaVersion: TEMPLATE_SCHEMA_VERSION,
      id: renamedId,
      name: renamedName,
      version: 1,
      createdAt: now,
      updatedAt: now,
      source: 'manual',
      definition,
      revisions: [buildRevision({ version: 1, createdAt: now, action: 'import', name: renamedName, definition })],
    }
    await writeStoreFile(file, [...templates, template])
    warnings.push('template "' + chosenId + '" already existed; imported as "' + renamedId + '" ("' + renamedName + '")')
    return { action: 'renamed', collision: true, template: toView(template), renamedFrom: { name: chosenName, id: chosenId }, warnings }
  })
}

// ---------------------------------------------------------------------------
// Dry-run estimates (planning only; never measured usage or a quote)
// ---------------------------------------------------------------------------

/** USD per one million tokens for a model. Cache rates are accepted for forward compatibility; estimates never assume cache hits. */
export interface TemplateModelRate {
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  cacheReadUsdPerMillion?: number
  cacheWriteUsdPerMillion?: number
}

/** Model rate table keyed by exact model id (e.g. "gpt-5") or by "provider/model". Model id wins when both exist. */
export type TemplateModelRates = Record<string, TemplateModelRate>

export interface TemplateEstimateAssumptions {
  inputTokensPerTaskLow: number
  inputTokensPerTaskHigh: number
  outputTokensPerTaskLow: number
  outputTokensPerTaskHigh: number
  minutesPerTaskLow: number
  minutesPerTaskHigh: number
}

export const TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS: TemplateEstimateAssumptions = {
  inputTokensPerTaskLow: 20000,
  inputTokensPerTaskHigh: 60000,
  outputTokensPerTaskLow: 4000,
  outputTokensPerTaskHigh: 12000,
  minutesPerTaskLow: 5,
  minutesPerTaskHigh: 20,
}

const ESTIMATE_ASSUMPTION_KEYS = ['inputTokensPerTaskLow', 'inputTokensPerTaskHigh', 'outputTokensPerTaskLow', 'outputTokensPerTaskHigh', 'minutesPerTaskLow', 'minutesPerTaskHigh'] as const
const ESTIMATE_MODEL_RATE_KEYS = ['inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'] as const

export interface TemplateDryRunInput {
  /** Values used to render declared variables (same rules as previewTemplate). */
  variables?: unknown
  /** Optional USD rates per million tokens, see TemplateModelRates. */
  modelRates?: unknown
  /** Optional overrides of TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS. */
  assumptions?: unknown
}

export interface TemplateEstimateRoleInfo {
  name: string
  role: string | null
  model: string | null
  provider: string | null
}

export interface TemplateEstimateModelInfo {
  model: string | null
  provider: string | null
  count: number
}

export interface TemplateEstimateAgents { count: number; members: TemplateEstimateRoleInfo[] }

export interface TemplateEstimateTasks {
  count: number
  /** True only for seed-planned templates, whose task list is fixed by the definition. */
  exact: boolean
  byAssignee: Record<string, number>
  byKind: Record<string, number>
  reason?: string
}

export interface TemplateEstimateWave {
  /** 1-based dependency wave (wave N+1 runs after wave N). */
  index: number
  taskIds: string[]
  assignees: string[]
  /** Longest single-assignee queue in the wave at the low/high per-task assumption. */
  lowMinutes: number
  highMinutes: number
}

export interface TemplateEstimateTime {
  lowMinutes: number | null
  highMinutes: number | null
  byWave: TemplateEstimateWave[]
  note?: string
  reason?: string
}

export interface TemplateEstimateCostLine {
  model: string | null
  provider: string | null
  /** Which rates key matched (exact model or provider/model), or null when unpriced. */
  rateKey: string | null
  tasks: number
  priced: boolean
  inputUsdPerMillion: number | null
  outputUsdPerMillion: number | null
  lowUsd: number | null
  highUsd: number | null
}

export interface TemplateEstimateCost {
  currency: 'USD'
  /** True only when every model with assigned tasks has a configured rate. */
  complete: boolean
  /** Present only when complete; null when any used model is unpriced or nothing can be estimated. */
  lowUsd: number | null
  highUsd: number | null
  /** Sum over priced models only, present when at least one used model is priced (may be partial). */
  pricedSubtotalUsd: { lowUsd: number; highUsd: number } | null
  byModel: TemplateEstimateCostLine[]
  /** Labels of models with assigned tasks and no configured rate. */
  unpricedModels: string[]
  note: string
  reason?: string
}

/** Dry-run result. `estimate: true` and the basis label mark it as a planning estimate, never measured usage. */
export interface TemplateDryRunEstimate extends TemplatePreview {
  estimate: true
  label: 'estimate'
  basis: typeof TEMPLATE_ESTIMATE_BASIS
  templateId?: string
  name?: string
  version?: number
  agents: TemplateEstimateAgents
  roles: TemplateEstimateRoleInfo[]
  models: TemplateEstimateModelInfo[]
  tasks: TemplateEstimateTasks
  waves: TemplateEstimateWave[]
  time: TemplateEstimateTime
  cost: TemplateEstimateCost
  assumptions: TemplateEstimateAssumptions
}

function positiveFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TeamTemplateError('invalid', path + ' must be a positive finite number')
  return value
}

function roundUsd(value: number): number { return Math.round(value * 1e6) / 1e6 }
function roundMinutes(value: number): number { return Math.round(value * 1000) / 1000 }

function normalizeEstimateAssumptions(raw: unknown): TemplateEstimateAssumptions {
  if (raw === undefined || raw === null) return { ...TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS }
  const record = asRecord(raw, 'estimate.assumptions')
  assertKeys(record, ESTIMATE_ASSUMPTION_KEYS, 'estimate.assumptions')
  const result: TemplateEstimateAssumptions = { ...TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS }
  for (const key of ESTIMATE_ASSUMPTION_KEYS) {
    const value = record[key]
    if (value !== undefined) (result as unknown as Record<string, number>)[key] = positiveFinite(value, 'estimate.assumptions.' + key)
  }
  if (result.inputTokensPerTaskLow > result.inputTokensPerTaskHigh) throw new TeamTemplateError('invalid', 'estimate.assumptions.inputTokensPerTaskLow must not exceed inputTokensPerTaskHigh')
  if (result.outputTokensPerTaskLow > result.outputTokensPerTaskHigh) throw new TeamTemplateError('invalid', 'estimate.assumptions.outputTokensPerTaskLow must not exceed outputTokensPerTaskHigh')
  if (result.minutesPerTaskLow > result.minutesPerTaskHigh) throw new TeamTemplateError('invalid', 'estimate.assumptions.minutesPerTaskLow must not exceed minutesPerTaskHigh')
  return result
}

function normalizeModelRates(raw: unknown): Map<string, TemplateModelRate> {
  const rates = new Map<string, TemplateModelRate>()
  if (raw === undefined || raw === null) return rates
  if (!isRecord(raw)) throw new TeamTemplateError('invalid', 'estimate.modelRates must be an object mapping model names to rates')
  for (const rawKey of Object.keys(raw)) {
    if (VARIABLE_NAME_BLOCKLIST.has(rawKey)) throw new TeamTemplateError('invalid', 'estimate.modelRates key "' + rawKey + '" is not allowed')
    const key = rawKey.trim()
    if (key === '' || key.length > 200) throw new TeamTemplateError('invalid', 'estimate.modelRates keys must be 1-200 characters')
    if (rates.has(key)) throw new TeamTemplateError('invalid', 'estimate.modelRates key "' + key + '" is duplicated after trimming')
    const path = 'estimate.modelRates["' + key + '"]'
    const record = asRecord(raw[rawKey], path)
    assertKeys(record, ESTIMATE_MODEL_RATE_KEYS, path)
    const rate: TemplateModelRate = {
      inputUsdPerMillion: positiveFinite(record['inputUsdPerMillion'], path + '.inputUsdPerMillion'),
      outputUsdPerMillion: positiveFinite(record['outputUsdPerMillion'], path + '.outputUsdPerMillion'),
    }
    if (record['cacheReadUsdPerMillion'] !== undefined) rate.cacheReadUsdPerMillion = positiveFinite(record['cacheReadUsdPerMillion'], path + '.cacheReadUsdPerMillion')
    if (record['cacheWriteUsdPerMillion'] !== undefined) rate.cacheWriteUsdPerMillion = positiveFinite(record['cacheWriteUsdPerMillion'], path + '.cacheWriteUsdPerMillion')
    rates.set(key, rate)
  }
  return rates
}

function bumpCount(target: Record<string, number>, key: string): void {
  const current = Object.prototype.hasOwnProperty.call(target, key) ? target[key]! : 0
  Object.defineProperty(target, key, { value: current + 1, enumerable: true, writable: true, configurable: true })
}

function lookupModelRate(rates: Map<string, TemplateModelRate>, model: string | null, provider: string | null): { key: string; rate: TemplateModelRate } | undefined {
  if (model === null) return undefined
  const exact = rates.get(model)
  if (exact !== undefined) return { key: model, rate: exact }
  if (provider !== null) {
    const composite = provider + '/' + model
    const found = rates.get(composite)
    if (found !== undefined) return { key: composite, rate: found }
  }
  return undefined
}

const CAPTAIN_PLANNING_ESTIMATE_REASON = 'This template is captain-planned: the captain creates tasks after staging, so task count, waves, duration and cost cannot be derived from the template.'
const EMPTY_SEED_ESTIMATE_REASON = 'This template defines no seed tasks, so waves, duration and cost cannot be estimated.'

/**
 * Pure dry-run estimator for a template definition. Renders variables (same
 * rules as previewTemplateDefinition; missing/invalid values are reported in
 * issues/unresolved and ready=false, never thrown), then derives agent, task,
 * wave, duration and cost planning estimates. Nothing is staged, scheduled or
 * billed. Captain-planned templates have no fixed task list, so time and cost
 * are null with a reason. Models without a configured rate leave the cost
 * total null (complete=false); pricedSubtotalUsd still reports the priced part.
 */
export function estimateTemplateDryRun(definition: TeamTemplateDefinition, input: TemplateDryRunInput = {}): TemplateDryRunEstimate {
  const body = asRecord(input === undefined || input === null ? {} : input, 'estimate')
  assertKeys(body, ['variables', 'modelRates', 'assumptions'], 'estimate')
  const assumptions = normalizeEstimateAssumptions(body['assumptions'])
  const rates = normalizeModelRates(body['modelRates'])
  const preview = previewTemplateDefinition(definition, body['variables'] === undefined ? {} : body['variables'])
  const rendered = preview.definition
  const members = rendered.members
  const roles: TemplateEstimateRoleInfo[] = members.map((member) => ({ name: member.name, role: member.role ?? null, model: member.model ?? null, provider: member.provider ?? null }))
  const models: TemplateEstimateModelInfo[] = []
  for (const member of members) {
    const model = member.model ?? null
    const provider = member.provider ?? null
    const existing = models.find((item) => item.model === model && item.provider === provider)
    if (existing === undefined) models.push({ model, provider, count: 1 })
    else existing.count += 1
  }
  const exact = rendered.taskPlanning === 'seed'
  const tasks = rendered.tasks
  const byAssignee: Record<string, number> = {}
  const byKind: Record<string, number> = {}
  for (const task of tasks) {
    bumpCount(byAssignee, task.assignee)
    bumpCount(byKind, task.kind ?? 'work')
  }
  const tasksInfo: TemplateEstimateTasks = { count: tasks.length, exact, byAssignee, byKind }
  if (!exact) tasksInfo.reason = CAPTAIN_PLANNING_ESTIMATE_REASON
  const blockedReason = !exact ? CAPTAIN_PLANNING_ESTIMATE_REASON : (tasks.length === 0 ? EMPTY_SEED_ESTIMATE_REASON : undefined)
  const waves: TemplateEstimateWave[] = []
  if (blockedReason === undefined) {
    const taskById = new Map(tasks.map((task) => [task.id, task] as const))
    const levels = new Map<string, number>()
    const levelOf = (id: string, stack: Set<string>): number => {
      const cached = levels.get(id)
      if (cached !== undefined) return cached
      const task = taskById.get(id)!
      if (stack.has(id)) throw new TeamTemplateError('invalid', 'task dependencies contain a cycle involving "' + id + '"')
      stack.add(id)
      let level = 0
      for (const dep of task.dependencies) {
        const dependency = taskById.get(dep)
        if (dependency === undefined) throw new TeamTemplateError('invalid', 'task "' + id + '" depends on unknown task "' + dep + '"')
        level = Math.max(level, levelOf(dep, stack) + 1)
      }
      stack.delete(id)
      levels.set(id, level)
      return level
    }
    let maxLevel = 0
    for (const task of tasks) maxLevel = Math.max(maxLevel, levelOf(task.id, new Set<string>()))
    for (let level = 0; level <= maxLevel; level++) {
      const waveTasks = tasks.filter((task) => (levels.get(task.id) ?? 0) === level)
      if (waveTasks.length === 0) continue
      const queue = new Map<string, number>()
      for (const task of waveTasks) queue.set(task.assignee, (queue.get(task.assignee) ?? 0) + 1)
      let low = 0
      let high = 0
      for (const count of queue.values()) {
        low = Math.max(low, count * assumptions.minutesPerTaskLow)
        high = Math.max(high, count * assumptions.minutesPerTaskHigh)
      }
      waves.push({ index: waves.length + 1, taskIds: waveTasks.map((task) => task.id), assignees: Array.from(new Set(waveTasks.map((task) => task.assignee))), lowMinutes: roundMinutes(low), highMinutes: roundMinutes(high) })
    }
  }
  let time: TemplateEstimateTime
  if (blockedReason === undefined) {
    let lowTotal = 0
    let highTotal = 0
    for (const wave of waves) { lowTotal += wave.lowMinutes; highTotal += wave.highMinutes }
    time = { lowMinutes: roundMinutes(lowTotal), highMinutes: roundMinutes(highTotal), byWave: waves.map((wave) => ({ ...wave, taskIds: [...wave.taskIds], assignees: [...wave.assignees] })), note: 'Planning estimate: each dependency wave lasts as long as its busiest assignee queue (tasks per assignee x minutes per task); wave durations are summed.' }
  } else {
    time = { lowMinutes: null, highMinutes: null, byWave: [], note: 'Duration is not estimated.', reason: blockedReason }
  }
  const groups: Array<{ model: string | null; provider: string | null; memberNames: Set<string> }> = []
  for (const member of members) {
    const model = member.model ?? null
    const provider = member.provider ?? null
    let group = groups.find((item) => item.model === model && item.provider === provider)
    if (group === undefined) { group = { model, provider, memberNames: new Set<string>() }; groups.push(group) }
    group.memberNames.add(member.name)
  }
  const lines: TemplateEstimateCostLine[] = []
  const unpricedModels: string[] = []
  let pricedLow = 0
  let pricedHigh = 0
  let pricedLines = 0
  for (const group of groups) {
    const taskCount = tasks.filter((task) => group.memberNames.has(task.assignee)).length
    const found = lookupModelRate(rates, group.model, group.provider)
    const label = group.model ?? '(unset model)'
    const line: TemplateEstimateCostLine = { model: group.model, provider: group.provider, rateKey: found?.key ?? null, tasks: taskCount, priced: found !== undefined, inputUsdPerMillion: found?.rate.inputUsdPerMillion ?? null, outputUsdPerMillion: found?.rate.outputUsdPerMillion ?? null, lowUsd: null, highUsd: null }
    if (found !== undefined) {
      if (taskCount > 0) {
        const low = taskCount * ((assumptions.inputTokensPerTaskLow / 1_000_000) * found.rate.inputUsdPerMillion + (assumptions.outputTokensPerTaskLow / 1_000_000) * found.rate.outputUsdPerMillion)
        const high = taskCount * ((assumptions.inputTokensPerTaskHigh / 1_000_000) * found.rate.inputUsdPerMillion + (assumptions.outputTokensPerTaskHigh / 1_000_000) * found.rate.outputUsdPerMillion)
        line.lowUsd = roundUsd(low)
        line.highUsd = roundUsd(high)
        pricedLow += low
        pricedHigh += high
        pricedLines += 1
      } else {
        line.lowUsd = 0
        line.highUsd = 0
      }
    } else if (taskCount > 0 && !unpricedModels.includes(label)) {
      unpricedModels.push(label)
    }
    lines.push(line)
  }
  let cost: TemplateEstimateCost
  if (blockedReason !== undefined) {
    for (const line of lines) { line.lowUsd = null; line.highUsd = null }
    cost = { currency: 'USD', complete: false, lowUsd: null, highUsd: null, pricedSubtotalUsd: null, byModel: lines, unpricedModels: [], note: 'Cost is not estimated.', reason: blockedReason }
  } else {
    const complete = unpricedModels.length === 0
    const note = complete
      ? 'Planning estimate from configured model rates for ' + tasks.length + ' task(s); excludes cache discounts, retries, tool calls and provider minimums.'
      : 'Planning estimate is incomplete: no configured rate for ' + unpricedModels.join(', ') + '. Totals are withheld; pricedSubtotalUsd covers priced models only.'
    cost = {
      currency: 'USD',
      complete,
      lowUsd: complete ? roundUsd(pricedLow) : null,
      highUsd: complete ? roundUsd(pricedHigh) : null,
      pricedSubtotalUsd: pricedLines > 0 ? { lowUsd: roundUsd(pricedLow), highUsd: roundUsd(pricedHigh) } : null,
      byModel: lines,
      unpricedModels,
      note,
    }
  }
  return {
    estimate: true,
    label: 'estimate',
    basis: TEMPLATE_ESTIMATE_BASIS,
    definition: rendered,
    variables: preview.variables,
    unresolved: preview.unresolved,
    issues: preview.issues,
    ready: preview.ready,
    warnings: preview.warnings,
    agents: { count: members.length, members: roles },
    roles,
    models,
    tasks: tasksInfo,
    waves,
    time,
    cost,
    assumptions,
  }
}

/** Dry-run one stored template by id (built-in or custom) without staging anything. */
export async function dryRunTemplate(id: string, input: TemplateDryRunInput = {}, options: TemplateStoreOptions = {}): Promise<TemplateDryRunEstimate> {
  const template = await getTemplate(id, options)
  if (template === undefined) throw new TeamTemplateError('not_found', 'template "' + id + '" not found')
  const estimate = estimateTemplateDryRun(template.definition, input)
  return { ...estimate, templateId: template.id, name: template.name, version: template.version }
}
