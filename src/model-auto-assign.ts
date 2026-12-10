/**
 * Model-pool auto-assignment by reasoning tier: pure capability-tag parsing,
 * capability matching, per-model effort ceilings (`maxEffort`), the
 * task-category → required-effort map (`taskEffortMap`), effort ordering, a
 * default model-metadata table, model-pool reading, and the member-route
 * recommender (docs/reasoning-tier-next.md).
 *
 * Everything except {@link readModelPool} is a pure function, so the routing
 * policy is unit-testable without a live Harness. {@link readModelPool} is the
 * only I/O surface: it prefers the runtime settings projection of
 * `settings.yaml`'s `llm-pi-ai` section and falls back to the `llm` provider
 * catalogs.
 *
 * The recommender never fabricates routes: candidates come from the pool
 * itself, the winner is returned as a paired `provider` + `model` plus the
 * concrete `reasoningEffort` the member route will carry, and an empty pool or
 * an empty candidate set returns `undefined` with a reason for the caller to
 * log — never an exception and never `console.log`.
 *
 * @module dsh-agent-teams/model-auto-assign
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ModelAutoAssignConfig,
  ModelAutoAssignModelMetadata,
  ModelAutoAssignPreset,
} from './index.ts'

/**
 * Capability-tag → capability list mapping. Tags are the bracketed words a
 * captain writes at the start of a task subject or description; the mapped
 * capabilities are matched against pool metadata.
 */
export const CAPABILITY_TAG_MAP: Readonly<Record<string, readonly string[]>> = {
  frontend: ['frontend', 'interactive'],
  backend: ['backend', 'deep-code'],
  '3d': ['3d', 'interactive'],
  review: ['review'],
  data: ['data-analysis'],
  office: ['office'],
  research: ['research', 'long-doc'],
  security: ['security'],
  bulk: ['bulk'],
  multimodal: ['multimodal'],
}

/**
 * Task kinds and tags whose tasks count as 攻坚 (hard problems): they demand
 * the strongest available effort (docs/reasoning-tier-next.md task→effort
 * default rule 4).
 */
const HARD_KINDS: ReadonlySet<string> = new Set(['review', 'requirements', 'security', 'research'])

/**
 * Explicit task tags that demand the weakest effort: quick turnaround beats
 * reasoning depth (task→effort default rule 4).
 */
const QUICK_TAGS: ReadonlySet<string> = new Set(['quick', 'fast'])

/**
 * The default task→required-effort map, also the shape of the configurable
 * `taskEffortMap` block. Keys are task kinds and bracket tags, lowercased.
 * Resolution order at {@link taskRequiredEffort}: [quick]/[fast] → low,
 * hard kinds/tags (review/requirements/security/research/[hard]) → max,
 * everything else (including work/implementation/verification/repair/
 * integration and the neutral capability tags) → high.
 */
export const DEFAULT_TASK_EFFORT_MAP: Readonly<Record<string, readonly string[]>> = {
  quick: ['low'],
  fast: ['low'],
  hard: ['max'],
  review: ['max'],
  requirements: ['max'],
  security: ['max'],
  research: ['max'],
}

/** The neutral default: every task that matches no special rule asks for high. */
export const DEFAULT_TASK_EFFORT = 'high'

/**
 * Resolve the effective task→effort mapping. With no override the built-in
 * rule table is returned; when `overrides` is present and non-empty it is
 * used as the COMPLETE map (so the settings page can add, edit, and remove
 * entries). Returns a fresh object; never mutates its inputs.
 */
export function mergeTaskEffortMap(
  overrides: Record<string, readonly string[]> | undefined | null,
): Record<string, readonly string[]> {
  const builtin = (): Record<string, readonly string[]> => {
    const merged: Record<string, readonly string[]> = {}
    for (const [key, efforts] of Object.entries(DEFAULT_TASK_EFFORT_MAP)) merged[key] = [...efforts]
    return merged
  }
  if (overrides === undefined || overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) return builtin()
  const resolved: Record<string, readonly string[]> = {}
  for (const [key, efforts] of Object.entries(overrides)) {
    if (typeof key !== 'string' || key.trim() === '') continue
    if (!Array.isArray(efforts)) continue
    const list = efforts.filter((effort): effort is string => typeof effort === 'string' && effort.trim() !== '')
    if (list.length === 0) continue
    resolved[key.trim().toLowerCase()] = list
  }
  return Object.keys(resolved).length === 0 ? builtin() : resolved
}

/**
 * The agreed strength order of reasoning efforts (rule 5):
 * `low < medium < high < xhigh < max`. Efforts outside this list are ordered
 * by the model's own catalog declaration order, never by a fixed three-tier
 * assumption.
 */
export const EFFORT_STRENGTH_ORDER: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Sentinel capability that marks a model as **automatic**: the user does not
 * pin capabilities, so the recommender treats it as a capable general
 * candidate, ranked after explicit capability matches. This is the settings
 * page's "自动" mode (`capabilityMode: 'auto'`).
 */
export const AUTO_CAPABILITY = 'auto'

/**
 * Built-in per-model effort ceilings (rule 3, the user-approved first-pass
 * table), keyed by exact model id suffix (the segment after the provider
 * group prefix, so `group/deepseek-v4.1-flash` and
 * `eazydata/gemini-3.8-flash` share the same row). These Flash-class models
 * cap at `high`; `qwen3.8-flash` actually tops out at `medium`; everything
 * else defaults to its catalog's highest effort.
 */
export const DEFAULT_MAX_EFFORT_TABLE: Readonly<Record<string, string>> = {
  'deepseek-v4.1-flash': 'high',
  'glm-5.3-flash': 'high',
  'minimax-m3.1-flash': 'high',
  'hy4-flash': 'high',
  'qwen3.8-flash': 'medium',
  'gemini-3.8-flash': 'high',
  'eazydata-gemini-3.8-flash': 'high',
}

/**
 * Resolve a model's default effort ceiling from the first-pass table, by
 * exact id then by the trailing segment (group/qwen3.8-flash →
 * qwen3.8-flash). Returns `undefined` when the table names no cap: the
 * catalog's own highest effort is the ceiling then.
 */
export function defaultMaxEffortFor(model: string): string | undefined {
  if (typeof model !== 'string' || model === '') return undefined
  const direct = DEFAULT_MAX_EFFORT_TABLE[model]
  if (direct !== undefined) return direct
  const segment = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return DEFAULT_MAX_EFFORT_TABLE[segment]
}

