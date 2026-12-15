// No error-derived strings are copied into the output. Only known codes, numeric
// status facts and our own fixed vocabulary cross the child/parent boundary.
const rules = new Map([
  ['CONTEXT_WINDOW_EXCEEDED', ['context_length_exceeded', '模型输入超过上下文窗口限制。']],
  ['QUOTA', ['quota_exhausted', '服务商报告可用额度已耗尽。', 'provider']],
  ['RATE_LIMIT', ['rate_limit', '模型请求受到限流。', 'provider']],
  ['TIMEOUT', ['network_timeout', '模型请求超时。']],
  ['TRANSPORT', ['network_error', '模型请求发生网络传输异常。', 'network']],
  ['AUTH', ['authentication', '模型服务认证或访问权限校验失败。']],
  ['SERVER', ['provider_server_error', '模型服务端发生错误。', 'provider']],
  ['INVALID_REQUEST', ['invalid_request', '模型请求无效。']],
  ['EMPTY_RESPONSE', ['empty_response', '模型未返回有效内容。']],
  ['MODEL_UNAVAILABLE', ['model_unavailable', '指定模型不可用。']],
  ['IMAGE_OFFLOAD_REQUIRED', ['image_offload_required', '模型请求需要减少图片负载。']],
])
const other = new Set(['UNKNOWN', 'PI_AI_ERROR', 'TOOL_ERROR', 'INTERNAL_ERROR'])
function own(object, key) {
  try { return Object.getOwnPropertyDescriptor(object, key)?.value } catch { return undefined }
}

export function classify(error) {
  const raw = own(error, 'code')
  const code = rules.has(raw) || other.has(raw) ? raw : null
  const number = own(error, 'status')
  const status = Number.isInteger(number) && number >= 400 && number <= 599 ? number : null
  const value = own(error, 'message')
  const text = typeof value === 'string' ? value.slice(0, 4096).trim().replace(/\s+/g, ' ').toLowerCase() : ''
  function result([category, message, source = 'unknown'], stage = 'model_request') {
    return { stage, error_code: code, category, http_status: status, message, retryable: 'unknown', source }
  }
  if (code === 'TOOL_ERROR') return result(['tool_execution_failed', '工具执行失败。', 'tool'], 'tool_execution')
  if (code === 'INTERNAL_ERROR') return result(['internal_error', '子 Agent 执行过程中发生内部错误。', 'internal'], 'internal')
  if (code === 'MODEL_UNAVAILABLE') return result(rules.get(code), 'unknown')
  if (code === 'SERVER' && status === 503) return result(['service_unavailable', '模型服务暂时不可用。', 'provider'])
  if (rules.has(code) && code !== 'INVALID_REQUEST') return result(rules.get(code))
  if (status === 503) return result(['service_unavailable', '模型服务暂时不可用。', 'provider'])
  if (status >= 500) return result(rules.get('SERVER'))
  if (status === 401 || status === 403) return result(rules.get('AUTH'))
  // Narrow, anchored signals only. Never parse embedded request bodies or infer
  // status from wording. A structured error code wins over quoted error prose.
  if (/^(?:insufficient_quota|quota exceeded|you exceeded your current quota)\b/.test(text)) return result(rules.get('QUOTA'))
  if (status === 429) return result(rules.get('RATE_LIMIT'))
  if (/^(?:400 )?invalid prompt: your prompt was flagged as potentially violating our usage policy\./.test(text)) {
    return result(['provider_policy_rejection', '服务商拒绝了本次请求，提示词被标记为可能违反使用政策。', 'provider'])
  }
  if (/^(?:400 )?(?:context length exceeded|maximum context length|context window exceeded|this model's maximum context length)\b/.test(text)) return result(rules.get('CONTEXT_WINDOW_EXCEEDED'))
  if (/^(?:400 )?(?:invalid (?:model|parameter)|unsupported (?:model|parameter)|unknown model)\b/.test(text)) return result(['invalid_model_or_parameter', '模型或请求参数无效或不受支持。'])
  if (code === 'INVALID_REQUEST') return result(rules.get(code))
  if (/^(?:request timed out|etimedout)\b/.test(text)) return result(rules.get('TIMEOUT'))
  if (/^(?:econnreset|econnrefused|socket hang up|fetch failed)\b/.test(text)) return result(rules.get('TRANSPORT'))
  return result(['unknown', '子 Agent 执行失败，未获得可安全识别的错误详情。'], 'unknown')
}
