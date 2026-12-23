import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';
test('shared person search retains off-page choices and exposes people beyond 500', { timeout: 120000 }, async () => {
  const a = await application();
  let browser;
  try {
    await seed(a);
    for (let i = 0; i < 505; i++) await a.db.call('createPerson', 'ZZ Viewer ' + String(i).padStart(3, '0'));
    const twin1 = await a.db.call('createPerson', 'ZZ Twin'),
      twin2 = await a.db.call('createPerson', 'ZZ Twin');
    await a.db.call('ingest', {
      source: 'twitch',
      accountId: 'fixture-owner',
      externalId: 'twin-message',
      type: 'chat.message',
      actor: { externalId: 'fixture-twin', displayName: 'ZZ Twin' },
      occurredAtMs: Date.now(),
      receivedAtMs: Date.now(),
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'eventsub',
      payload: { text: 'fixture' },
    });
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await goto(page, a.bootstrap());
    await navigate(page, 'Люди');
    await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
    await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    const search = page.getByLabel('Поиск целевого человека'),
      picker = page.getByLabel('Целевой человек');
    await search.fill('ZZ Twin');
    await picker.locator('option').filter({ hasText: 'ZZ Twin' }).nth(2).waitFor({ state: 'attached' });
    const labels = await picker.locator('option').filter({ hasText: 'ZZ Twin' }).allTextContents();
    assert.equal(
      new Set(labels).size,
      3,
      'distinct people must never share an identical option when assigning or merging',
    );
    assert.ok(
      labels.some((label) => label.includes('Twitch')),
      'the known platform helps identify the right person',
    );
    for (const twin of [twin1, twin2]) {
      await picker.selectOption(twin.id);
      const review = page.getByRole('link', { name: 'Проверить выбранную карточку' });
      await review.waitFor();
      const target = new URL(await review.getAttribute('href'), page.url());
      assert.equal(target.searchParams.get('person'), twin.id);
      assert.equal(target.searchParams.get('profile'), 'ruslan');
      assert.equal(
        await review.getAttribute('target'),
        '_blank',
        'checking a card must not discard the assignment form',
      );
    }
    await search.fill('ZZ Viewer 504');
    await picker.locator('option').filter({ hasText: 'ZZ Viewer 504' }).waitFor({ state: 'attached' });
    const id = await picker.locator('option').filter({ hasText: 'ZZ Viewer 504' }).getAttribute('value');
    await picker.selectOption(id);
    await search.fill('');
    await page.getByRole('button', { name: 'Следующие варианты', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Следующие варианты', exact: true }).click();
    await page.getByRole('button', { name: 'Предыдущие варианты', exact: true }).click();
    assert.equal(await picker.inputValue(), id);
    await assertUiLayout(page);
    // A merged/hidden set of people can retire the open options page. Return to
    // the real last page, retaining the explicitly selected off-page recipient.
    const offsets = [];
    await page.route('**/persons/options?**', async (route) => {
      const q = new URL(route.request().url()).searchParams;
      if (q.get('search')) return route.continue();
      const offset = Number(q.get('offset'));
      offsets.push(offset);
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const result = await response.json();
      return route.fulfill({ json: { ...result, total: 7, items: offset ? [] : result.items.slice(0, 7) } });
    });
    await page.getByRole('button', { name: 'Следующие варианты', exact: true }).click();
    await page.getByRole('button', { name: 'Следующие варианты', exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(offsets, [50, 0]);
    assert.equal(await picker.isEnabled(), true);
    assert.equal(await picker.inputValue(), id);
    assert.ok((await picker.locator('option').count()) >= 8, 'the real last page is present, not a false empty window');
    await page.unroute('**/persons/options?**');
    const response = await page.evaluate(async () => {
      const r = await fetch('/api/v1/persons/options?search=ZZ%20Viewer%20504&limit=1');
      return { status: r.status, body: await r.json() };
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.items.length, 1);
    await page.route('**/persons/options?**', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'PICKER_TEST_FAILURE' }),
      }),
    );
    await search.fill('failure');
    await page.getByRole('alert').filter({ hasText: 'PICKER_TEST_FAILURE' }).waitFor();
    assert.equal(await picker.isDisabled(), true, 'failed search must not leave unrelated choices selectable');
    assert.equal(await picker.inputValue(), id, 'a failed search must not clear the chosen target');
    await page.unroute('**/persons/options?**');
    await page.getByRole('button', { name: 'Повторить поиск человека' }).click();
    await page.getByText('По запросу нет совпадений.', { exact: true }).waitFor();
    assert.equal(await picker.isEnabled(), true);
    assert.equal(await picker.inputValue(), id);
    assert.equal(
      await picker.locator('option').count(),
      2,
      'only the placeholder and explicitly selected person remain',
    );
    await search.fill('ZZ Viewer 504');
    await picker.locator('option').filter({ hasText: 'ZZ Viewer 504' }).waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertUiLayout(page);
    assert.deepEqual(errors, []);
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await a.close();
  }
});
