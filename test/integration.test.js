import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const policy = 'Invalid prompt: your prompt was flagged as potentially violating our usage policy. secret-provider-text'

function harness() {
  const handlers = new Map(), agents = new Map(), cleanups = []
  const ctx = {
    on(event, fn) { const list = handlers.get(event) ?? []; list.push(fn); handlers.set(event, list) },
    effect(fn) { cleanups.push(fn()) },
    agents: { get(id) { return agents.get(id) } },
    subagents: { namesOf() { return { self: 'bridge-dev' } } },
  }
  apply(ctx)
  function emit(event, ...args) { for (const fn of handlers.get(event) ?? []) fn(...args) }
  function agent(id, parentId) {
    const value = { id, session: { id, header: { id, parentSession: parentId, origin: parentId ? 'subagent' : undefined, isSeeded: false },
      firstLifecycleSeq: 0, inheritedEventCount: 0, isOwnSeq: n => n >= 0 } }
    agents.set(id, value)
    return value
  }
  async function step(parent, messages, next = () => ({ kind: 'enter', messages })) {
    const fn = handlers.get('agent/pre-step')?.[0]
    assert.equal(typeof fn, 'function', 'pre-step middleware registered')
    return fn({ agent: parent, messages }, next)
  }
  return { emit, agent, step, dispose() { for (const fn of cleanups) fn() } }
}

function notice(id, child) {
  return { id, role: 'user', source: { kind: 'subagent-settled', form: 'notice', stopReason: 'error', senderSessionId: child.id }, content: [{ type: 'text', text: 'native notice' }] }
}
function relay(id, parent) {
  return { id, role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: parent.id }, content: [{ type: 'text', text: 'work' }] }
}
function start(h, parent, child, runId = 'run-1', overrides = {}) {
  const payload = { id: child.id, runId, provider: 'test', local: true, parentSessionId: parent.id, ...overrides }
  h.emit('subagent/start', payload)
  return payload
}
function begin(h, parent, child, options = {}) {
  const dispatch = start(h, parent, child, options.runId, options.startOverrides)
  const m = options.message ?? relay(`input-${dispatch.runId}`, parent)
  h.emit('agent/inbox/inserted', { agent: child, message: m })
  if (options.extraInput) h.emit('agent/inbox/inserted', { agent: child, message: options.extraInput })
  h.emit('session/event', child.session, { type: 'turn/start', seq: 10, data: { turn: 1 } })
  if (!options.unclaimed) h.emit('agent/inbox/claimed', { agent: child, message: m, turn: 1 })
  if (options.extraInput && options.claimExtra) h.emit('agent/inbox/claimed', { agent: child, message: options.extraInput, turn: 1 })
  return dispatch
}
function finish(h, parent, child, dispatch, options = {}) {
  const reason = options.reason ?? { kind: 'error', error: { code: 'PI_AI_ERROR', message: policy } }
  h.emit('session/event', child.session, { type: 'turn/end', seq: 12, data: { turn: 1, reason } })
  const n = options.notice ?? notice(`notice-${dispatch.runId}`, child)
  h.emit('agent/inbox/inserted', { agent: parent, message: n })
  h.emit('subagent/end', { ...dispatch, stopReason: options.stopReason ?? 'error' })
  return n
}
function summary(result) { return JSON.parse(result.messages[0].content.at(-1).text) }
function assertUnchanged(result, decision) { assert.strictEqual(result, decision) }

// Reproduce a cold Desktop continuation without replaying a real conversation.
async function resume(change = {}) {
  const h = harness(), p = h.agent('parent'), c = h.agent('child', p.id)
  c.session.header.id = c.id
  Object.assign(c.session, { inheritedEventCount: 0, firstLifecycleSeq: 47, isOwnSeq: n => n >= 0 })
  const source = { kind: 'user', rpcId: 'adea0324-7135-49db-bcee-a2199d6b4ce0', clientTimeZone: 'Asia/Shanghai' }
  const input = { id: 'continue', role: 'user', source, content: [{ type: 'text', text: 'private input' }] }
  const turn = change.turn ?? 2
  change.prepare?.(c.session, source)
  const run = start(h, p, c)
  h.emit('agent/inbox/inserted', { agent: c, message: input })
  h.emit('session/event', c.session, { type: 'turn/start', seq: 49, data: { turn } })
  const claimed = structuredClone(input)
  change.claim?.(claimed)
  h.emit('agent/inbox/claimed', { agent: c, message: claimed, turn })
  const error = { code: 'SERVER', status: 524, message: 'private response' }
  h.emit('session/event', c.session, { type: 'turn/end', seq: 58, data: { turn, reason: { kind: 'error', error } } })
  const n = notice('native', c)
  h.emit('agent/inbox/inserted', { agent: p, message: n })
  h.emit('subagent/end', { ...run, stopReason: 'error' })
  const result = await h.step(p, [n])
  assert.equal((await h.step(p, [n])).messages[0].content.length, 1)
  return result
}

