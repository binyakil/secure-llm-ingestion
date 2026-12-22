'use strict';

// Diagnostics contain only fixed codes and bounded numeric counters. Never copy
// messages, bodies, headers, request identifiers, credentials or exception stacks.
function usageOf(response) {
  const u = response?.usage ?? response?.body?.usage ?? response?.response?.usage ?? response?.error?.response?.data?.usage ?? {};
  const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1e12 ? x : null;
  return {
    input_tokens: count(u.input_tokens ?? u.prompt_tokens),
    output_tokens: count(u.output_tokens ?? u.completion_tokens),
    total_tokens: count(u.total_tokens),
    cached_input_tokens: count(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cached_input_tokens),
    reasoning_output_tokens: count(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_output_tokens),
  };
}

function inspectErrorText(text) {
  const truncated = text.length > 32768;
  // Separate scan-only windows: never join them into fictional JSON or retain
  // provider text in diagnostics. Omitted content must block retry decisions.
  const parts = truncated ? [text.slice(0,16384),text.slice(-16384)] : [text];
  const codes = new Set();
  for (const part of parts) {
    for (const match of part.matchAll(/("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*")/gu)) {
      try {
        const key = JSON.parse(match[1]), value = JSON.parse(match[2]);
        if (['code','type'].includes(key) && ['credit_balance_exhausted','organization_spend_limit_exceeded','project_spend_limit_exceeded',
          'insufficient_quota','organization_usage_limit_exceeded'].includes(value)) codes.add(value);
      } catch {} // A cut/malformed token cannot authorize a retry.
    }
  }
  return { truncated, codes:[...codes],
    credit:parts.some(s => /(?:credit balance|prepaid credits?).*(?:exhausted|depleted|zero)|run out of credits/i.test(s)),
    quota:parts.some(s => /exceeded.*(?:current|billing|monthly) quota|insufficient[_ ]quota/i.test(s)),
    limit:parts.some(s => /too many requests|rate limit/i.test(s)) };
}

function providerEnvelopes(response) {
  const pending = [response], nodes = [], seen = new Set(), inspections = [];
  while (pending.length && nodes.length < 32) {
    let item = pending.shift();
    if (typeof item === 'string') {
      const inspection = inspectErrorText(item); inspections.push(inspection);
      if (inspection.truncated) continue;
      try { item = JSON.parse(item); } catch { continue; }
    }
    if (!item || typeof item !== 'object' || Array.isArray(item) || seen.has(item)) continue;
    seen.add(item); nodes.push(item);
    if (typeof item.message === 'string') inspections.push(inspectErrorText(item.message));
    for (const key of ['error','cause','response','body','data']) if (item[key] !== undefined) pending.push(item[key]);
  }
  return { nodes, inspections, truncated: pending.length > 0 || inspections.some(i => i.truncated) };
}

function retryAfter(response, now) {
  const delays = [];
  for (const item of providerEnvelopes(response).nodes) {
    for (const [key, raw] of Object.entries(item.headers ?? {})) {
      const name = key.toLowerCase();
      if (!['retry-after','retry-after-ms'].includes(name)) continue;
      const value = typeof raw === 'string' ? raw.trim() : raw;
      let delay = null;
      if (typeof value === 'number' && value >= 0 || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) {
        delay = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Number(value) * (name === 'retry-after-ms' ? 1 : 1000)));
      } else if (name === 'retry-after' && typeof value === 'string') {
        const date = Date.parse(value);
        if (Number.isFinite(date)) delay = Math.max(0, date - now);
      }
      if (Number.isFinite(delay)) delays.push(delay);
    }
  }
  // Empty/invalid outer maps must not hide a longer valid nested delay.
  return delays.length ? Math.max(...delays) : null;
}

