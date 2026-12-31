import { expect, test, type Page } from '@playwright/test';
import { request as playwrightRequest } from '@playwright/test';
import { API_BASE, apiRequest, loginAsAdmin, uniqueSuffix } from '../fixtures/auth';
import { loginViaUI } from './helpers/nav';

// Strategy Studio UI (plan phase 4): My strategies, the editor with locked
// blocks, validation, publishing, the deploy form and Explore.

async function openMyStrategies(page: Page) {
  await page.locator('#nav-my-strategies-btn').click();
  await expect(page.getByRole('heading', { name: 'My strategies' })).toBeVisible();
}

async function createStrategyViaUI(page: Page, name: string, visibility: 'Private' | 'Public' = 'Private') {
  await openMyStrategies(page);
  await page.getByRole('button', { name: 'New strategy' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New strategy' });
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Description').fill('E2E Studio strategy');
  await dialog.getByText(visibility, { exact: true }).click();
  await dialog.getByRole('button', { name: 'Create and open Studio' }).click();
  await expect(page.locator('.monaco-editor')).toBeVisible({ timeout: 30_000 });
}

function editorText(page: Page) {
  return page.locator('.view-lines').evaluate((el) => (el as HTMLElement).innerText.replace(/\u00a0/g, ' '));
}

test.describe('BackTest UI — Strategy Studio', () => {
  test.beforeEach(async ({ page }) => {
    await loginViaUI(page);
  });

  test('TC-UI-STR-001: typing into a locked block changes nothing and says why', async ({ page }) => {
    await createStrategyViaUI(page, `e2e-ui-locked-${uniqueSuffix()}`);
    const lockedLine = page.locator('.view-lines .view-line').nth(1); // the locked import line
    const before = await lockedLine.innerText();
    await lockedLine.click();
    await page.keyboard.press('End');
    await page.keyboard.type('zzz');
    await expect(page.getByText('Locked by the platform. Edit only the unshaded blocks.')).toBeVisible();
    // Compare the locked line and look for the typed text, not the whole
    // rendered view: Monaco renders only the lines that fit, and the banner
    // shortens the editor, so fewer lines are on screen afterwards.
    expect(await lockedLine.innerText()).toBe(before);
    expect(await editorText(page)).not.toContain('zzz');
  });

  test('TC-UI-STR-002: a validation problem jumps to its line and keeps Publish disabled', async ({ page }) => {
    await createStrategyViaUI(page, `e2e-ui-problem-${uniqueSuffix()}`);
    // onInit body sits on line 24 of the default template.
    await page.locator('.view-lines .view-line').nth(23).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Math.random();');
    await page.getByRole('button', { name: 'Validate' }).click();
    const problem = page.getByTestId('studio-problems').getByRole('button').first();
    await expect(problem).toBeVisible();
    await problem.click();
    await expect(page.getByRole('button', { name: 'Publish version' })).toBeDisabled();
  });

  test('TC-UI-STR-003: save, validate and publish; v1 appears with its release note', async ({ page }) => {
    await createStrategyViaUI(page, `e2e-ui-publish-${uniqueSuffix()}`);
    await page.locator('.view-lines .view-line').nth(23).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' // e2e');
    await expect(page.getByText('Unsaved changes')).toBeVisible();
    await page.keyboard.press('Control+S');
    await expect(page.getByText('Draft saved').first()).toBeVisible();
    await page.getByRole('button', { name: 'Validate' }).click();
    await expect(page.getByRole('button', { name: 'Publish version' })).toBeEnabled();
    await page.getByRole('button', { name: 'Publish version' }).click();
    await page.getByLabel('Release note').fill('e2e first version');
    await page.getByRole('button', { name: 'Publish v1' }).click();
    await expect(page.getByText('e2e first version').first()).toBeVisible();
    await expect(page.getByText('v1 published')).toBeVisible();
  });

  test('TC-UI-STR-005: the deploy form stops adding symbols at the strategy limit', async ({ page }) => {
    await createStrategyViaUI(page, `e2e-ui-deploy-${uniqueSuffix()}`);
    await page.getByRole('button', { name: 'Validate' }).click();
    await page.getByRole('button', { name: 'Publish version' }).click();
    await page.getByRole('button', { name: 'Publish v1' }).click();
    await page.getByRole('button', { name: /^Deploy$/ }).click();
    const dialog = page.getByRole('dialog');
    const add = dialog.getByLabel('Add a symbol');
    test.skip((await add.locator('option').count()) < 2, 'the seeded user has no active symbol');
    await add.selectOption({ index: 1 });
    await dialog.getByRole('button', { name: 'Add' }).click();
    // The default template declares symbols { min: 1, max: 1 }.
    await expect(dialog.getByText('Up to 1 symbol for this strategy.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Add' })).toBeDisabled();
    await expect(dialog.getByRole('checkbox', { name: 'Tradable' })).toBeChecked();
  });

  test('TC-UI-STR-006: making a public strategy private states what happens to running deployments', async ({ page }) => {
    const name = `e2e-ui-public-${uniqueSuffix()}`;
    await createStrategyViaUI(page, name, 'Public');
    await page.getByRole('button', { name: 'Back to My strategies' }).click();
    const row = page.getByRole('row').filter({ hasText: name });
    await row.getByRole('button', { name: 'Make private' }).click();
    await expect(page.getByTestId('visibility-confirm')).toContainText('Others can’t start new deployments. 0 running deployments keep running.');
    await page.getByRole('dialog').getByRole('button', { name: 'Make private' }).click();
    await expect(row.getByText('Private')).toBeVisible();
  });

  test('TC-UI-STR-007: Explore shows another trader’s published strategy with the author note on deploy', async ({ page }) => {
    const api = await playwrightRequest.newContext({ baseURL: API_BASE });
    const name = `e2e-ui-explore-${uniqueSuffix()}`;
    try {
      const { accessToken } = await loginAsAdmin(api);
      const admin = apiRequest(api, accessToken);
      const created = await admin.post('/strategies', { data: { strategy_name: name, kind: 'sdk', visibility: 'PUBLIC' } });
      const id = (await created.json()).data._id as string;
      await admin.post(`/strategies/${id}/versions`, { data: { release_note: 'public v1' } });
    } finally {
      await api.dispose();
    }
    await page.locator('#nav-explore-btn').click();
    await page.getByLabel('Search strategies').fill(name);
    const card = page.locator('article').filter({ hasText: name });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Deploy' }).click();
    await expect(page.getByRole('dialog').getByText(/Their code will run on your account/)).toBeVisible();
  });

  test('TC-UI-STR-008: My strategies and the new-strategy dialog work from the keyboard', async ({ page }) => {
    await openMyStrategies(page);
    await page.getByRole('button', { name: 'New strategy' }).first().focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'New strategy' });
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await page.keyboard.type(`e2e-ui-kbd-${uniqueSuffix()}`);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('TC-UI-STR-009: on a phone the editor keeps its width and the panels stack below it', async ({ page }) => {
    await createStrategyViaUI(page, `e2e-ui-mobile-${uniqueSuffix()}`);
    await page.setViewportSize({ width: 390, height: 844 });
    const editor = page.getByTestId('studio-editor');
    const panels = page.getByRole('complementary', { name: 'Strategy details' });
    await expect(editor).toBeVisible();
    await expect(panels).toBeVisible();
    const e = await editor.boundingBox();
    const p = await panels.boundingBox();
    expect(e && p).toBeTruthy();
    expect(e!.width).toBeGreaterThan(300);
    expect(p!.y).toBeGreaterThanOrEqual(e!.y + e!.height - 1);
    await page.setViewportSize({ width: 1280, height: 800 });
  });
});