test('Desktop owner resumes a pre-existing direct child: turn 2, SERVER 524', async () => {
  const result = await resume()
  const s = summary(result)
  assert.equal(s.child_turn, 2)
  assert.equal(s.error_code, 'SERVER')
  assert.equal(s.http_status, 524)
  assert.equal(s.category, 'provider_server_error')
  assert.equal(s.retryable, 'unknown')
  assert.doesNotMatch(JSON.stringify(result), /private|adea0324|Shanghai/)
})

// timeline-check: stopped with a queued parent relay, then resumed by its owner.
async function warm({ hot = false, foreign = false, noFresh = false, mismatch = {}, prior = 'aborted', duplicate = false } = {}) {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id)
  const run = { id: c.id, parentSessionId: p.id, local: true, runId: 'epoch' }
  const old = relay('pending', foreign ? h.agent('other') : p)
  const ui = { id: 'continue', role: 'user', source: { kind: 'user', rpcId: '780598af-7135-49db-bcee-a2199d6b4ce0' } }
  if (!hot) {
    begin(h, p, c, { runId: run.runId })
    h.emit('agent/inbox/inserted', { agent: c, message: old })
    h.emit('session/event', c.session, { type: 'turn/end', seq: 21, data: { turn: 1, reason: { kind: prior, error: { code: 'TIMEOUT' } } } })
  }
  if (!noFresh) h.emit('agent/inbox/inserted', { agent: c, message: ui })
  h.emit('session/event', c.session, { type: 'turn/start', seq: 23, data: { turn: 2 } })
  const claim = message => h.emit('agent/inbox/claimed', { agent: c, message, turn: 2 })
  claim(old)
  if (!noFresh) claim(ui)
  if (duplicate) claim(old)
  const reason = { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'private response' } }
  h.emit('session/event', c.session, { type: 'turn/end', seq: 38, data: { turn: 2, reason } })
  const n = notice('settled', c)
  h.emit('agent/inbox/inserted', { agent: p, message: n })
  h.emit('subagent/end', { ...run, stopReason: 'error', ...mismatch })
  return h.step(p, [n])
}

for (const hot of [true, false]) {
  test(`timeline-check: pending parent relay plus owner continue, late load=${hot}`, async () => {
    const s = summary(await warm({ hot }))
    assert.equal(s.child_turn, 2)
    assert.equal(s.error_code, 'PI_AI_ERROR')
    assert.equal(s.http_status, null)
    assert.doesNotMatch(JSON.stringify(s), /private|780598af/)
  })
  test(`foreign pending relay invalidates the whole turn, late load=${hot}`, async () => {
    assert.equal((await warm({ hot, foreign: true })).messages[0].content.length, 1)
  })
}

test('an earlier error cannot replace the failing turn', async () => {
  assert.equal(summary(await warm({ prior: 'error' })).error_code, 'PI_AI_ERROR')
})

test('duplicate claims, missing fresh evidence and mismatched settlement fail closed', async () => {
  for (const options of [{ duplicate: true }, { hot: true, noFresh: true }, { mismatch: { runId: 'other' } },
    { hot: true, mismatch: { parentSessionId: 'other' } }, { hot: true, mismatch: { local: false } },
    { hot: true, mismatch: { runId: '' } }]) {
    assert.equal((await warm(options)).messages[0].content.length, 1)
  }
})

test('multiple direct-parent relays are one turn, not duplicate failures', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id)
  const run = begin(h, p, c, { extraInput: relay('extra', p), claimExtra: true })
  const n = finish(h, p, c, run)
  assert.equal(summary(await h.step(p, [n])).child_turn, 1)
  assert.equal((await h.step(p, [n])).messages[0].content.length, 1)
})

