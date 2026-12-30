import { randomBytes } from 'node:crypto';
import { RUNNER_NAMESPACE, runnerName, runnerPodSpec } from '../runnerPod.js';

/**
 * Creates and removes one runner pod (and its token secret) per deployment.
 * The token is random per pod and known only to the gateway and that pod.
 * In prod RUNNER_REQUIRE_SANDBOX=true refuses to start a runner without the
 * Nitro Sandbox runtime class, so user code never runs on a shared kernel.
 */
export function createRunnerController({ kube, image, runtimeClass = '', requireSandbox = false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), readyTimeoutMs = 90_000 }) {
  if (requireSandbox && !runtimeClass) throw new Error('RUNNER_REQUIRE_SANDBOX is set but RUNNER_RUNTIME_CLASS is empty');
  const ns = RUNNER_NAMESPACE;

  async function remove(deploymentId) {
    const name = runnerName(deploymentId);
    await kube('DELETE', `/api/v1/namespaces/${ns}/pods/${name}?gracePeriodSeconds=0`);
    await kube('DELETE', `/api/v1/namespaces/${ns}/secrets/${name}`);
  }

  async function waitReady(name) {
    const until = Date.now() + readyTimeoutMs;
    while (Date.now() < until) {
      const res = await kube('GET', `/api/v1/namespaces/${ns}/pods/${name}`);
      const pod = res.data;
      const phase = pod?.status?.phase;
      if (phase === 'Failed' || phase === 'Succeeded') throw new Error(`runner pod ended (${phase})`);
      const ready = (pod?.status?.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True');
      if (ready && pod.status.podIP) return pod.status.podIP;
      await sleep(1_000);
    }
    throw new Error('runner pod was not ready in time');
  }

  return {
    /** Starts a fresh runner; any old one for the deployment is removed first. */
    async start(deploymentId, limits) {
      const name = runnerName(deploymentId);
      await remove(deploymentId);
      const token = randomBytes(32).toString('hex');
      const secret = {
        apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
        metadata: { name, namespace: ns, labels: { app: 'strategy-runner', 'moneymaker.io/deployment-id': deploymentId } },
        stringData: { RUNNER_TOKEN: token },
      };
      let res = await kube('POST', `/api/v1/namespaces/${ns}/secrets`, secret);
      if (res.status >= 300) throw new Error(`could not create runner secret (${res.status})`);
      const pod = runnerPodSpec({
        deploymentId, image, runtimeClass,
        memoryMb: limits.memory_mb, callbackMs: limits.callback_ms, stateKb: limits.state_kb,
      });
      res = await kube('POST', `/api/v1/namespaces/${ns}/pods`, pod);
      if (res.status >= 300) throw new Error(`could not create runner pod (${res.status})`);
      const ip = await waitReady(name);
      return { baseUrl: `http://${ip}:8080`, token };
    },
    stop: remove,
  };
}
