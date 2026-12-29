/**
 * DSH 0.4.0-rc.1 removed `ToolRuntime`'s `mode` config: a root tool registry
 * must be mounted explicitly through `ctx.tools.setRoot()`. The real
 * `NativeToolRegistry` class is only exported as a type, so tests mount this
 * behavior-equivalent root: it answers lookups from every included source and
 * never reads `ctx.tools`.
 * @returns a minimal ToolRegistry suitable as a `ctx.tools.setRoot()` root.
 */
export function createNativeRootRegistry() {
  const sources = []
  return {
    include(source) {
      sources.push(source)
      return () => {
        const index = sources.indexOf(source)
        if (index >= 0) sources.splice(index, 1)
      }
    },
    get(name, scope) {
      for (const source of sources) {
        const definition = source.get(name, scope)
        if (definition !== undefined) return definition
      }
      return undefined
    },
    getAll(scope) {
      return sources.flatMap(source => source.getAll(scope))
    },
  }
}

/**
 * Minimal stand-in for the `sessionProjections` service. The real registry sits
 * on top of `sessionData` (which needs a persistence backend); the only surface
 * the test-time service consumers use is `register()` yielding a handle whose
 * `stateOf(session)` folds the session's committed events through the unit's
 * `apply`, which is exactly what `stateOf` does in production.
 * @returns a provide()-able `sessionProjections` service.
 */
export function createFakeSessionProjections() {
  const registrations = []
  return {
    register(definition) {
      // Some units take the Session header in `init`; a unit without a session
      // yet keeps `undefined` until the first `stateOf(session)` read.
      const initial = definition.init.length > 0 ? undefined : definition.init()
      const cell = { state: initial }
      registrations.push({ definition, cell })
      const stateOf = session => {
        if (cell.state === undefined) cell.state = definition.init(session?.header)
        for (const event of session.snapshotEvents()) cell.state = definition.apply(cell.state, event)
        return cell.state
      }
      return Promise.resolve({ stateOf, readerFor: session => ({ stateOf: () => stateOf(session) }) })
    },
    stateOf(key, session) {
      const entry = registrations.find(item => item.definition.key === key)
      if (entry === undefined) return undefined
      for (const event of session.snapshotEvents()) entry.cell.state = entry.definition.apply(entry.cell.state, event)
      return entry.cell.state
    },
  }
}

/**
 * Mount the service chain the tool runtime needs on a bare test Context:
 * fake `sessionProjections`, the real `SystemPrompt`, the real `ToolRuntime`
 * (whose `mode` config is removed in 0.4.0-rc.1), and an unscoped native root.
 * @param {import('@deepseek-ai/cordis').Context} host - the test host context.
 * @returns the selected native root registry.
 */
export async function mountToolStack(host) {
  host.provide('sessionProjections', createFakeSessionProjections())
  const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { ToolRuntime } = await import('@deepseek-ai/dsh-tools')
  await host.plugin(SystemPrompt, { includeHarnessIdentity: false }).await()
  await host.plugin(ToolRuntime).await()
  const root = createNativeRootRegistry()
  host.plugin({
    inject: ['tools'],
    apply(ctx) {
      ctx.effect(() => ctx.tools.setRoot(root))
    },
  }).await()
  return root
}