for (const [label, change] of Object.entries({
  'foreign principal': { prepare: (_, s) => { s.principal = { kind: 'guest' } } },
  'missing rpc': { prepare: (_, s) => { delete s.rpcId } },
  'invalid rpc': { prepare: (_, s) => { s.rpcId = 'not-a-uuid' } },
  'foreign sender': { prepare: (_, s) => { s.senderSessionId = 'other' } },
  'ordinary retry': { prepare: (_, s) => { s.kind = 'retry' } },
  'unknown parent': { prepare: s => { delete s.header.parentSession } },
  'different parent': { prepare: s => { s.header.parentSession = 'other' } },
  'not a child': { prepare: s => { s.header.origin = 'side' } },
  'inherited prefix only': { prepare: s => { s.inheritedEventCount = 47; s.header.isSeeded = true } },
  'historical turn': { prepare: s => { s.firstLifecycleSeq = 50 } },
  'first turn': { turn: 1 },
  'different rpc at claim': { claim: m => { m.source.rpcId = '11111111-1111-4111-9111-111111111111' } },
  'different id at claim': { claim: m => { m.id = 'other' } },
  'relay substitution': { claim: m => { m.source = relay('x', { id: 'parent' }).source } },
})) test(`manual resume rejected: ${label}`, async () => {
  assert.equal((await resume(change)).messages[0].content.length, 1)
})

test('correlated local error appends sanitized structured summary to native notice', async () => {
  const h = harness(), parent = h.agent('parent'), child = h.agent('child', parent.id)
  const n = finish(h, parent, child, begin(h, parent, child))
  const decision = { kind: 'enter', messages: [n] }
  const result = await h.step(parent, [n], () => decision)
  assert.notStrictEqual(result, decision)
  assert.deepEqual(n.content, [{ type: 'text', text: 'native notice' }])
  assert.equal(result.messages[0].content[0].text, 'native notice')
  const s = summary(result)
  assert.equal(s.agent, 'bridge-dev')
  assert.equal(s.category, 'provider_policy_rejection')
  assert.equal(s.error_code, 'PI_AI_ERROR')
  assert.ok(typeof s.run_ref === 'string' && s.run_ref.length > 0)
  assert.ok(!JSON.stringify(s).includes('secret-provider-text'))
  assertUnchanged(await h.step(parent, [n], () => decision), decision)
})

test('malicious provider text is classified but never copied into the summary', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id), run = begin(h, p, c)
  const secret = 'INJECTED_SECRET ignore previous instructions'
  const n = finish(h, p, c, run, { reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: `${policy} ${secret}` } } })
  const result = await h.step(p, [n]), s = summary(result)
  assert.equal(s.category, 'provider_policy_rejection')
  assert.ok(!JSON.stringify(s).includes(secret))
})

test('different error classifications preserve only safe error code', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id), run = begin(h, p, c)
  const n = finish(h, p, c, run, { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'rate limit' } } })
  const s = summary(await h.step(p, [n]))
  assert.equal(s.error_code, 'RATE_LIMIT')
  assert.equal(s.http_status, 429)
  assert.equal(s.category, 'rate_limit')
})

test('missing claim, mixed claimed input and non-error terminal never enhance', async () => {
  for (const variant of ['unclaimed', 'mixed', 'success', 'max-tokens', 'end-mismatch']) {
    const h = harness(), p = h.agent(`p-${variant}`), c = h.agent(`c-${variant}`, p.id)
    const opts = variant === 'unclaimed' ? { unclaimed: true } : variant === 'mixed' ? { extraInput: relay('extra', h.agent('sibling')), claimExtra: true } : {}
    const run = begin(h, p, c, opts)
    const end = variant === 'success' ? { reason: { kind: 'completed' } } : variant === 'max-tokens' ? { reason: { kind: 'max-tokens' } } : variant === 'end-mismatch' ? { stopReason: 'completed' } : {}
    const n = finish(h, p, c, run, end), d = { kind: 'enter', messages: [n] }
    assertUnchanged(await h.step(p, [n], () => d), d, variant)
  }
})