function classify(response, now = Date.now()) {
  const { nodes, inspections, truncated } = providerEnvelopes(response);
  const number = nodes.flatMap(e => [e.statusCode,e.status_code,e.httpCode,e.status]).find(n => /^\d{3}$/.test(String(n)) && Number(n) >= 100 && Number(n) <= 599);
  const status = number === undefined ? null : Number(number);
  const error = nodes.some(e => e.error || e.status === 'failed');
  const code = [...nodes.flatMap(e => [e.code,e.type]).filter(x => typeof x === 'string'), ...inspections.flatMap(i => i.codes)];
  let kind = 'none', fixed = '';
  if (code.includes('credit_balance_exhausted') || inspections.some(i => i.credit)) {
    kind = 'credit'; fixed = 'PROVIDER_CREDIT_EXHAUSTED';
  } else if (code.some(c => ['organization_spend_limit_exceeded', 'project_spend_limit_exceeded'].includes(c))) {
    kind = 'spend'; fixed = 'PROVIDER_SPEND_LIMIT';
  } else if (code.some(c => ['insufficient_quota', 'organization_usage_limit_exceeded'].includes(c)) || inspections.some(i => i.quota)) {
    kind = 'quota'; fixed = 'PROVIDER_QUOTA_EXHAUSTED';
  } else if (truncated) { kind = 'unknown'; fixed = 'PROVIDER_REQUEST_FAILED';
  } else if (code.some(c => ['rate_limit_exceeded', 'rate_limit_error', 'slow_down'].includes(c))) {
    kind = 'throttle'; fixed = 'PROVIDER_THROTTLED';
  } else if (status === 429 || inspections.some(i => i.limit)) {
    // n8n sometimes drops the detailed provider code. A generic 429 cannot
    // distinguish throttling from exhausted credit: stop rather than guess.
    kind = 'unknown_limit'; fixed = 'PROVIDER_LIMIT_UNKNOWN';
  } else if (status === 401 || code.includes('invalid_api_key')) { kind = 'auth'; fixed = 'PROVIDER_AUTH_FAILED';
  } else if (status === 403) { kind = 'permission'; fixed = 'PROVIDER_ACCESS_DENIED';
  } else if ([500, 502, 503, 504].includes(status)) { kind = 'unavailable'; fixed = 'PROVIDER_UNAVAILABLE';
  } else if (code.some(c => ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ECONNREFUSED'].includes(c))) { kind = 'transport'; fixed = 'PROVIDER_TRANSPORT';
  } else if (error || status >= 400 || response?.status === 'failed') { kind = 'unknown'; fixed = 'PROVIDER_REQUEST_FAILED'; }
  const retryable = ['throttle', 'unavailable', 'transport'].includes(kind);
  return { kind, code: fixed, http_status: status, retryable, stop_batch: kind !== 'none' && !retryable,
    retry_after_ms: retryAfter(response, now), usage: usageOf(response) };
}

function retryPlan(failure, attempts, now, { maxRetries = 2, deadline = now + 60000, jitter = Math.random() } = {}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1 || !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 2 ||
      !Number.isFinite(now) || !Number.isFinite(deadline) || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new Error('INVALID_PROVIDER_RETRY');
  if (!failure.retryable || attempts > maxRetries) return { retry: false, delay_ms: 0 };
  const backoff = Math.ceil(Math.min(60000, 1000 * 2 ** (attempts - 1)) * (0.5 + jitter));
  const delay = Math.max(backoff, failure.retry_after_ms ?? 0);
  // Never shorten Retry-After to fit our deadline.
  return Number.isFinite(delay) && now + delay < deadline ? { retry: true, delay_ms: delay } : { retry: false, delay_ms: 0 };
}

function note(previous, response, now, attempts, options = {}) {
  const last = classify(response, now), history = stateOf(previous)?.history ?? [];
  const retry = last.code ? retryPlan(last, attempts, now, options) : { retry: false, delay_ms: 0 };
  return JSON.stringify({ history: [...history, last].slice(-3), last,
    blocked: !!last.code && !retry.retry, retry_at: retry.retry ? now + retry.delay_ms : null });
}

function stateOf(value) {
  if (!value) return null;
  if (typeof value !== 'string' || value.length > 12000) throw new Error('INVALID_PROVIDER_STATE');
  let state; try { state = JSON.parse(value); } catch { throw new Error('INVALID_PROVIDER_STATE'); }
  const codes = ['', 'PROVIDER_CREDIT_EXHAUSTED', 'PROVIDER_SPEND_LIMIT', 'PROVIDER_QUOTA_EXHAUSTED', 'PROVIDER_THROTTLED',
    'PROVIDER_LIMIT_UNKNOWN', 'PROVIDER_AUTH_FAILED', 'PROVIDER_ACCESS_DENIED', 'PROVIDER_UNAVAILABLE', 'PROVIDER_TRANSPORT', 'PROVIDER_REQUEST_FAILED'];
  if (!state || !Array.isArray(state.history) || !state.history.length || state.history.length > 3 ||
      typeof state.blocked !== 'boolean' || state.retry_at !== null && (!Number.isSafeInteger(state.retry_at) || state.retry_at < 0) ||
      !codes.includes(state.last?.code) || state.history.some(n => !codes.includes(n?.code))) throw new Error('INVALID_PROVIDER_STATE');
  // Rebuild safe telemetry even when a table administrator has edited the JSON.
  const clean = item => ({ code: item.code, kind: ['none','credit','spend','quota','throttle','unknown_limit','auth','permission','unavailable','transport','unknown'].includes(item.kind) ? item.kind : 'unknown',
    http_status: Number.isInteger(item.http_status) && item.http_status >= 100 && item.http_status <= 599 ? item.http_status : null,
    retryable: ['PROVIDER_THROTTLED','PROVIDER_UNAVAILABLE','PROVIDER_TRANSPORT'].includes(item.code),
    stop_batch: !!item.code && !['PROVIDER_THROTTLED','PROVIDER_UNAVAILABLE','PROVIDER_TRANSPORT'].includes(item.code),
    retry_after_ms: Number.isSafeInteger(item.retry_after_ms) && item.retry_after_ms >= 0 ? item.retry_after_ms : null,
    usage: usageOf({ usage: item.usage }) });
  const last = clean(state.last);
  if (!last.code && (state.blocked || state.retry_at !== null) || last.code && !last.retryable && (!state.blocked || state.retry_at !== null) ||
      last.retryable && (state.blocked ? state.retry_at !== null : state.retry_at === null)) throw new Error('INVALID_PROVIDER_STATE');
  return { history: state.history.map(clean), last, blocked: state.blocked, retry_at: state.retry_at };
}

function blockOf(rows, now = Date.now()) {
  for (const row of rows) {
    const state = stateOf(row.provider_json);
    if (state && (state.blocked || state.retry_at > now)) return { has_work: false, provider_blocked: true,
      status: state.blocked ? 'provider_paused' : 'provider_wait', error_code: state.last.code, retry_at: state.retry_at };
  }
  return null;
}

function telemetry(value) {
  const state = stateOf(value);
  return state ? { provider_code: state.last.code, usage: state.last.usage, retry_at: state.retry_at, provider_blocked: state.blocked } : {};
}

module.exports = { usageOf, inspectErrorText, providerEnvelopes, retryAfter, classify, retryPlan, note, stateOf, blockOf, telemetry };