/**
 * Sort one model's efforts weakest-to-strongest. Efforts in
 * {@link EFFORT_STRENGTH_ORDER} rank by that order; efforts outside it keep
 * the model's catalog declaration order and sit after the known tiers
 * (rule 5: no hard-coded three-tier assumption). `undefined` returns `[]`.
 */
export function orderedEfforts(efforts: readonly string[] | undefined): string[] {
  if (efforts === undefined || efforts === null || !Array.isArray(efforts)) return []
  const seen = new Set<string>()
  const list: string[] = []
  for (const effort of efforts) {
    if (typeof effort !== 'string') continue
    const trimmed = effort.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    list.push(trimmed)
  }
  return [...list].sort((left, right) => {
    const leftIndex = EFFORT_STRENGTH_ORDER.indexOf(left)
    const rightIndex = EFFORT_STRENGTH_ORDER.indexOf(right)
    if (leftIndex >= 0 && rightIndex >= 0) return leftIndex - rightIndex
    if (leftIndex >= 0) return -1
    if (rightIndex >= 0) return 1
    return 0
  })
}

/**
 * The effective effort list of one model: its catalog `reasoningEfforts`
 * capped at the configured/default `maxEffort`. When the model discloses no
 * efforts the result is empty (the model is treated as having no selectable
 * tier and is never a candidate). When `maxEffort` is undefined the catalog
 * list is used as-is.
 */
export function effectiveEfforts(
  efforts: readonly string[] | undefined,
  maxEffort: string | undefined,
): string[] {
  const ordered = orderedEfforts(efforts)
  if (ordered.length === 0) return []
  if (maxEffort === undefined || maxEffort === '') return ordered
  const ceilingIndex = ordered.indexOf(maxEffort.trim())
  if (ceilingIndex < 0) {
    // An unknown ceiling is not in this model's catalog at all: the model
    // does not support the configured cap, so its own full list stands and
    // the recommender's `fits` check will judge it.
    return ordered
  }
  return ordered.slice(0, ceilingIndex + 1)
}

/** Rank of one effort in the strength order (rule 5). Unknown → -1. */
export function effortRank(effort: string | undefined): number {
  if (effort === undefined || effort === '') return -1
  const index = EFFORT_STRENGTH_ORDER.indexOf(effort.trim())
  return index
}

/**
 * Whether one model's effective efforts satisfy a required effort. This is a
 * thin wrapper over {@link fittingEffort} so satisfaction and the routed effort
 * can never disagree: a model satisfies the requirement exactly when it has a
 * tier at or above it in the model's own catalog-ordered list.
 */
export function effortsSatisfy(
  effective: readonly string[],
  required: string,
): boolean {
  if (required.trim() === '') return true
  return fittingEffort(effective, required) !== undefined
}

/**
 * The effort a member route actually gets, resolved over the model's own
 * catalog-ordered tier list (rule 5: known tiers by low<medium<high<xhigh<max;
 * custom/unknown tiers after them, in catalog declaration order).
 *
 * The ordered index drives satisfaction and selection, not merely display: the
 * requirement maps to a threshold in this model's ordered list (the count of
 * known tiers strictly weaker than it), and the route gets the first tier at
 * that index — the weakest tier that still meets the requirement. Any
 * custom/unknown tier sits after the known tiers, so it counts as at least the
 * requirement whenever no known tier does: `['low','ultra']` under a `high`
 * requirement serves `ultra`, never `low`. When even the strongest tier is a
 * known tier weaker than the requirement, the model cannot serve it and this
 * returns `undefined`. A required effort outside the known order is matched by
 * exact name only.
 */
export function fittingEffort(
  effective: readonly string[],
  required: string,
): string | undefined {
  const ordered = orderedEfforts(effective)
  const requiredTrimmed = required.trim()
  if (ordered.length === 0) return undefined
  const requiredRank = effortRank(requiredTrimmed)
  if (requiredRank < 0) {
    // Unknown required effort: exact name only.
    return ordered.includes(requiredTrimmed) ? requiredTrimmed : undefined
  }
  // A model whose catalog declares only custom tiers cannot be placed on the
  // standard ladder: with no known tier to anchor the ordering we cannot claim
  // it meets a known requirement (its own names are matched exactly above).
  if (!ordered.some((effort) => effortRank(effort) >= 0)) return undefined
  // Threshold = how many known tiers in this model's ordered list are strictly
  // weaker than the requirement. Everything before it is weaker; the tier at
  // the threshold is the weakest one that still meets the requirement (custom
  // tiers later in the list are stronger by catalog declaration order).
  let threshold = 0
  for (const effort of ordered) {
    const rank = effortRank(effort)
    if (rank >= 0 && rank < requiredRank) threshold += 1
  }
  return ordered[threshold]
}

/**
 * Resolve the effective tag → capability map. With no override the built-in
 * table is returned; when `overrides` is present and non-empty it is used as
 * the COMPLETE map (so the settings page can add, edit, and remove tags).
 * Returns a fresh object; never mutates its inputs.
 */
export function mergeTagMap(
  overrides: Record<string, readonly string[]> | undefined | null,
): Record<string, readonly string[]> {
  const builtin = (): Record<string, readonly string[]> => {
    const merged: Record<string, readonly string[]> = {}
    for (const [tag, caps] of Object.entries(CAPABILITY_TAG_MAP)) merged[tag] = [...caps]
    return merged
  }
  if (overrides === undefined || overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) return builtin()
  const entries = Object.entries(overrides)
  if (entries.length === 0) return builtin()
  const resolved: Record<string, readonly string[]> = {}
  for (const [tag, caps] of entries) {
    if (typeof tag !== 'string' || tag.trim() === '' || !Array.isArray(caps)) continue
    const list = caps.filter((cap): cap is string => typeof cap === 'string' && cap.trim() !== '')
    if (list.length === 0) continue
    resolved[tag.trim().toLowerCase()] = list
  }
  return Object.keys(resolved).length === 0 ? builtin() : resolved
}

/** Bracketed tags extracted from one text, lowercased, deduped, in order. */
export interface ParsedCapabilityTags {
  /** Known tags (present in {@link CAPABILITY_TAG_MAP}), deduped in order. */
  known: string[]
  /** Bracketed content that is not a known tag (e.g. `[t1]`), deduped in order. */
  unknown: string[]
}

