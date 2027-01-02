import { expect, test } from '@playwright/test';
import { signIn } from './helpers.js';

test.describe('D4/D5 agents and teams API from sign-in', () => {
  test('guidance preview and team rejection after UI sign-in', async ({ page }) => {
    await signIn(page);
    const probe = await page.request.get('/api/v1/session');
    const csrf = ((await probe.json()) as { csrfToken: string }).csrfToken;
    const guidance = await page.request.post('/api/v1/agents-teams/guidance/preview', {
      data: { template: 'Review {{card.title}}', card: { title: 'Card A' } },
      headers: { 'x-csrf-token': csrf },
    });
    expect(guidance.ok()).toBeTruthy();
    expect(((await guidance.json()) as { text: string }).text).toContain('Card A');
    const team = await page.request.post('/api/v1/agents-teams/team/preview', {
      data: { mode: 'independent-review', reviewer: null },
      headers: { 'x-csrf-token': csrf },
    });
    expect(team.ok()).toBeFalsy();
  });
});
