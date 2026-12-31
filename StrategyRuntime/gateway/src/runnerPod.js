// The pod spec for one deployment's runner. Everything that keeps user
// code contained at the Kubernetes level is here, in one place, and is
// covered by TC-RUN-014.
export const RUNNER_NAMESPACE = 'strategy-runners';

export function runnerName(deploymentId) {
  if (!/^[a-f0-9]{24}$/.test(deploymentId)) throw new Error('deployment id must be an ObjectId');
  return `runner-${deploymentId}`;
}

/**
 * @param opts { deploymentId, image, memoryMb, callbackMs, stateKb, runtimeClass }
 * The token secret (same name as the pod) holds RUNNER_TOKEN.
 */
export function runnerPodSpec({ deploymentId, image, memoryMb, callbackMs, stateKb, runtimeClass }) {
  const name = runnerName(deploymentId);
  // Isolate heap cap plus room for Node itself.
  const containerMemoryMb = memoryMb + 96;
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name,
      namespace: RUNNER_NAMESPACE,
      labels: {
        app: 'strategy-runner',
        'app.kubernetes.io/part-of': 'moneymaker',
        'moneymaker.io/deployment-id': deploymentId,
      },
    },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      restartPolicy: 'Never',
      terminationGracePeriodSeconds: 5,
      dnsPolicy: 'None',
      dnsConfig: { nameservers: ['127.0.0.1'] },
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      tolerations: [{ key: 'moneymaker.io/strategy-sandbox', operator: 'Equal', value: 'true', effect: 'NoSchedule' }],
      containers: [{
        name: 'runner',
        image,
        imagePullPolicy: 'IfNotPresent',
        ports: [{ containerPort: 8080, name: 'http' }],
        env: [
          { name: 'DEPLOYMENT_ID', value: deploymentId },
          { name: 'MEMORY_MB', value: String(memoryMb) },
          { name: 'CALLBACK_MS', value: String(callbackMs) },
          { name: 'STATE_KB', value: String(stateKb) },
          { name: 'NODE_OPTIONS', value: '--max-old-space-size=64' },
          { name: 'RUNNER_TOKEN', valueFrom: { secretKeyRef: { name, key: 'RUNNER_TOKEN' } } },
        ],
        resources: {
          requests: { cpu: '50m', memory: `${containerMemoryMb}Mi` },
          limits: { cpu: '500m', memory: `${containerMemoryMb}Mi`, 'ephemeral-storage': '64Mi' },
        },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          privileged: false,
          capabilities: { drop: ['ALL'] },
        },
        readinessProbe: {
          exec: { command: ['node', '-e', "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"] },
          periodSeconds: 5,
          timeoutSeconds: 3,
        },
      }],
    },
  };
  if (runtimeClass) pod.spec.runtimeClassName = runtimeClass;
  return pod;
}
