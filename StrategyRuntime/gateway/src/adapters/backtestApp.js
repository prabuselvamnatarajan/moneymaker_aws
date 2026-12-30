import { requestJson } from './http.js';

/** The gateway-only BackTestApp API (/internal/strategy-gateway). */
export function createBacktestAppClient({ baseUrl, token, fetchImpl = fetch }) {
  if (!token || token.length < 32) throw new Error('STRATEGY_GATEWAY_TOKEN must be at least 32 characters');
  const headers = { Authorization: `Bearer ${token}` };
  async function call(path, opts = {}) {
    const res = await requestJson(fetchImpl, `${baseUrl}/internal/strategy-gateway${path}`, { headers, ...opts });
    if (!res.ok) {
      const err = new Error(`BackTestApp ${path} answered ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.data;
  }
  return {
    listRunning: () => call('/deployments'),
    getRunSpec: (id) => call(`/deployments/${encodeURIComponent(id)}`),
    markFailed: (id, reason, message) => call(`/deployments/${encodeURIComponent(id)}/fail`, { method: 'POST', body: { reason, message } }),
  };
}

/** Session failure reasons, mapped to the ones BackTestApp records. */
export function failReason(reason) {
  const known = new Set(['timeout', 'memory', 'crash', 'state', 'errors', 'hash', 'warmup']);
  return known.has(reason) ? reason : 'runner';
}
