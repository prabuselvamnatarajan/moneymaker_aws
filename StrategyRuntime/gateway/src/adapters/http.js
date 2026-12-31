// Small JSON-over-HTTP helper with a hard timeout. Every outbound call the
// gateway makes goes through it, so none can hang a deployment's queue.
export async function requestJson(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs = 10_000 } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, data };
}
