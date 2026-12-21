import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

test('a completed split does not steal the card selected while it was saving', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  let allowSplit;
  let splitIntercepted;
  const intercepted = new Promise((resolve) => (splitIntercepted = resolve));
  const release = new Promise((resolve) => (allowSplit = resolve));
  try {
    await seed(app);
    const people = await app.db.call('persons', '', false, 0);
    const [source, other] = people;
    assert.ok(source && other);

    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.route('**/api/v1/persons/split', async (route) => {
      splitIntercepted(route.request().postDataJSON());
      await release;
      await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${source.id}"]`).click();
    await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    await page.locator('.identity-account input[type="checkbox"]').first().check();
    await page.getByLabel('Имя нового человека').fill('Отдельная карточка');
    await page.getByRole('button', { name: 'Разъединить выбранные', exact: true }).click();
    await page.locator('dialog .danger').click();
    const payload = await intercepted;

    await page.locator(`.person-row[data-person-id="${other.id}"]`).click();
    await page.locator('.person-detail h2').getByText(other.display_name, { exact: true }).waitFor();
    allowSplit();
    await page.getByText('Отдельная карточка', { exact: true }).waitFor();
    await page.locator('.person-detail h2').getByText(other.display_name, { exact: true }).waitFor();
    assert.equal(await page.locator('.person-detail h2').innerText(), other.display_name);
    await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    await page.locator('.identity-account input[type="checkbox"]').first().check();
    assert.equal(await page.getByLabel('Имя нового человека').inputValue(), '');
    assert.equal(payload.sourceId, source.id);
    await saveCoverage(page);
  } finally {
    allowSplit?.();
    await browser?.close();
    await app.close();
  }
});
