import { workspaceEmailUrl } from '@orbit/shared/utils';
import { expect, test } from '@playwright/test';
import { BASE } from './base-url.ts';

test('email links retain the issue through sign-in and workspace switching', async ({ page }) => {
  const destination = '/issue/ENG-1';
  const link = workspaceEmailUrl(BASE, 'org_orbit_demo', destination);
  await page.goto(link);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByTestId('dev-sign-in-alex@orbit.example').click();
  await expect(
    page
      .getByRole('button', { name: 'Switch workspace' })
      .or(page.getByTestId('workspace-switcher'))
      .first(),
  ).toBeVisible();
  if (new URL(page.url()).pathname.startsWith('/open/')) {
    await page.getByRole('button', { name: 'Switch workspace' }).click();
  }
  await expect(page).toHaveURL(BASE + destination);
  await expect(page.getByTestId('workspace-switcher')).toContainText('Orbit Demo');
  await page.goto(`${BASE}/workspaces/new`);
  await page.getByLabel('Workspace name').fill(`Email review ${Date.now()}`);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.waitForURL(/\/team\/.+\/board/);
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Open Orbit Demo' })).toBeVisible();
  await page.getByRole('button', { name: 'Switch workspace' }).click();
  await expect(page).toHaveURL(BASE + destination);
  await expect(page.getByTestId('workspace-switcher')).toContainText('Orbit Demo');
  const insights = '/sprints?sprint=12&tab=insights';
  const chart = page.getByRole('application', { name: 'Sprint burn down' });
  await page.goto(workspaceEmailUrl(BASE, 'org_orbit_demo', `${insights}&measure=points`));
  await expect(chart).toContainText('Remaining points');
  await page.goto(BASE + insights);
  await expect(chart).toContainText('Remaining issues');

  await page.goto(workspaceEmailUrl(BASE, 'missing-workspace', destination));
  await expect(page.getByTestId('not-found')).toBeVisible();
  await expect(page).not.toHaveURL(BASE + destination);
});
