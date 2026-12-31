// Strategy runner: one deployment, one isolate, one caller.
//
// The pod has no service account token, no secrets other than its own
// per-deployment token, and a NetworkPolicy that allows only the Strategy
// Gateway in and nothing out. The gateway loads the published code once,
// then sends events one at a time.
import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Sandbox, SandboxFatal } from './sandbox.js';

const MAX_BODY = 8 * 1024 * 1024;

const digest = (v) => createHash('sha256').update(String(v)).digest();

export function createRunnerServer(env = process.env) {
  const token = env.RUNNER_TOKEN || '';
  const deploymentId = env.DEPLOYMENT_ID || '';
  if (token.length < 32) throw new Error('RUNNER_TOKEN must be at least 32 characters');
  if (!/^[a-f0-9]{24}$/.test(deploymentId)) throw new Error('DEPLOYMENT_ID must be a deployment ObjectId');
  const tokenDigest = digest(token);

  const sandbox = new Sandbox({
    memoryMb: Number(env.MEMORY_MB) || 64,
    callbackMs: Number(env.CALLBACK_MS) || 50,
    stateKb: Number(env.STATE_KB) || 1024,
  });
  let busy = false;
  let loaded = false;

  const send = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  };

  const authorised = (req) => {
    const header = req.headers.authorization || '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    return timingSafeEqual(digest(given), tokenDigest) && req.headers['x-deployment-id'] === deploymentId;
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });

  const fatalBody = (err) => ({ fatal: true, reason: err.reason, message: err.message });

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      return send(res, sandbox.dead ? 503 : 200, { loaded, dead: sandbox.dead ? sandbox.dead.reason : null });
    }
    if (req.method !== 'POST' || (req.url !== '/load' && req.url !== '/event')) return send(res, 404, { message: 'not found' });
    if (!authorised(req)) return send(res, 403, { message: 'forbidden' });
    if (sandbox.dead) return send(res, 410, fatalBody(sandbox.dead));
    if (busy) return send(res, 409, { message: 'an event is already running' });
    busy = true;
    try {
      const body = await readJson(req);
      if (req.url === '/load') {
        if (loaded) return send(res, 409, { message: 'already loaded' });
        if (typeof body.compiled_js !== 'string' || typeof body.compiled_hash !== 'string') return send(res, 400, { message: 'compiled_js and compiled_hash are required' });
        await sandbox.load(body.compiled_js, body.compiled_hash);
        loaded = true;
        return send(res, 200, { ok: true });
      }
      if (!loaded) return send(res, 409, { message: 'not loaded' });
      if (!body.event || typeof body.event !== 'object') return send(res, 400, { message: 'event is required' });
      const result = await sandbox.run(body.event, body.state);
      return send(res, 200, { ...result, heap_bytes: sandbox.heapUsedBytes() });
    } catch (err) {
      if (err instanceof SandboxFatal) return send(res, 200, fatalBody(err));
      return send(res, err.status || 500, { message: err.status ? err.message : 'runner error' });
    } finally {
      busy = false;
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return { server, sandbox };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { server } = createRunnerServer();
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, () => console.log(`[runner] deployment ${process.env.DEPLOYMENT_ID} listening on ${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
