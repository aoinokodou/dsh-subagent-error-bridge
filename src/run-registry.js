import { randomUUID } from 'node:crypto'
import { classify } from './classifier.js'
import { failedSender } from './notice-binding.js'

const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const position = n => Number.isSafeInteger(n) && n >= 0

// Never use message text to authorize a continuation. DSH records non-owner
// principals on RPC messages. The RPC id correlates observations, not authority.
function origin(m, parentId) {
  if (m?.role !== 'user' || !validId(m.id)) return
  const s = m.source
  if (s?.kind === 'agent-message' && s.form === 'relay' && s.senderSessionId === parentId) return 'parent'
  if (s?.kind === 'user' && s.principal === undefined && s.senderSessionId === undefined &&
      s.form === undefined && validId(s.rpcId) && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(s.rpcId)) return `ui:${s.rpcId}`
}

function safeName(ctx, child, parentId) {
  try {
    const n = ctx.subagents.namesOf(child).self
    if (typeof n === 'string' && n !== child.id && n !== parentId && n.length <= 96 &&
        !/(?:^|\/)(?:sk-|ghp-|token-|password-|api-key-)/.test(n) &&
        /^[a-z][a-z0-9-]{0,31}(?:\/[a-z][a-z0-9-]{0,31})*$/.test(n)) return n
  } catch { /* the native notice identifies the child */ }
  return null
}

export function createRegistry(ctx, bindings) {
  // Activation identity is optional on hot load, but a matching local end and
  // the native delivery to the exact live parent are mandatory in both paths.
  const live = new Map()
  let inbox = new WeakMap()
  function track(child, parentId, runId) {
    const id = child.id, session = child.session, header = session.header
    if (!validId(id) || !validId(parentId) || id === parentId || session.id !== id ||
        header?.origin !== 'subagent' || header.id !== id || header.parentSession !== parentId) return
    const parent = ctx.agents.get(parentId)
    if (parent?.id !== parentId) return
    const r = { runId, parentId, agent: safeName(ctx, child, parentId), child: new WeakRef(child), parent: new WeakRef(parent) }
    if (live.size >= 256) live.delete(live.keys().next().value)
    live.set(id, r)
    return r
  }
  function start({ id, runId, parentSessionId, local }) {
    const child = ctx.agents.get(id)
    const collision = live.delete(id)
    if (!child || child.id !== id) return
    inbox.delete(child)
    if (collision || local !== true || !validId(runId) || !track(child, parentSessionId, runId)) inbox.set(child, null)
  }

  function inserted({ agent, message }) {
    const senderId = failedSender(message)
    const sender = live.get(senderId)
    if (sender) {
      if (sender.parent.deref() !== agent || sender.parentId !== agent.id || !sender.current?.summary ||
          sender.notice || !validId(message.id)) live.delete(senderId)
      else sender.notice = message.id
    }
    const header = agent.session?.header
    if (header?.origin !== 'subagent' || !validId(header.parentSession)) return
    let pending = inbox.get(agent)
    if (pending === null) return
    if (!pending) inbox.set(agent, pending = new Map())
    if (!validId(message.id) || pending.size >= 128 || pending.has(message.id)) {
      inbox.set(agent, null)
      live.delete(agent.id)
      return
    }
    pending.set(message.id, origin(message, header.parentSession) ?? 'denied')
  }
  function discard({ agent, message }) { inbox.get(agent)?.delete(message.id) }

  function claimed({ agent, message, turn }) {
    const pending = inbox.get(agent), expected = pending?.get(message.id)
    pending?.delete(message.id)
    const r = live.get(agent.id), c = r?.current
    if (!c || c.closed) return
    const actual = origin(message, r.parentId)
    // Only a direct-parent relay may have been queued before plugin activation.
    // It can never authorize the turn alone: require a fresh matching claim too.
    if (r.child.deref() !== agent || c.turn !== turn || !actual || c.ids.size >= 128 || c.ids.has(message.id) ||
        (expected !== actual && !(expected === undefined && actual === 'parent' && turn > 1)) ||
        (actual !== 'parent' && (!c.continuation || c.ui))) {
      c.denied = true
      return
    }
    c.ids.add(message.id)
    if (actual !== 'parent') c.ui = true
    if (expected === actual) c.matched = true
  }

  function event(session, event) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    const id = session.id, { turn, reason } = event.data
    let r = live.get(id)
    if (session.header?.origin !== 'subagent') return
    const child = ctx.agents.get(id)
    if (!child || child.session !== session || inbox.get(child) === null || !position(turn) || turn === 0 ||
        !position(event.seq) || session.isOwnSeq(event.seq) !== true || !position(session.firstLifecycleSeq) ||
        event.seq < session.firstLifecycleSeq || (r && r.child.deref() !== child)) {
      live.delete(id)
      return
    }
    if (event.type === 'turn/start') {
      const continuation = turn > 1 && position(session.inheritedEventCount) && event.seq > session.inheritedEventCount &&
        (session.firstLifecycleSeq > session.inheritedEventCount || session.header.isSeeded === false ||
          (r?.current?.closed && r.current.turn === turn - 1))
      if (!r && continuation) r = track(child, session.header.parentSession, undefined)
      if (!r) return
      const prev = r.current
      if (r.notice || (prev && (!prev.closed || turn <= prev.turn || event.seq <= prev.endSeq))) {
        live.delete(id)
        inbox.set(child, null)
        return
      }
      // Discard prior successful, aborted or failed state on every new turn.
      r.current = { turn, startSeq: event.seq, continuation, ids: new Set() }
      return
    }
    const c = r?.current
    if (!c || c.closed || c.turn !== turn || event.seq <= c.startSeq) { live.delete(id); return }
    c.closed = true
    c.endSeq = event.seq
    if (c.matched && !c.denied && reason?.kind === 'error') c.summary = classify(reason.error)
  }

  function end({ id, runId, parentSessionId, local, stopReason }) {
    const r = live.get(id)
    if (!r) return
    live.delete(id)
    const c = r.current
    if (!validId(runId) || (r.runId !== undefined && r.runId !== runId) || local !== true || stopReason !== 'error' ||
        parentSessionId !== r.parentId || !r.notice || !c?.summary) return
    const parent = r.parent.deref()
    if (parent && parent === ctx.agents.get(r.parentId)) {
      bindings.bind(parent, r.notice, id, { agent: r.agent, run_ref: randomUUID(), child_turn: c.turn, ...c.summary })
    }
  }
  return { start, inserted, claimed, discard, event, end, clear() { live.clear(); inbox = new WeakMap() } }
}
