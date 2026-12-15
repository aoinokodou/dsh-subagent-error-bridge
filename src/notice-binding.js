// Never cache a UserMessage: it can contain a child's entire closing answer.
export function failedSender(message) {
  const s = message?.source
  if (message?.role === 'user' && s?.kind === 'subagent-settled' &&
      s.form === 'notice' && s.stopReason === 'error') return s.senderSessionId
}

export function createBindings() {
  let parents = new WeakMap()
  const ttl = 15 * 60_000
  return {
    bind(agent, id, child, summary) {
      let pending = parents.get(agent)
      if (!pending) parents.set(agent, pending = new Map())
      if (pending.has(id)) { pending.delete(id); return }
      if (pending.size >= 128) pending.delete(pending.keys().next().value)
      pending.set(id, { child, text: JSON.stringify(summary), until: performance.now() + ttl })
    },
    discard({ agent, message }) { parents.get(agent)?.delete(message.id) },
    dispose(agent) { parents.delete(agent) },
    clear() { parents = new WeakMap() },
    enhance({ agent, messages, signal }, decision) {
      const pending = parents.get(agent)
      if (!pending?.size || signal?.aborted || decision.kind !== 'enter') return decision
      let copy
      for (const m of messages) {
        const entry = pending.get(m.id)
        if (!entry) continue
        // Take at most once, including when downstream removed or duplicated the notice.
        pending.delete(m.id)
        if (entry.until <= performance.now() || failedSender(m) !== entry.child) continue
        const i = decision.messages.findIndex(x => x.id === m.id)
        if (i < 0 || decision.messages.findLastIndex(x => x.id === m.id) !== i) continue
        const target = decision.messages[i]
        if (failedSender(target) !== entry.child || !Array.isArray(target.content)) continue
        copy ??= decision.messages.slice()
        copy[i] = { ...target, content: [...target.content, { type: 'text', text: '\n' + entry.text }] }
      }
      return copy ? { ...decision, messages: copy } : decision
    },
  }
}