/**
 * Extract bracketed `[tag]` markers from a task subject/description.
 *
 * Only the tags of {@link CAPABILITY_TAG_MAP} count as known tags; any other
 * bracketed content (ids like `[t1]`, words like `[urgent]`) is preserved in
 * `unknown` for diagnostics but never contributes capabilities. Matching is
 * case-insensitive; results are deduplicated while preserving
 * first-occurrence order. Text without any brackets yields
 * `{ known: [], unknown: [] }`.
 */
export function parseCapabilityTags(
  text: string | undefined | null,
  tagMap: Readonly<Record<string, readonly string[]>> = CAPABILITY_TAG_MAP,
): ParsedCapabilityTags {
  const known: string[] = []
  const unknown: string[] = []
  if (typeof text !== 'string' || text.length === 0) return { known, unknown }
  const seenKnown = new Set<string>()
  const seenUnknown = new Set<string>()
  for (const match of text.matchAll(/\[([^\[\]\n]{1,64})\]/gu)) {
    const raw = match[1]
    if (raw === undefined) continue
    const tag = raw.trim().toLowerCase()
    if (tag === '') continue
    if (tagMap[tag] !== undefined) {
      if (seenKnown.has(tag)) continue
      seenKnown.add(tag)
      known.push(tag)
    } else {
      if (seenUnknown.has(tag)) continue
      seenUnknown.add(tag)
      unknown.push(tag)
    }
  }
  return { known, unknown }
}

/**
 * Task-kind → fallback capability list, used when a task carries no known
 * capability tag. Keys follow {@link import('./types.ts').TaskKind}.
 */
export const KIND_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  work: ['general'],
  requirements: ['reasoning', 'review'],
  implementation: ['deep-code'],
  verification: ['general'],
  review: ['review', 'deep-code'],
  repair: ['deep-code'],
  integration: ['general'],
}

/**
 * The required effort of one task (rule 4). The configurable `taskEffortMap`
 * is consulted first with the task's kinds and tags (lowercased; map keys are
 * kinds plus bracket tags like `quick`/`hard`); `[quick]`/`[fast]` → low,
 * hard kinds/tags → max, everything else → high.
 */
export function taskRequiredEffort(
  input: { tags?: readonly string[]; kinds?: readonly string[] },
  taskEffortMap: Readonly<Record<string, readonly string[]>> = DEFAULT_TASK_EFFORT_MAP,
): string {
  const tags = normalizeWordList(input?.tags)
  const kinds = normalizeWordList(input?.kinds)
  // Quick turnaround always wins (rule 4: low only for explicit [quick]/[fast]).
  for (const tag of tags) {
    if (QUICK_TAGS.has(tag)) return 'low'
    const entry = taskEffortMap[tag]
    if (entry !== undefined && entry.length > 0) return entry[entry.length - 1] ?? DEFAULT_TASK_EFFORT
  }
  for (const kind of kinds) {
    if (QUICK_TAGS.has(kind)) return 'low'
    const entry = taskEffortMap[kind]
    if (entry !== undefined && entry.length > 0) return entry[entry.length - 1] ?? DEFAULT_TASK_EFFORT
  }
  return DEFAULT_TASK_EFFORT
}

/**
 * Built-in model metadata table, keyed by exact model id. Deployment
 * overrides merge over this via {@link mergeModelMetadata}; pool models
 * absent from every table get the `general` fallback. `maxEffort` here is
 * either an explicit effort id or omitted (catalog-highest default).
 */
export const DEFAULT_MODEL_METADATA: Readonly<Record<string, ModelAutoAssignModelMetadata>> = {
  'group/glm-5.3': { caps: ['deep-code', 'long-horizon', 'security'] },
  'group/glm-5.4': { caps: ['deep-code', 'vision', 'frontend'] },
  'group/minimax-m4': { caps: ['frontend', 'interactive', '3d'] },
  'group/deepseek-v4.1-flash': { caps: ['bulk', 'cheap', 'tool-loop', 'vision'], maxEffort: 'high' },
  'group/deepseek-v4-pro': { caps: ['deep-code', 'reasoning'] },
  'group/gpt-6.1-sol': { caps: ['deep-code', 'review', 'reasoning', 'long-doc'] },
  'group/gemini-3.8-flash': { caps: ['multimodal', 'long-doc', 'research'], maxEffort: 'high' },
  'group/step-5': { caps: ['research', 'long-doc', 'agent'] },
  'group/hy4': { caps: ['data-analysis', 'backend', 'office'] },
  'group/hy4-flash': { caps: ['office', 'cheap', 'bulk'], maxEffort: 'high' },
  'group/minimax-m3.1-flash': { caps: ['agent', 'cheap', 'bulk'], maxEffort: 'high' },
  'group/qwen4-max': { caps: ['frontend', 'long-horizon', 'multimodal'] },
  'group/qwen3.8-max': { caps: ['long-horizon', 'reasoning'] },
  'group/qwen3.8-flash': { caps: ['bulk', 'multimodal', 'cheap'], maxEffort: 'medium' },
  'group/glm-5.3-flash': { caps: ['bulk', 'multimodal', 'cheap'], maxEffort: 'high' },
}

/** Metadata a pool model receives when no table names it. */
export const GENERAL_MODEL_METADATA: ModelAutoAssignModelMetadata = { caps: ['general'] }

/**
 * Built-in named configuration presets (配置方案), available on every
 * deployment. A preset is a partial config the settings page can select,
 * overwrite, or delete; user-saved presets in `modelAutoAssign.presets` take
 * precedence over the same name here.
 *
 * `无限预算` (unlimited budget) lifts the effort ceiling of the monthly-plan
 * MiniMax M4 models to `max`, so their quota is spent at full strength; the
 * other models keep the built-in capability table and ceilings.
 */
export const DEFAULT_PRESETS: Readonly<Record<string, ModelAutoAssignPreset>> = {
  '无限预算': {
    capabilityMode: 'builtin',
    metadata: {
      'group/minimax-m4': { caps: ['frontend', 'interactive', '3d'], maxEffort: 'max' },
      'wps-lingxi/minimax_m4': { caps: ['frontend', 'interactive', '3d', 'general'], maxEffort: 'max' },
    },
  },
}

/**
 * Resolve the effective auto-assignment config: when `preset` names a saved
 * preset (or a built-in default preset), that preset's fields override the base
 * fields. Every other base field is preserved. Never throws; a missing preset
 * leaves the base config untouched.
 */
