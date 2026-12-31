import https from 'node:https';
import { readFileSync } from 'node:fs';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';

/**
 * Minimal in-cluster Kubernetes API client. The gateway's service account
 * may only manage pods and secrets in the strategy-runners namespace.
 */
export function createKubeClient({
  host = process.env.KUBERNETES_SERVICE_HOST,
  port = process.env.KUBERNETES_SERVICE_PORT || '443',
  readToken = () => readFileSync(`${SA}/token`, 'utf8').trim(),
  ca = (() => { try { return readFileSync(`${SA}/ca.crt`); } catch { return undefined; } })(),
} = {}) {
  if (!host) throw new Error('not running in a cluster (KUBERNETES_SERVICE_HOST unset)');
  return function kube(method, path, body) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = https.request({
        host, port, path, method, ca, timeout: 10_000,
        headers: {
          Authorization: `Bearer ${readToken()}`,
          Accept: 'application/json',
          ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch { data = text; }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('timeout', () => req.destroy(new Error('kube API timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
}
