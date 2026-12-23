import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { startCoverage, saveCoverage, goto } from '../helpers/browser-coverage.mjs';
import { navigate, refreshData } from '../helpers/navigation.mjs';

test('blocked automatic tabs do not strand a streamer or restart the provider login', { timeout: 45000 }, async () => {
  const a = await application();
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await startCoverage(page);
    await page.addInitScript(() => {
      window.open = (url) => {
        if (url.includes('donationalerts.com')) throw new Error('Automatic tabs are disabled');
        return null;
      };
    });
    const google = 'https://accounts.google.com/o/oauth2/v2/auth';
    const da = 'https://www.donationalerts.com/oauth/authorize';
    for (const origin of [google, da])
      await context.route(origin + '?**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<h1>Provider fixture</h1>' }),
      );
    const starts = [];
    await page.route('**/api/v1/{youtube,donationalerts}/connect', (route) => {
      const key = route.request().url().includes('donationalerts')
        ? 'donationalerts'
        : route.request().postDataJSON().account === 'secondary'
          ? 'youtubeSecondary'
          : 'youtube';
      starts.push(key);
      return route.fulfill({ json: { url: (key === 'donationalerts' ? da : google) + '?fixture=' + key } });
    });
    await goto(page, a.bootstrap());
    await navigate(page, 'Интеграции');
    const expected = [];
    for (const [key, heading, start] of [
      ['youtube', 'YouTube', 'Войти через YouTube'],
      ['youtubeSecondary', 'YouTube · второй канал', 'Подключить второй YouTube'],
      ['donationalerts', 'DonationAlerts', 'Подключить DonationAlerts'],
    ]) {
      const pane = page.locator('#setup-' + key);
      if (!(await pane.isVisible()))
        await page.getByRole('button', { name: 'Настроить ' + heading, exact: true }).click();
      await pane.getByRole('button', { name: start, exact: true }).click();
      const link = pane.getByRole('link', { name: 'Продолжить вход', exact: true });
      await link.waitFor();
      assert.equal(await page.getByRole('link', { name: 'Продолжить вход', exact: true }).count(), 1);
      const url = (key === 'donationalerts' ? da : google) + '?fixture=' + key;
      assert.equal(await link.getAttribute('href'), url);
      const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
      await tab.getByRole('heading', { name: 'Provider fixture' }).waitFor();
      assert.equal(tab.url(), url);
      assert.equal(await tab.evaluate(() => window.opener === null), true);
      await tab.close();
      expected.push(key);
      assert.deepEqual(starts, expected);
    }
    a.da.status = { ...a.da.status, state: 'connected', account: 'fixture', detail: 'Подключено' };
    await refreshData(page);
    await page.locator('#setup-donationalerts').getByRole('button', { name: 'Отключить', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Продолжить вход', exact: true }).count(), 0);
    assert.deepEqual(starts, expected);
    await saveCoverage(page);
  } finally {
    await browser.close();
    await a.close();
  }
});
