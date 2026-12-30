import { requestJson } from './http.js';

/**
 * Talks to one deployment's runner pod. Both calls carry the pod's own
 * token and deployment id; the runner refuses anything else.
 * A transport failure throws (the session marks the deployment FAILED).
 */
export function createRunnerClient({ baseUrl, token, deploymentId, fetchImpl = fetch, timeoutMs = 5_000 }) {
  const headers = { Authorization: `Bearer ${token}`, 'X-Deployment-Id': deploymentId };
  async function post(path, body, ms) {
    const res = await requestJson(fetchImpl, `${baseUrl}${path}`, { method: 'POST', headers, body, timeoutMs: ms });
    if (res.status === 200 || res.status === 410) return res.data;
    throw new Error(`runner ${path} answered ${res.status}`);
  }
  return {
    load: (compiledJs, compiledHash) => post('/load', { compiled_js: compiledJs, compiled_hash: compiledHash }, 20_000),
    event: (event, state) => post('/event', { event, state }, timeoutMs),
  };
}
