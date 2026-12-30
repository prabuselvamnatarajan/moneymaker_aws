import { expect } from '@playwright/test';
import { apiRequest, createUserB, loginAsAdmin, loginAsUser, uniqueSuffix } from '../fixtures/auth';
import { expectStatus, jsonBody, test } from '../fixtures/test-helpers';

// Strategy Studio API: drafts, validation, publishing and who may read code.

type Template = { defaults: Record<string, string>; locked: string[]; sdk_types: string };

async function createSdkStrategy(request: Parameters<typeof apiRequest>[0], token: string, extra: Record<string, unknown> = {}) {
  const res = await apiRequest(request, token).post('/strategies', {
    data: { strategy_name: `e2e-sdk-${uniqueSuffix()}`, kind: 'sdk', ...extra },
  });
  await expectStatus(res, 201);
  return (await jsonBody<{ data: { _id: string } }>(res)).data;
}

test.describe('Strategy Studio', () => {
  test('TC-CODE-E2E-001: draft, validate and publish a strategy; versions are numbered', async ({ request }) => {
    const { accessToken } = await loginAsUser(request);
    const api = apiRequest(request, accessToken);
    const strategy = await createSdkStrategy(request, accessToken);

    const tpl = await jsonBody<{ data: Template }>(await api.get('/strategies/sdk/template'));
    expect(tpl.data.sdk_types).toContain('interface Ctx');

    const draft = await jsonBody<{ data: { regions: Record<string, string> } }>(await api.get(`/strategies/${strategy._id}/draft`));
    expect(draft.data.regions).toEqual(tpl.data.defaults);

    const valid = await jsonBody<{ data: { ok: boolean; requirements: { timeframes: string[] }; compiled_js?: string } }>(
      await api.post(`/strategies/${strategy._id}/validate`, { data: {} }),
    );
    expect(valid.data.ok).toBe(true);
    expect(valid.data.requirements.timeframes).toEqual(['5m']);
    expect(valid.data.compiled_js).toBeUndefined();

    const v1 = await api.post(`/strategies/${strategy._id}/versions`, { data: { release_note: 'first' } });
    await expectStatus(v1, 201);
    expect((await jsonBody<{ data: { version: number } }>(v1)).data.version).toBe(1);
    const v2 = await api.post(`/strategies/${strategy._id}/versions`, { data: {} });
    expect((await jsonBody<{ data: { version: number } }>(v2)).data.version).toBe(2);

    const list = await jsonBody<{ data: Array<{ version: number; regions?: unknown }> }>(await api.get(`/strategies/${strategy._id}/versions`));
    expect(list.data.map((v) => v.version)).toEqual([2, 1]);
    expect(list.data[0].regions).toBeUndefined();
  });

  test('TC-CODE-E2E-002: unsafe code is rejected and cannot be published', async ({ request }) => {
    const { accessToken } = await loginAsUser(request);
    const api = apiRequest(request, accessToken);
    const strategy = await createSdkStrategy(request, accessToken);
    const tpl = await jsonBody<{ data: Template }>(await api.get('/strategies/sdk/template'));
    const regions = { ...tpl.data.defaults, onInit: "    const p = (ctx as any).constructor.constructor('return process')();" };

    await expectStatus(await api.put(`/strategies/${strategy._id}/draft`, { data: { regions } }), 200);
    const res = await jsonBody<{ data: { ok: boolean; errors: Array<{ rule: string; region: string }> } }>(
      await api.post(`/strategies/${strategy._id}/validate`, { data: {} }),
    );
    expect(res.data.ok).toBe(false);
    expect(res.data.errors.some((e) => e.rule === 'banned-name' && e.region === 'onInit')).toBe(true);

    const pub = await api.post(`/strategies/${strategy._id}/versions`, { data: {} });
    await expectStatus(pub, 422);

    const locked = await api.put(`/strategies/${strategy._id}/draft`, { data: { regions: { locked: 'x' } } });
    await expectStatus(locked, 400);
  });

  test('TC-CODE-E2E-003: other users and admins cannot read private code; shared PUBLIC code is readable', async ({ request }) => {
    const admin = await loginAsAdmin(request);
    const owner = await loginAsUser(request);
    const other = await createUserB(request, admin.accessToken);
    const strategy = await createSdkStrategy(request, owner.accessToken);
    const ownerApi = apiRequest(request, owner.accessToken);
    await expectStatus(await ownerApi.post(`/strategies/${strategy._id}/versions`, { data: {} }), 201);

    const otherApi = apiRequest(request, other.tokens.accessToken);
    const adminApi = apiRequest(request, admin.accessToken);
    await expectStatus(await otherApi.get(`/strategies/${strategy._id}/draft`), 404);
    await expectStatus(await otherApi.get(`/strategies/${strategy._id}/versions/1/source`), 404);
    await expectStatus(await adminApi.get(`/strategies/${strategy._id}/draft`), 404);
    await expectStatus(await adminApi.get(`/strategies/${strategy._id}/versions/1/source`), 404);

    await expectStatus(await ownerApi.patch(`/strategies/${strategy._id}`, { data: { visibility: 'PUBLIC' } }), 200);
    await expectStatus(await otherApi.get(`/strategies/${strategy._id}/versions`), 200);
    await expectStatus(await otherApi.get(`/strategies/${strategy._id}/versions/1/source`), 404);

    await expectStatus(await ownerApi.patch(`/strategies/${strategy._id}`, { data: { share_source: true } }), 200);
    const src = await otherApi.get(`/strategies/${strategy._id}/versions/1/source`);
    await expectStatus(src, 200);
    expect((await jsonBody<{ data: { regions: Record<string, string> } }>(src)).data.regions.onCandleClose).toBeTruthy();
    // Readers still cannot touch the draft.
    await expectStatus(await otherApi.put(`/strategies/${strategy._id}/draft`, { data: { regions: {} } }), 404);
  });
});