export function resolveAutoAssignConfig(
  config: ModelAutoAssignConfig | undefined | null,
): ModelAutoAssignConfig {
  if (config === undefined || config === null) return { enabled: false }
  const name = typeof config.preset === 'string' ? config.preset.trim() : ''
  const preset = name === '' ? undefined : (config.presets?.[name] ?? DEFAULT_PRESETS[name])
  if (preset === undefined) return config
  return {
    ...config,
    ...preset.capabilityMode === undefined ? {} : { capabilityMode: preset.capabilityMode },
    ...preset.metadata === undefined ? {} : { metadata: preset.metadata },
    ...preset.tagMap === undefined ? {} : { tagMap: preset.tagMap },
    ...preset.taskEffortMap === undefined ? {} : { taskEffortMap: preset.taskEffortMap },
  }
}

/**
 * Merge deployment metadata overrides over the built-in table, keyed by exact
 * model id. Overrides replace fields per level: a full entry replaces the
 * built-in entry wholesale, a new id is added, and ids without any override
 * keep their built-in row. An entry's `maxEffort` may be undefined (uncapped)
 * or a non-empty string. The result is a fresh object; neither input is
 * mutated. Callers resolve pool models absent from the merged table to
 * {@link GENERAL_MODEL_METADATA} themselves (recommendMemberRoute does).
 */
export function mergeModelMetadata(
  overrides: Record<string, ModelAutoAssignModelMetadata> | undefined | null,
): Record<string, ModelAutoAssignModelMetadata> {
  const merged: Record<string, ModelAutoAssignModelMetadata> = {}
  for (const [id, entry] of Object.entries(DEFAULT_MODEL_METADATA)) {
    merged[id] = { caps: [...entry.caps], ...entry.maxEffort === undefined ? {} : { maxEffort: entry.maxEffort } }
  }
  if (overrides === undefined || overrides === null) return merged
  if (typeof overrides !== 'object' || Array.isArray(overrides)) return merged
  for (const [id, entry] of Object.entries(overrides)) {
    if (entry === undefined || entry === null || typeof entry !== 'object') continue
    const caps = Array.isArray(entry.caps) ? entry.caps.filter((cap): cap is string => typeof cap === 'string' && cap.trim() !== '') : []
    if (caps.length === 0) continue
    const maxEffort = typeof entry.maxEffort === 'string' && entry.maxEffort.trim() !== '' ? entry.maxEffort.trim() : undefined
    merged[id] = { caps, ...maxEffort === undefined ? {} : { maxEffort } }
  }
  return merged
}

/** Default pool providers when `modelAutoAssign.poolProviders` is omitted. */
export const DEFAULT_POOL_PROVIDERS: readonly string[] = ['magpie']

/** One model entry of the auto-assignment pool. */
export interface ModelPoolEntry {
  /** Provider route that owns the model. */
  provider: string
  /** Exact model id as routed. */
  model: string
  /** Combined request/response context, when the source discloses it. */
  contextWindow?: number
  /** Accepted input modalities, when disclosed. */
  input?: string[]
  /** Supported reasoning efforts, when disclosed. */
  reasoningEfforts?: string[]
}

/** Where {@link readModelPool} got its models. */
export type ModelPoolSource = 'settings' | 'catalog' | 'none'

/** Result of {@link readModelPool}. */
export interface ModelPool {
  /** Pool models, paired provider+model, in source order. */
  models: ModelPoolEntry[]
  /** Which read path produced the models. */
  source: ModelPoolSource
  /**
   * True when none of the configured `poolProviders` existed in either read
   * path, so the pool degraded to every registered route. The caller can log
   * this to surface the misconfiguration.
   */
  usedFallbackProviders?: boolean
}

/**
 * Read the model pool. The preferred source is the runtime settings
 * projection — `ctx.settings.describe({ redactSecrets: true })`, whose
 * `llm-pi-ai` namespace holds `providers.<id>.models` (the `settings.yaml`
 * the deployment actually maintains, so model additions are picked up without
 * code changes). When the settings service is absent (minimal compositions)
 * or its projection yields no models for the configured providers, fall back
 * to the `llm` service's provider catalogs (`listProviders()` +
 * `listModels(provider)`). When both paths yield nothing the result is
 * `source: 'none'` with an empty model list — this function never throws.
 *
 * `poolProviders` defaults to `['magpie']`. When none of the configured
 * providers exist in either path, the pool degrades to every registered route
 * and the result marks `usedFallbackProviders: true`.
 */
export async function readModelPool(
  ctx: Context,
  config: ModelAutoAssignConfig | undefined | null,
): Promise<ModelPool> {
  const configured = resolvePoolProviders(config)

  // Modern hosts expose the full model catalog WITH reasoning tiers through the
  // ModelController/SessionController seam (the same one `listHostModelCatalog`
  // and the `/models` route use). Read it first so tiers are available even when
  // the settings projection drops `reasoningEfforts` — an effort-less model has
  // no selectable tier and would silently disable auto-assignment on a real host.
  let hostPool: ModelPool | undefined
  try {
    hostPool = await readModelsFromHostController(ctx, configured)
  } catch {
    hostPool = undefined
  }

  // The settings projection stays the preferred source of the model LIST. On
  // some hosts merely reading `ctx.settings` throws unless the plugin declared
  // that injection; a failing settings service must never abort the pool read,
  // so the error just leaves this source empty and the host catalog (read
  // above) stands in.
  let settingsModels: ModelPoolEntry[] | undefined
  try {
    settingsModels = readModelsFromSettings(ctx, configured)
  } catch {
    settingsModels = undefined
  }
  if (settingsModels !== undefined) {
    // Fill any tiers the projection omitted: first from the host catalog we
    // already read, then from `llm.resolveModelInfo` on hosts that support it.
    await fillMissingReasoningEfforts(ctx, settingsModels)
    if (hostPool !== undefined) mergeReasoningEfforts(settingsModels, hostPool.models)
    return { models: settingsModels, source: 'settings' }
  }

  if (hostPool !== undefined) return hostPool

  // Final fallback: the bare llm provider catalogs. Also degrades to every
  // registered route when the configured providers own none of them.
  const catalog = await readModelsFromCatalogs(ctx, configured)
  if (catalog.source !== 'none') return catalog
  return { models: [], source: 'none' }
}

/**
 * Copy `reasoningEfforts` from `source` pool entries onto `target` entries that
 * lack them, matched by `provider/model`. Mutates `target` in place; entries
 * with no counterpart keep their (empty) tiers. Best-effort, never throws.
 */
