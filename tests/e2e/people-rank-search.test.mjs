import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

test(
  'people rankings use server search and account matches are selectable suggestions',
  { timeout: 120000 },
  async () => {
    const app = await application();
    let browser;
    try {
      await seed(app);
      const now = Date.now();
      const duplicateId = (
        await app.db.call('ingest', {
          source: 'twitch',
          accountId: 'test-channel',
          externalId: 'same-name-extra-message',
          type: 'chat.message',
          actor: { externalId: '999', displayName: 'Тестовый зритель' },
          occurredAtMs: now - 30_000,
          receivedAtMs: now,
          sourceTime: new Date(now - 30_000).toISOString(),
          timeQuality: 'provider',
          transport: 'eventsub',
          payload: { text: 'Повторяющееся имя', originChannelId: 'test-channel' },
        })
      ).personId;
      const matchingPeople = await app.db.call('persons', 'Тестовый зритель', false, 0);
      const selectedId = matchingPeople.find((person) => person.id !== duplicateId)?.id;
      assert.ok(selectedId);

      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await goto(page, app.bootstrap());
      await navigate(page, 'Люди');

      await page.getByRole('tab', { name: 'Чаттеры', exact: true }).click();
      const ranked = page.waitForResponse((response) => {
        if (!response.url().includes('/api/v1/persons/page?')) return false;
        const query = new URL(response.url()).searchParams;
        return query.get('by') === 'messages' && query.get('search') === 'никого-нет';
      });
      let failSearch = true;
      await page.route('**/api/v1/persons/page?*', (route) => {
        if (failSearch && new URL(route.request().url()).searchParams.get('search') === 'никого-нет')
          return route.fulfill({ status: 503, json: { error: 'SEARCH_UNAVAILABLE' } });
        return route.continue();
      });
      await page.getByLabel('Поиск человека').fill('никого-нет');
      const rankedResponse = await ranked;
      assert.equal(rankedResponse.status(), 503);
      await page.getByRole('alert').filter({ hasText: 'SEARCH_UNAVAILABLE' }).waitFor();
      assert.equal(
        await page.getByText('Никого не найдено', { exact: true }).count(),
        0,
        'an unavailable search is not zero matches',
      );
      failSearch = false;
      await page.getByRole('button', { name: 'Повторить загрузку списка' }).click();
      const rankQuery = new URL(rankedResponse.url()).searchParams;
      assert.equal(rankQuery.get('search'), 'никого-нет');
      assert.equal(rankQuery.get('offset'), '0');
      await page.getByText('Никого не найдено', { exact: true }).waitFor();
      assert.equal(await page.locator('.person-row').count(), 0);
      await page.unroute('**/api/v1/persons/page?*');

      await page.getByLabel('Поиск человека').fill('');
      await page.locator(`.person-row[data-person-id="${selectedId}"]`).click();
      const classification = page.getByRole('radiogroup', { name: 'Тип участника' });
      await classification.waitFor();
      const classificationTargets = await classification.getByRole('radio').evaluateAll((buttons) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect();
          return { width: box.width, height: box.height };
        }),
      );
      assert.equal(classificationTargets.length, 3);
      assert.ok(classificationTargets.every(({ width, height }) => width >= 44 && height >= 44));
      await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
      const suggestion = page.locator('.possible-match').filter({ hasText: 'Тестовый зритель' });
      await suggestion.waitFor();
      await suggestion.getByRole('button', { name: 'Выбрать', exact: true }).click();
      assert.equal(await page.getByLabel('Целевой человек').inputValue(), duplicateId);
      assert.equal((await app.db.call('persons', 'Тестовый зритель', false, 0)).length, 2);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
