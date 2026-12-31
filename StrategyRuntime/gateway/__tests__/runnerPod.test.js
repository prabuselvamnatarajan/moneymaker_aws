import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runnerPodSpec, runnerName, RUNNER_NAMESPACE } from '../src/runnerPod.js';

const DEP = 'a'.repeat(24);
const spec = (over = {}) => runnerPodSpec({ deploymentId: DEP, image: 'strategy-runner:sha', memoryMb: 64, callbackMs: 50, stateKb: 1024, runtimeClass: 'isolated-sandbox', ...over });

describe('runner pod spec', () => {
  it('TC-RUN-014: runtime class, no SA token, read-only root, non-root, no capabilities, resource limits', () => {
    const p = spec();
    const c = p.spec.containers[0];
    assert.equal(p.metadata.namespace, RUNNER_NAMESPACE);
    assert.equal(p.spec.runtimeClassName, 'isolated-sandbox');
    assert.equal(p.spec.automountServiceAccountToken, false);
    assert.equal(p.spec.enableServiceLinks, false);
    assert.equal(p.spec.hostNetwork, false);
    assert.equal(p.spec.securityContext.runAsNonRoot, true);
    assert.equal(p.spec.securityContext.seccompProfile.type, 'RuntimeDefault');
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    assert.equal(c.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(c.securityContext.capabilities.drop, ['ALL']);
    assert.ok(c.resources.limits.memory && c.resources.limits.cpu);
    assert.equal(p.spec.restartPolicy, 'Never');
    assert.equal(p.spec.volumes, undefined);
    // Only its own token, by reference; no other secret or config reaches the pod.
    const fromSecrets = c.env.filter((e) => e.valueFrom);
    assert.deepEqual(fromSecrets.map((e) => e.valueFrom.secretKeyRef.name), [runnerName(DEP)]);
    assert.ok(!c.env.some((e) => /REDIS|MONGO|KAFKA|PLACEORDER|SECRET|PASSWORD/.test(e.name)));
    assert.equal(p.metadata.labels.app, 'strategy-runner');
  });

  it('TC-RUN-014b: no runtime class when none is configured (local and CI clusters)', () => {
    assert.equal(spec({ runtimeClass: '' }).spec.runtimeClassName, undefined);
  });

  it('TC-RUN-014c: only real deployment ids make pod names', () => {
    assert.throws(() => runnerName('../x'), /ObjectId/);
    assert.equal(runnerName(DEP), `runner-${DEP}`);
  });
});
