import { createBindings } from './src/notice-binding.js'
import { createRegistry } from './src/run-registry.js'

export const name = 'dsh-subagent-error-bridge'
export const inject = ['agents', 'subagents']

export function apply(ctx) {
  const bindings = createBindings()
  const runs = createRegistry(ctx, bindings)
  let active = true
  // Observer failures invalidate derived state, never the native event or turn.
  function reset() {
    runs.clear()
    bindings.clear()
  }
  const observe = (event, fn) => ctx.on(event, (...args) => {
    if (!active) return
    try { fn(...args) } catch { reset() }
  })
  observe('subagent/start', runs.start)
  observe('session/event', runs.event)
  observe('agent/inbox/inserted', runs.inserted)
  observe('agent/inbox/claimed', runs.claimed)
  observe('subagent/end', runs.end)
  observe('agent/inbox/discarded', payload => {
    runs.discard(payload)
    bindings.discard(payload)
  })
  observe('agent/disposed', ({ agent }) => bindings.dispose(agent))
  ctx.on('agent/pre-step', async (payload, next) => {
    // Downstream errors and rejections belong to DSH. Do not swallow or retry them.
    const decision = await next()
    if (!active) return decision
    try { return bindings.enhance(payload, decision) } catch { return decision }
  })
  ctx.effect(() => () => {
    active = false
    reset()
  })
}
