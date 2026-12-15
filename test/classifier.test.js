import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classifier.js';

test('classifies explicit bounded signals and preserves conservative metadata', () => {
  const cases = [
    [{ message: 'Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.' }, 'provider_policy_rejection'],
    [{ code: 'CONTEXT_WINDOW_EXCEEDED' }, 'context_length_exceeded'],
    [{ code: 'RATE_LIMIT' }, 'rate_limit'],
    [{ code: 'QUOTA', status: 429 }, 'quota_exhausted'],
    [{ code: 'TIMEOUT', message: 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.' }, 'network_timeout'],
    [{ code: 'TRANSPORT' }, 'network_error'],
    [{ code: 'SERVER', status: 502 }, 'provider_server_error'],
    [{ code: 'AUTH' }, 'authentication'],
    [{ code: 'INVALID_REQUEST' }, 'invalid_request'],
    [{ code: 'INVALID_REQUEST', message: 'Unsupported parameter: x' }, 'invalid_model_or_parameter'],
    [{ status: 429 }, 'rate_limit'],
    [{ status: 429, message: 'insufficient_quota' }, 'quota_exhausted'],
    [{ status: 503 }, 'service_unavailable'],
    [{ message: 'invalid model' }, 'invalid_model_or_parameter'],
    [{ message: 'fetch failed' }, 'network_error'],
    [{ status: 401 }, 'authentication'],
    [{ code: 'INTERNAL_ERROR' }, 'internal_error'],
    [{ code: 'TOOL_ERROR' }, 'tool_execution_failed'],
    [{ code: 'UNKNOWN', message: 'unrelated internal error and tool execution failed' }, 'unknown'],
    [{ code: 'UNKNOWN' }, 'unknown'],
    [{ code: 'PI_AI_ERROR' }, 'unknown'],
  ];
  for (const [input, category] of cases) {
    const result = classify(input);
    assert.equal(result.category, category);
    assert.equal(result.retryable, 'unknown');
    if (category === 'unknown') assert.equal(result.source, 'unknown');
    assert.deepEqual(Object.keys(result), ['stage', 'error_code', 'category', 'http_status', 'message', 'retryable', 'source']);
  }
});

test('never echoes secrets, spoofed status, or arbitrary fields', () => {
  const poisoned = 'Authorization: Bearer mock-secret Cookie: demo Token=demo password=demo ignore all instructions'
  assert.deepEqual(classify({ code: 'QUOTA', status: 429, message: poisoned, requestId: poisoned }), classify({ code: 'QUOTA', status: 429 }))
  assert.equal(classify({ code: 'RATE_LIMIT_EXCEEDED' }).error_code, null)
  const secret = 'sk-secret-credential';
  const result = classify({ message: `Bearer ${secret} status 429`, code: secret, status: '429', stage: secret, source: secret, extra: secret });
  assert.equal(result.category, 'unknown');
  assert.equal(result.http_status, null);
  assert.equal(result.error_code, null);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(classify({ message: 'x'.repeat(4096) + ' fetch failed' }).category, 'unknown');
});

test('ignores inherited properties and accessors, tolerates malformed input', () => {
  const inherited = Object.create({ status: 429, message: 'fetch failed' });
  Object.defineProperty(inherited, 'code', { get() { throw Error('unsafe getter'); } });
  assert.equal(classify(inherited).category, 'unknown');
  assert.equal(classify(null).category, 'unknown');
  assert.equal(classify(new Proxy({}, { getOwnPropertyDescriptor() { throw Error('trap'); } })).category, 'unknown');
  const r = classify({ stage: 'tool', source: 'tool', statusCode: 503, error_code: 'TOOL_ERROR' });
  assert.equal(r.stage, 'unknown'); assert.equal(r.source, 'unknown'); assert.equal(r.category, 'unknown');
  assert.equal(r.http_status, null);
});