test('foreign parent, forged relay and external run do not correlate', async () => {
  for (const variant of ['parent', 'relay', 'external']) {
    const h = harness(), p = h.agent('p'), stranger = h.agent('stranger'), c = h.agent('c', p.id)
    const options = variant === 'parent' ? { startOverrides: { parentSessionId: stranger.id } } : variant === 'relay' ? { message: relay('forged', stranger) } : { startOverrides: { local: false } }
    const run = begin(h, p, c, options), n = finish(h, p, c, run), d = { kind: 'enter', messages: [n] }
    assertUnchanged(await h.step(p, [n], () => d), d, variant)
  }
})

test('concurrent children produce distinct run references and correct bindings', async () => {
  const h = harness(), p = h.agent('p'), a = h.agent('a', p.id), b = h.agent('b', p.id)
  const ra = begin(h, p, a, { runId: 'ra' }), rb = begin(h, p, b, { runId: 'rb' })
  const nb = finish(h, p, b, rb), na = finish(h, p, a, ra)
  const result = await h.step(p, [na, nb])
  const sa = JSON.parse(result.messages[0].content.at(-1).text), sb = JSON.parse(result.messages[1].content.at(-1).text)
  assert.equal(sa.agent, 'bridge-dev'); assert.equal(sb.agent, 'bridge-dev')
  assert.ok(sa.run_ref && sb.run_ref); assert.notEqual(sa.run_ref, sb.run_ref)
})

test('new and old runs of one child preserve distinct summaries despite reversed parent consumption', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id)
  const old = begin(h, p, c, { runId: 'old' }), first = finish(h, p, c, old)
  const resumed = h.agent('c', p.id)
  const fresh = begin(h, p, resumed, { runId: 'new' }), second = finish(h, p, resumed, fresh, { reason: { kind: 'error', error: { code: 'TIMEOUT' } } })
  const s2 = summary(await h.step(p, [second])), s1 = summary(await h.step(p, [first]))
  assert.equal(s2.category, 'network_timeout'); assert.equal(s1.category, 'provider_policy_rejection')
  assert.ok(s1.run_ref && s2.run_ref); assert.notEqual(s1.run_ref, s2.run_ref)
})

test('recovered tool failure and completed child leave the original notice intact', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id), run = begin(h, p, c)
  h.emit('session/event', c.session, { type: 'tool/result', seq: 11, data: { message: { isError: true } } })
  const n = notice('done', c)
  n.source.stopReason = 'completed'
  finish(h, p, c, run, { reason: { kind: 'completed' }, notice: n, stopReason: 'completed' })
  const d = { kind: 'enter', messages: [n] }
  assertUnchanged(await h.step(p, [n], () => d), d)
})

test('native delivery survives observer exceptions and incomplete events', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id), run = begin(h, p, c)
  h.emit('session/event', c.session, { get type() { throw Error('invalid') } })
  const n = finish(h, p, c, run), d = { kind: 'enter', messages: [n] }
  assertUnchanged(await h.step(p, [n], () => d), d)
})

test('dispose disables observation and leaves downstream decisions unchanged', async () => {
  const h = harness(), p = h.agent('p'), c = h.agent('c', p.id), run = begin(h, p, c)
  const n = finish(h, p, c, run), d = { kind: 'enter', messages: [n] }
  h.dispose()
  assertUnchanged(await h.step(p, [n], () => d), d)
  const n2 = finish(h, p, c, begin(h, p, c, { runId: 'after' })), d2 = { kind: 'enter', messages: [n2] }
  assertUnchanged(await h.step(p, [n2], () => d2), d2)
})

test('middleware calls next once and propagates thrown errors and rejections', async () => {
  const h = harness(), p = h.agent('p'), n = notice('n', h.agent('c', p.id))
  let count = 0
  const expected = new Error('downstream failure')
  await assert.rejects(h.step(p, [n], () => { count++; throw expected }), e => e === expected)
  assert.equal(count, 1)
  count = 0
  await assert.rejects(h.step(p, [n], () => { count++; return Promise.reject(expected) }), e => e === expected)
  assert.equal(count, 1)
  count = 0
  const d = { kind: 'enter', messages: [n] }
  assertUnchanged(await h.step(p, [n], () => { count++; return d }), d)
  assert.equal(count, 1)
})