function mergeReasoningEfforts(target: ModelPoolEntry[], source: readonly ModelPoolEntry[]): void {
  const byKey = new Map<string, string[]>()
  for (const entry of source) {
    if (entry.reasoningEfforts === undefined || entry.reasoningEfforts.length === 0) continue
    byKey.set(`${entry.provider}/${entry.model}`, entry.reasoningEfforts)
  }
  if (byKey.size === 0) return
  for (const entry of target) {
    if (entry.reasoningEfforts !== undefined && entry.reasoningEfforts.length > 0) continue
    const efforts = byKey.get(`${entry.provider}/${entry.model}`)
    if (efforts !== undefined) entry.reasoningEfforts = [...efforts]
  }
}

/**
 * Read the model pool from the host's ModelController catalog
 * (`ctx.get('modelController').catalog()`) or, on older hosts, the
 * SessionController catalog. Both carry each model's `reasoning.efforts`. Falls
 * back to every registered provider when none of the configured ones is present
 * (`usedFallbackProviders: true`). Returns `undefined` when neither controller
 * is available — callers then use the settings / llm-catalog paths.
 */
async function readModelsFromHostController(ctx: Context, providers: string[]): Promise<ModelPool | undefined> {
  const get = typeof (ctx as { get?: unknown }).get === 'function'
    ? (key: string) => (ctx as unknown as { get: (k: string) => unknown }).get(key)
    : () => undefined
  let groups: unknown
  const modelController = get('modelController') as
    | { catalog?: (sig?: AbortSignal) => Promise<{ groups?: unknown }> }
    | undefined
  if (typeof modelController?.catalog === 'function') {
    try {
      const result = await modelController.catalog()
      if (result !== undefined && Array.isArray(result.groups)) groups = result.groups
    } catch { /* fall through */ }
  }
  if (groups === undefined) {
    const sessionController = get('sessionController') as
      | { modelCatalog?: (sig?: AbortSignal) => Promise<{ groups?: unknown }> }
      | undefined
    if (typeof sessionController?.modelCatalog === 'function') {
      try {
        const result = await sessionController.modelCatalog()
        if (result !== undefined && Array.isArray(result.groups)) groups = result.groups
      } catch { /* fall through */ }
    }
  }
  if (!Array.isArray(groups)) return undefined
  const all = collectHostCatalogEntries(groups)
  if (all.length === 0) return undefined
  const selected = all.filter((entry) => providers.includes(entry.provider))
  if (selected.length > 0) return { models: selected, source: 'catalog' }
  return { models: all, source: 'catalog', usedFallbackProviders: true }
}

/** Flatten host ModelController `groups[].models[].reasoning.efforts` into pool entries. */
function collectHostCatalogEntries(groups: readonly unknown[]): ModelPoolEntry[] {
  const entries: ModelPoolEntry[] = []
  for (const group of groups) {
    if (typeof group !== 'object' || group === null) continue
    const groupId = (group as { id?: unknown }).id
    if (typeof groupId !== 'string' || groupId.trim() === '') continue
    const models = (group as { models?: unknown }).models
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (typeof model !== 'object' || model === null) continue
      const modelId = (model as { id?: unknown }).id
      if (typeof modelId !== 'string' || modelId.trim() === '') continue
      const reasoningEfforts = normalizeEffortIds((model as { reasoning?: { efforts?: unknown } }).reasoning?.efforts)
      entries.push({
        provider: groupId.trim(),
        model: modelId.trim(),
        ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
      })
    }
  }
  return entries
}

/** Normalize a `reasoning.efforts` value (`['low',…]` or `[{id:'low'},…]`) to ids. */
function normalizeEffortIds(efforts: unknown): string[] | undefined {
  if (!Array.isArray(efforts)) return undefined
  const list = efforts
    .map((effort) => (typeof effort === 'object' && effort !== null ? (effort as { id?: unknown }).id : effort))
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
  return list.length === 0 ? undefined : list
}

/**
 * Fill `reasoningEfforts` on pool entries the settings projection listed
 * without tiers, by asking the host catalog (`llm.resolveModelInfo`). Mutates
 * the entries in place; a model the host cannot describe keeps no tiers and is
 * still handled by the caller's normal fallback. Best-effort: never throws.
 */
async function fillMissingReasoningEfforts(ctx: Context, models: ModelPoolEntry[]): Promise<void> {
  const llm = (ctx as {
    llm?: { resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown> }
  }).llm
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return
  for (const entry of models) {
    if (entry.reasoningEfforts !== undefined && entry.reasoningEfforts.length > 0) continue
    const efforts = await catalogReasoningEfforts(llm, entry.provider, entry.model)
    if (efforts !== undefined && efforts.length > 0) entry.reasoningEfforts = efforts
  }
}

/** Configured pool providers, or the default `['magpie']`. */
function resolvePoolProviders(config: ModelAutoAssignConfig | undefined | null): string[] {
  const raw = config?.poolProviders
  if (raw === undefined || raw === null) return [...DEFAULT_POOL_PROVIDERS]
  const trimmed = raw.map((provider) => provider.trim()).filter((provider) => provider !== '')
  return trimmed.length === 0 ? [...DEFAULT_POOL_PROVIDERS] : trimmed
}

/**
 * Read models from the settings projection. Returns `undefined` when the
 * settings service is unavailable or holds no models for the configured
 * providers (the caller falls back to the catalogs).
 */
function readModelsFromSettings(ctx: Context, providers: string[]): ModelPoolEntry[] | undefined {
  const describe = (ctx as { settings?: { describe?: (options?: { redactSecrets?: boolean }) => unknown } }).settings?.describe
  if (typeof describe !== 'function') return undefined
  let descriptors: unknown
  try {
    descriptors = describe.call((ctx as { settings?: unknown }).settings, { redactSecrets: true })
  } catch {
    return undefined
  }
  if (!Array.isArray(descriptors)) return undefined
  for (const descriptor of descriptors) {
    const models = modelsFromSettingsDescriptor(descriptor, providers)
    if (models.length > 0) return models
  }
  return undefined
}

/**
 * Extract `<poolProvider>.models` from one settings descriptor whose value
 * carries a `providers` dictionary (the `llm-pi-ai` shape).
 */
