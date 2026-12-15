import test from 'node:test'
import assert from 'node:assert/strict'
import { createBindings, failedSender } from '../src/notice-binding.js'

const notice = (id, child = 'child', text = 'original') => ({
  id, role: 'user', source: { kind: 'subagent-settled', form: 'notice', stopReason: 'error', senderSessionId: child },
  content: [{ type: 'text', text }],
})
const enter = (...messages) => ({ kind: 'enter', messages, other: 42 })
const enhance = (bindings, agent, messages, decision = enter(...messages), signal) =>
  bindings.enhance({ agent, messages, signal }, decision)
const added = (message) => message.content.at(-1).text

test('failedSender accepts only error settlement notices', () => {
  const m = notice('n')
  assert.equal(failedSender(m), 'child')
  for (const value of [null, {}, { ...m, role: 'assistant' },
    { ...m, source: { ...m.source, kind: 'other' } },
    { ...m, source: { ...m.source, form: 'other' } },
    { ...m, source: { ...m.source, stopReason: 'success' } }]) {
    assert.equal(failedSender(value), undefined)
  }
})

test('unbound or ineligible decisions remain identical without consuming binding', () => {
  const b = createBindings(), agent = {}, m = notice('n'), summary = { code: 'oops' }
  const initial = enter(m)
  assert.strictEqual(enhance(b, agent, [m], initial), initial)
  b.bind(agent, m.id, 'child', summary)
  const skip = { kind: 'skip' }
  assert.strictEqual(enhance(b, agent, [m], skip), skip)
  assert.strictEqual(enhance(b, agent, [m], initial, { aborted: true }), initial)
  const result = enhance(b, agent, [m], initial)
  assert.notStrictEqual(result, initial)
  assert.equal(added(result.messages[0]), '\n' + JSON.stringify(summary))
  assert.equal(result.other, 42)
  assert.strictEqual(enhance(b, agent, [m], initial), initial)
})

test('frozen messages and decisions are left unchanged; unrelated entries retain identity', () => {
  const b = createBindings(), agent = {}, m = notice('n'), other = notice('other')
  Object.freeze(m.content[0]); Object.freeze(m.content); Object.freeze(m.source); Object.freeze(m)
  const messages = Object.freeze([m, other]), decision = Object.freeze({ kind: 'enter', messages })
  b.bind(agent, 'n', 'child', { reason: 'failure' })
  const result = enhance(b, agent, messages, decision)
  assert.notStrictEqual(result.messages, messages)
  assert.notStrictEqual(result.messages[0], m)
  assert.strictEqual(result.messages[1], other)
  assert.deepEqual(m.content, [{ type: 'text', text: 'original' }])
  assert.equal(added(result.messages[0]), '\n{"reason":"failure"}')
})

test('same id under different parents is isolated', () => {
  const b = createBindings(), a = {}, c = {}, m = notice('same')
  b.bind(a, 'same', 'child', { parent: 'a' })
  b.bind(c, 'same', 'child', { parent: 'c' })
  assert.equal(added(enhance(b, c, [m]).messages[0]), '\n{"parent":"c"}')
  assert.equal(added(enhance(b, a, [m]).messages[0]), '\n{"parent":"a"}')
})

test('two runs of the same child can arrive in reverse order', () => {
  const b = createBindings(), agent = {}, first = notice('run-1'), second = notice('run-2')
  b.bind(agent, first.id, 'child', { run: 1 })
  b.bind(agent, second.id, 'child', { run: 2 })
  assert.equal(added(enhance(b, agent, [second]).messages[0]), '\n{"run":2}')
  assert.equal(added(enhance(b, agent, [first]).messages[0]), '\n{"run":1}')
})

test('multiple notices are independently enhanced once', () => {
  const b = createBindings(), agent = {}, one = notice('one', 'a'), two = notice('two', 'b')
  b.bind(agent, 'one', 'a', { n: 1 }); b.bind(agent, 'two', 'b', { n: 2 })
  const original = enter(one, two), result = enhance(b, agent, [one, two], original)
  assert.equal(added(result.messages[0]), '\n{"n":1}')
  assert.equal(added(result.messages[1]), '\n{"n":2}')
  assert.strictEqual(enhance(b, agent, [one, two], original), original)
})

test('downstream filtering, replacement and duplication consume without attaching', () => {
  const cases = [
    m => enter(),
    m => enter({ ...m, source: { ...m.source, senderSessionId: 'other' } }),
    m => enter({ ...m, source: { ...m.source, stopReason: 'success' } }),
    m => enter({ ...m, content: 'not-an-array' }),
    m => enter(m, m),
  ]
  for (const downstream of cases) {
    const b = createBindings(), agent = {}, m = notice('n'), decision = downstream(m)
    b.bind(agent, 'n', 'child', { x: 1 })
    assert.strictEqual(enhance(b, agent, [m], decision), decision)
    const retry = enter(m)
    assert.strictEqual(enhance(b, agent, [m], retry), retry)
  }
})

test('forged upstream notices cannot claim a child binding', () => {
  for (const forged of [notice('n', 'other'), { ...notice('n'), role: 'assistant' },
    { ...notice('n'), source: { ...notice('n').source, stopReason: 'success' } }]) {
    const b = createBindings(), agent = {}, legitimate = notice('n'), decision = enter(forged)
    b.bind(agent, 'n', 'child', { secret: true })
    assert.strictEqual(enhance(b, agent, [forged], decision), decision)
    const retry = enter(legitimate)
    assert.strictEqual(enhance(b, agent, [legitimate], retry), retry)
  }
})

test('duplicate binding invalidates the id and a subsequent fresh binding works', () => {
  const b = createBindings(), agent = {}, m = notice('n'), decision = enter(m)
  b.bind(agent, 'n', 'child', { n: 1 }); b.bind(agent, 'n', 'child', { n: 2 })
  assert.strictEqual(enhance(b, agent, [m], decision), decision)
  b.bind(agent, 'n', 'child', { n: 3 })
  assert.equal(added(enhance(b, agent, [m], decision).messages[0]), '\n{"n":3}')
})

test('discard, dispose and clear remove the intended bindings', () => {
  const b = createBindings(), a = {}, c = {}, one = notice('one'), two = notice('two')
  b.bind(a, 'one', 'child', 1); b.bind(a, 'two', 'child', 2); b.bind(c, 'one', 'child', 3)
  b.discard({ agent: a, message: one })
  const d = enter(one); assert.strictEqual(enhance(b, a, [one], d), d)
  assert.equal(added(enhance(b, c, [one]).messages[0]), '\n3')
  b.dispose(a)
  const e = enter(two); assert.strictEqual(enhance(b, a, [two], e), e)
  b.bind(a, 'one', 'child', 1); b.bind(c, 'two', 'child', 2); b.clear()
  assert.strictEqual(enhance(b, a, [one], d), d)
  assert.strictEqual(enhance(b, c, [two], e), e)
})

test('cache retains only the latest 128 bindings per parent', () => {
  const b = createBindings(), agent = {}, other = {}, first = notice('0'), last = notice('128')
  b.bind(other, '0', 'child', 'other-parent')
  for (let i = 0; i < 129; i++) b.bind(agent, String(i), 'child', i)
  const d = enter(first)
  assert.strictEqual(enhance(b, agent, [first], d), d)
  assert.equal(added(enhance(b, agent, [last]).messages[0]), '\n128')
  assert.equal(added(enhance(b, other, [first]).messages[0]), '\n"other-parent"')
})