function modelsFromSettingsDescriptor(descriptor: unknown, providers: string[]): ModelPoolEntry[] {
  if (typeof descriptor !== 'object' || descriptor === null) return []
  const value = (descriptor as { value?: unknown }).value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  const providersMap = (value as { providers?: unknown }).providers
  if (typeof providersMap !== 'object' || providersMap === null || Array.isArray(providersMap)) return []
  const entries: ModelPoolEntry[] = []
  for (const provider of providers) {
    const profile = (providersMap as Record<string, unknown>)[provider]
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) continue
    const models = (profile as { models?: unknown }).models
    if (!Array.isArray(models)) continue
    for (const model of models) {
      const entry = modelEntryFromSettingsModel(model, provider)
      if (entry !== undefined) entries.push(entry)
    }
  }
  return entries
}

/** Turn one settings `models[]` row into a pool entry. */
function modelEntryFromSettingsModel(model: unknown, provider: string): ModelPoolEntry | undefined {
  if (typeof model !== 'object' || model === null) return undefined
  const id = (model as { id?: unknown }).id
  if (typeof id !== 'string' || id.trim() === '') return undefined
  const contextWindow = (model as { contextWindow?: unknown }).contextWindow
  const input = (model as { input?: unknown }).input
  const reasoningEfforts = (model as { reasoningEfforts?: unknown }).reasoningEfforts
  return {
    provider,
    model: id.trim(),
    ...typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {},
    ...Array.isArray(input) ? { input: input.filter((modality): modality is string => typeof modality === 'string') } : {},
    ...normalizeReasoningEfforts(reasoningEfforts) === undefined ? {} : { reasoningEfforts: normalizeReasoningEfforts(reasoningEfforts) },
  }
}

/**
 * `settings.yaml` stores efforts as either a list (`[low, high]`) or a map
 * (`{ low: low, high: high }`); accept both shapes as string lists.
 */
function normalizeReasoningEfforts(efforts: unknown): string[] | undefined {
  if (Array.isArray(efforts)) {
    const list = efforts.filter((effort): effort is string => typeof effort === 'string' && effort.trim() !== '')
    return list.length === 0 ? undefined : list
  }
  if (typeof efforts === 'object' && efforts !== null) {
    const list = Object.keys(efforts).filter((effort) => effort.trim() !== '')
    return list.length === 0 ? undefined : list
  }
  return undefined
}

/** Read models from the `llm` service catalogs for the given providers. */
async function readModelsFromCatalogs(ctx: Context, providers: string[]): Promise<ModelPool> {
  const llm = (ctx as { llm?: { listProviders?: () => unknown; listModels?: (provider: string) => Promise<unknown>; resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown> } }).llm
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { models: [], source: 'none' }
  }
  let registered: unknown
  try {
    registered = llm.listProviders()
  } catch {
    return { models: [], source: 'none' }
  }
  if (!Array.isArray(registered)) return { models: [], source: 'none' }
  const registeredIds = registered
    .map((provider) => (typeof provider === 'object' && provider !== null ? (provider as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')

  // A configured provider that exists as a registered route reads its own
  // catalog. When none of the configured providers is registered, degrade to
  // every registered route so the pool still has real candidates.
  const selected = providers.filter((provider) => registeredIds.includes(provider))
  const usedFallbackProviders = selected.length === 0
  const targets = usedFallbackProviders ? registeredIds : selected

  const models: ModelPoolEntry[] = []
  for (const provider of targets) {
    let catalog: unknown
    try {
      catalog = await llm.listModels(provider)
    } catch {
      continue
    }
    if (!Array.isArray(catalog)) continue
    for (const model of catalog) {
      if (typeof model !== 'object' || model === null) continue
      const id = (model as { id?: unknown }).id
      if (typeof id !== 'string' || id.trim() === '') continue
      const inputModalities = (model as { inputModalities?: unknown }).inputModalities
      const efforts = await catalogReasoningEfforts(llm, provider, id.trim())
      models.push({
        provider,
        model: id.trim(),
        ...Array.isArray(inputModalities)
          ? { input: inputModalities.filter((modality): modality is string => typeof modality === 'string') }
          : {},
        ...efforts === undefined ? {} : { reasoningEfforts: efforts },
      })
    }
  }
  if (models.length === 0) return { models: [], source: 'none' }
  return usedFallbackProviders ? { models, source: 'catalog', usedFallbackProviders: true } : { models, source: 'catalog' }
}

/**
 * One catalog model's reasoning efforts, via the optional
 * `llm.resolveModelInfo` metadata hook (the same seam
 * `listHostModelCatalog` uses). Absent metadata yields `undefined`.
 */
async function catalogReasoningEfforts(
  llm: { resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown> },
  provider: string,
  model: string,
): Promise<string[] | undefined> {
  if (typeof llm.resolveModelInfo !== 'function') return undefined
  try {
    const info = await llm.resolveModelInfo(provider, model)
    if (info === null || typeof info !== 'object') return undefined
    const reasoning = (info as { reasoning?: { efforts?: unknown } }).reasoning
    if (reasoning === null || typeof reasoning !== 'object') return undefined
    const efforts = (reasoning as { efforts?: unknown }).efforts
    if (!Array.isArray(efforts)) return undefined
    const list = efforts
      .map((effort) => (typeof effort === 'object' && effort !== null ? (effort as { id?: unknown }).id : effort))
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    return list.length === 0 ? undefined : list
  } catch {
    return undefined
  }
}

/** One recommended member route. */
export interface RecommendedMemberRoute {
  /** Provider route that owns the model (paired with `model`). */
  provider: string
  /** Exact model id from the pool (paired with `provider`). */
  model: string
  /** The concrete reasoning effort the member route will carry. */
  reasoningEffort: string
  /** Metadata caps of the winning model. */
  caps: string[]
  /** Whether the winner came from an explicit capability match. */
  matched: boolean
  /** The required effort this route serves (may be lower than the original ask after a downgrade). */
  requiredEffort: string
  /** The winning model's effort ceiling, when known. */
  maxEffort?: string
  /** The winning model's catalog reasoning efforts, when disclosed. */
  reasoningEfforts?: string[]
  /** Human-readable why-this-route summary for logs and reports. */
  reason: string
}

/** Inputs of {@link recommendMemberRoute}. */
export interface RecommendMemberRouteInput {
  /** Pool models; every candidate comes from here. */
  pool: ModelPool | readonly ModelPoolEntry[]
  /** Metadata table (usually {@link mergeModelMetadata} output), by model id. */
  metadata?: Record<string, ModelAutoAssignModelMetadata> | undefined | null
  /** Known capability tags of the tasks to serve (from {@link parseCapabilityTags}). */
  tags?: readonly string[]
  /** Tag → capability map (default {@link CAPABILITY_TAG_MAP}). */
  tagMap?: Record<string, readonly string[]> | undefined | null
  /** Task kinds to serve (fallback capabilities only when no known tag is present). */
  kinds?: readonly string[]
  /**
   * Task→required-effort map (default {@link DEFAULT_TASK_EFFORT_MAP}). Keys
   * are task kinds and bracket tags.
   */
  taskEffortMap?: Record<string, readonly string[]> | undefined | null
  /**
   * Capability source mode (rule 1): `builtin` matches models against the
   * metadata table's capability tags plus kind fallbacks; `auto` treats every
   * model as capability-agnostic and ranks purely by effort fit and downgrade
   * discipline. Default `builtin`.
   */
  capabilityMode?: 'auto' | 'builtin' | 'custom' | undefined | null
  /** The captain's current route, for context in the reason string. */
  captainRoute?: { provider: string; model: string }
  /** Receives one explanation when no route can be recommended. */
  onReason?: (reason: string) => void
}

/** Lowercase, trimmed, de-duplicated word list; non-string entries are dropped. */
function normalizeWordList(words: readonly string[] | undefined): string[] {
  if (words === undefined || words === null || !Array.isArray(words)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const word of words) {
    if (typeof word !== 'string') continue
    const normalized = word.trim().toLowerCase()
    if (normalized === '' || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

/** Type guard for a pool object versus a bare entry list. */
function isModelPool(pool: ModelPool | readonly ModelPoolEntry[]): pool is ModelPool {
  return typeof pool === 'object' && pool !== null && 'models' in pool && !Array.isArray(pool)
}

/**
 * Recommend one member route from the pool for the given tasks. Pure: no I/O,
 * never throws. Policy (docs/reasoning-tier-next.md, confirmed decisions):
 *
 * 1. Candidates come only from the pool — a `provider` + `model` pair that
 *    actually exists, and the model must disclose reasoning efforts (a model
 *    without efforts has no selectable tier and is never a candidate).
 * 2. The task's required effort comes from the tag/kind → effort map
 *    (rule 4: [quick]/[fast]→low; review/requirements/security/research/
 *    [hard]→max; everything else→high).
 * 3. Capability matching:
 *    - `capabilityMode: 'builtin'` (default) — a task with a known capability
 *      tag is matched on the tag-mapped capabilities alone; only a task
 *      without a known tag falls back to the kind capabilities.
 *    - `capabilityMode: 'auto'` — every model is a candidate; capability
 *      matching still applies as the FIRST ranking signal (rule 2: 自动模式
 *      也要按能力匹配), but a capability miss never disqualifies a model.
 * 4. Effort admission and downgrade (rule 2): a model is admitted when its
 *    effective (capped) efforts satisfy the required effort. When a
 *    capability-matched model's tier is insufficient, the recommender
 *    downgrades the requirement step by step (max → high → medium) until a
 *    model satisfies it, rather than failing or picking an unqualified model;
 *    when even low cannot be satisfied it may switch to another model
 *    (换模型) that fits. It never fails the task and never picks a model that
 *    cannot serve the (possibly reduced) requirement.
 * 5. Ranking among admitted candidates: more capability hits → closer effort
 *    fit (strongest effort that still satisfies the requirement) → pool
 *    order. Ranking is capability hits then effort fit only (rule 6).
 *
 * An empty pool, an empty candidate set, or no satisfiable effort returns
 * `undefined`; the `onReason` callback (when supplied) receives the
 * explanation so the wiring layer can log it.
 */
export function recommendMemberRoute(input: RecommendMemberRouteInput): RecommendedMemberRoute | undefined {
  // Pure and never-throwing: hostile inputs (a missing pool, non-string tags)
  // degrade to the empty case instead of raising.
  const pool = input?.pool
  const models: readonly ModelPoolEntry[] = isModelPool(pool) ? pool.models : (pool ?? [])
  const metadata = input?.metadata ?? undefined
  const onReason = input?.onReason
  const tags = normalizeWordList(input?.tags)
  const kinds = normalizeWordList(input?.kinds)
  const tagMap = input?.tagMap ?? CAPABILITY_TAG_MAP
  const taskEffortMap = input?.taskEffortMap ?? DEFAULT_TASK_EFFORT_MAP
  const capabilityMode = input?.capabilityMode === 'auto' ? 'auto' : 'builtin'

  if (models.length === 0) {
    onReason?.('model pool is empty — no route to recommend')
    return undefined
  }

  const requiredEffort = taskRequiredEffort({ tags, kinds }, taskEffortMap)

  // Wanted capabilities: when the task carries a known capability tag, match
  // on the tag-mapped capabilities alone; only a task without a known tag
  // falls back to the kind capabilities.
  const wanted: string[] = []
  const seenWanted = new Set<string>()
  const hasKnownTag = tags.some((tag) => tagMap[tag] !== undefined)
  for (const tag of tags) {
    for (const capability of tagMap[tag] ?? []) {
      if (seenWanted.has(capability)) continue
      seenWanted.add(capability)
      wanted.push(capability)
    }
  }
  if (!hasKnownTag) {
    for (const kind of kinds) {
      for (const capability of KIND_CAPABILITIES[kind] ?? []) {
        if (seenWanted.has(capability)) continue
        seenWanted.add(capability)
        wanted.push(capability)
      }
    }
  }

  // Annotate each pool entry with metadata caps, its effort ceiling (explicit
  // override → first-pass table → catalog highest), and its effective effort
  // list. Entries without a complete provider+model pair or without disclosed
  // efforts are not candidates.
  type Candidate = {
    entry: ModelPoolEntry
    index: number
    caps: string[]
    maxEffort: string | undefined
    efforts: readonly string[]
  }
  const annotated: Candidate[] = []
  for (const [index, entry] of models.entries()) {
    if (entry.provider.trim() === '' || entry.model.trim() === '') continue
    const efforts = orderedEfforts(entry.reasoningEfforts)
    if (efforts.length === 0) continue
    const row = metadata?.[entry.model] ?? GENERAL_MODEL_METADATA
    const maxEffort = row.maxEffort?.trim() !== undefined && row.maxEffort !== null && row.maxEffort.trim() !== ''
      ? row.maxEffort.trim()
      : defaultMaxEffortFor(entry.model)
    annotated.push({
      entry,
      index,
      caps: row.caps,
      maxEffort,
      efforts: effectiveEfforts(efforts, maxEffort),
    })
  }
  if (annotated.length === 0) {
    onReason?.(
      'no pool model discloses reasoning efforts — no route to recommend'
      + ` (models inspected: ${models.length})`,
    )
    return undefined
  }

  const hitsOf = (candidate: Candidate): number =>
    wanted.filter((capability) => candidate.caps.includes(capability)).length

  /** Select the best candidate under one required effort. */
  const pick = (candidates: readonly Candidate[], required: string): Candidate | undefined => {
    const admitted = candidates.filter((candidate) => effortsSatisfy(candidate.efforts, required))
    if (admitted.length === 0) return undefined
    const rankOf = (candidate: Candidate): number => {
      // Closest fit: the weakest admitted effort that still satisfies the
      // requirement. `fittingEffort` returns exactly that tier, and the route
      // it carries is never below the requirement, so rank by how little the
      // model has to overshoot: a smaller satisfying rank wins the tie.
      const effort = fittingEffort(candidate.efforts, required)
      return effortRank(effort) >= 0 ? effortRank(effort) : EFFORT_STRENGTH_ORDER.length
    }
    return [...admitted].sort((left, right) =>
      hitsOf(right) - hitsOf(left)
        || rankOf(left) - rankOf(right)
        || left.index - right.index
    )[0]
  }

  // Downgrade ladder (rule 2): the original requirement, then the next weaker
  // standard tier, then low. `low` 非必要不用 — it is only reached when the
  // task itself asked for low, or when nothing stronger can serve.
  const downgradeLadder = (required: string): string[] => {
    const rank = effortRank(required)
    if (rank < 0) return [required, 'low']
    const ladder: string[] = [required]
    for (let tier = rank - 1; tier >= 0; tier -= 1) {
      const effort = EFFORT_STRENGTH_ORDER[tier]
      if (effort !== undefined) ladder.push(effort)
    }
    return ladder
  }

  let matched: boolean
  let candidates: readonly Candidate[]
  if (capabilityMode === 'auto') {
    // 自动模式 (rule 2): capability matching still runs first as the ranking
    // signal, but a capability miss never disqualifies a model.
    matched = annotated.some((candidate) => hitsOf(candidate) > 0)
    candidates = annotated
  } else {
    const explicit = annotated.filter((candidate) => hitsOf(candidate) > 0)
    if (explicit.length > 0) {
      matched = true
      candidates = explicit
    } else {
      const fallback = annotated.filter((candidate) =>
        candidate.caps.includes('general') || candidate.caps.includes(AUTO_CAPABILITY))
      if (fallback.length > 0) {
        matched = false
        candidates = fallback
      } else if (annotated.some((candidate) => candidate.caps.includes(AUTO_CAPABILITY))) {
        matched = false
        candidates = annotated.filter((candidate) => candidate.caps.includes(AUTO_CAPABILITY))
      } else {
        matched = false
        candidates = []
      }
    }
  }

  // 降档或换模型 (rule 2): try the required effort on the (capability-preferred)
  // candidate set; on failure downgrade the requirement; if the whole set
  // fails at low, fall back to the entire annotated pool (换模型) at the
  // original requirement, then its downgrades.
  let winner: Candidate | undefined
  let servedEffort = requiredEffort
  let downgraded = false
  let widened = false
  if (candidates.length > 0) {
    for (const tier of downgradeLadder(requiredEffort)) {
      const chosen = pick(candidates, tier)
      if (chosen !== undefined) {
        winner = chosen
        servedEffort = tier
        downgraded = tier !== requiredEffort
        break
      }
    }
  }
  if (winner === undefined && candidates !== annotated && annotated.length > 0) {
    // 换模型: no member of the capability set can serve even the downgraded
    // requirement — consider every capable-of-effort pool model instead.
    for (const tier of downgradeLadder(requiredEffort)) {
      const chosen = pick(annotated, tier)
      if (chosen !== undefined) {
        winner = chosen
        servedEffort = tier
        downgraded = tier !== requiredEffort
        widened = true
        break
      }
    }
  }
  if (winner === undefined) {
    const modelsNote = annotated
      .map((candidate) => `${candidate.entry.model}=[${candidate.efforts.join('/')}]${candidate.maxEffort === undefined ? '' : ` cap:${candidate.maxEffort}`}`)
      .join(', ')
    onReason?.(
      `no pool model's reasoning tier satisfies the "${requiredEffort}" requirement for [${wanted.join(', ') || 'general'}]`
      + ` (wanted: ${wanted.join(', ') || 'general'}); pool efforts: ${modelsNote}`,
    )
    return undefined
  }

  const reasoningEffort = fittingEffort(winner.efforts, servedEffort)
  if (reasoningEffort === undefined) {
    // fittingEffort is undefined only when the model has no efforts, which the
    // candidate filter already excluded; this is a pure defensive branch.
    onReason?.(`the chosen model ${winner.entry.model} has no effort that fits "${servedEffort}"`)
    return undefined
  }

  const hitList = wanted.filter((capability) => winner.caps.includes(capability))
  const captainRoute = input?.captainRoute
  const captainNote = captainRoute === undefined
    ? ''
    : `; captain route ${captainRoute.provider}/${captainRoute.model} is not affected`
  const modeNote = capabilityMode === 'auto'
    ? matched
      ? 'capability-ranked in auto mode'
      : 'no capability signal in auto mode'
    : matched
      ? 'matched'
      : 'general fallback'
  const effortNote = downgraded
    ? `requirement downgraded from ${requiredEffort} to ${servedEffort}`
    : `requirement ${requiredEffort}`
  const widenNote = widened ? ' (switched model beyond the capability set)' : ''
  const reason = [
    `${modeNote}: ${winner.entry.provider}/${winner.entry.model} for [${wanted.join(', ') || 'general'}]`
    + `${hitList.length === 0 ? '' : ` (matched ${hitList.length} of ${wanted.length}: ${hitList.join(', ')})`}`,
    `effort ${reasoningEffort} (${effortNote}${widenNote}; effective tiers: [${winner.efforts.join('/')}]${winner.maxEffort === undefined ? '' : `, cap ${winner.maxEffort}`})`,
  ].join(' — ') + captainNote

  return {
    provider: winner.entry.provider,
    model: winner.entry.model,
    reasoningEffort,
    caps: [...winner.caps],
    matched,
    requiredEffort: servedEffort,
    ...winner.maxEffort === undefined ? {} : { maxEffort: winner.maxEffort },
    ...winner.entry.reasoningEfforts === undefined ? {} : { reasoningEfforts: [...winner.entry.reasoningEfforts] },
    reason,
  }
}
