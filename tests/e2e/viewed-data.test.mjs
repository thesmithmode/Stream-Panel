import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { refreshData } from '../helpers/navigation.mjs';

test('slow snapshot storage does not block authenticated history from loading', { timeout: 30000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => (name === 'stream-panel-viewed-data' ? {} : open(name, version));
    });
    const url = new URL(app.bootstrap());
    url.searchParams.set('view', 'sessions');
    await goto(page, url.href);
    await page.locator('.stream-card').first().waitFor({ timeout: 10000 });
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test(
  'a reopened panel restores viewed data after session validation and updates it in the background',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser, access, refresh;
    const versions = Promise.withResolvers();
    try {
      await seed(app);
      browser = await launchBrowser();
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const first = await context.newPage();
      await goto(first, app.bootstrap());
      await first.locator('.channel-metrics').waitFor();
      const count = await first.locator('.total-streams strong').textContent();
      await first.waitForFunction(async () => {
        const storage = await new Promise((resolve) => {
          const request = indexedDB.open('stream-panel-viewed-data');
          request.onsuccess = () => resolve(request.result);
        });
        try {
          return await new Promise((resolve) => {
            const request = storage.transaction('responses').objectStore('responses').getAllKeys();
            request.onsuccess = () => resolve(request.result.some((key) => key[2] === 'overview'));
          });
        } finally {
          storage.close();
        }
      });
      const url = first.url();
      await saveCoverage(first);
      await first.close();

      const next = await context.newPage();
      await next.route('**/api/v1/status', async (route) => {
        await new Promise((resolve) => (access = resolve));
        await route.continue();
      });
      await next.route('**/api/v1/overview', async (route) => {
        await Promise.all([new Promise((resolve) => (refresh = resolve)), delay(5000, undefined, { ref: false })]);
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({ response, json: { ...json, streams: 42 } });
      });
      await next.route('**/api/v1/changes?*', async (route) => {
        await versions.promise;
        await route.continue();
      });
      const checking = next.waitForRequest('**/api/v1/status');
      await goto(next, url);
      await checking;
      assert.equal(await next.locator('.channel-metrics').count(), 0, 'cache stays hidden until access is verified');
      access();
      await next.locator('.channel-metrics').waitFor();
      assert.equal(await next.locator('.total-streams strong').textContent(), count);
      assert.equal(refresh, undefined, 'the saved count renders even before the first version check');
      const updating = next.waitForRequest('**/api/v1/overview');
      versions.resolve();
      await updating;
      assert.equal(await next.locator('.total-streams strong').textContent(), count);
      refresh();
      await next.locator('.total-streams strong').getByText('42', { exact: true }).waitFor();
      assert.equal(await next.getByRole('button', { name: 'Войти', exact: true }).count(), 0);
      await saveCoverage(next);
    } finally {
      versions.resolve();
      access?.();
      refresh?.();
      await browser?.close();
      await app.close();
    }
  },
);

test('a profile denial hides the cached overview in every open tab', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  const status = Promise.withResolvers();
  try {
    await seed(app);
    browser = await launchBrowser();
    const context = await browser.newContext();
    const first = await context.newPage();
    await goto(first, app.bootstrap());
    await first.locator('.channel-metrics').waitFor();
    const second = await context.newPage();
    await goto(second, first.url());
    await second.locator('.channel-metrics').waitFor();

    for (const page of [first, second]) {
      await page.route('**/api/v1/status', async (route) => {
        await status.promise;
        await route.continue();
      });
    }
    await first.route('**/api/v1/changes?*', (route) =>
      route.fulfill({ status: 403, json: { error: 'PROFILE_FORBIDDEN' } }),
    );
    const denied = first.waitForResponse((response) => response.status() === 403);
    await refreshData(first);
    await denied;
    for (const page of [first, second]) {
      await page.locator('.channel-metrics').waitFor({ state: 'hidden' });
      await saveCoverage(page);
    }
  } finally {
    status.resolve();
    await browser?.close();
    await app.close();
  }
});

test('cached chat messages expire both in an open tab and after reopening', { timeout: 60000 }, async () => {
  const app = await application();
  let browser, release;
  try {
    const stream = await seed(app);
    browser = await launchBrowser();
    const context = await browser.newContext();
    const first = await context.newPage();
    const now = Date.now(),
      retention = 7 * 86400000;
    const message = (id, at_ms) => ({
      id,
      source: 'twitch',
      type: 'chat.message',
      actor_name: 'Viewer',
      person_id: null,
      at_ms,
      payload: { text: id },
    });
    const recent = '**/api/v1/events/recent?*';
    await first.clock.setFixedTime(now);
    await first.route(recent, (route) =>
      route.fulfill({ json: [message('Kept message', now), message('Expiring message', now - retention + 1000)] }),
    );
    await goto(first, app.bootstrap());
    await first.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Стримы' }).click();
    await first.locator(`[data-session-id="${stream}"] .stream-open`).click();
    await first.getByRole('tab', { name: 'События', exact: true }).click();
    await first.getByText('Expiring message', { exact: true }).waitFor();
    await first.clock.setFixedTime(now + 1000);
    await first.getByText('Expiring message', { exact: true }).waitFor({ state: 'hidden' });
    await first.getByText('Kept message', { exact: true }).waitFor();

    const next = await context.newPage();
    await next.clock.setFixedTime(now + 1000);
    await next.route(recent, async (route) => {
      await new Promise((resolve) => (release = resolve));
      await route.fulfill({ json: [] });
    });
    await goto(next, first.url());
    await next.getByText('Kept message', { exact: true }).waitFor();
    assert.equal(await next.getByText('Expiring message', { exact: true }).count(), 0);
    assert.ok(release, 'kept content came from storage before the network response');
    await saveCoverage(first);
    await saveCoverage(next);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});

test('denied browser storage keeps network loading and reports the failure', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name === 'stream-panel-viewed-data') throw new DOMException('Storage blocked', 'SecurityError');
        return open(name, version);
      };
    });
    await goto(page, app.bootstrap());
    await page.locator('.channel-records').waitFor();
    const trigger = page.getByRole('button', { name: 'Обновление данных', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Обновление данных', exact: true });
    await trigger.click();
    await dialog.getByText('Браузер не смог сохранить данные для следующего открытия.', { exact: true }).waitFor();
    assert.ok(
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).evaluate((el) => el.matches(':focus')),
    );
    const fresh = page.waitForRequest('**/api/v1/overview');
    await dialog.getByRole('button', { name: 'Обновить данные', exact: true }).click();
    await fresh;
    await dialog.getByRole('button', { name: 'Обновить данные', exact: true }).waitFor();
    assert.equal(await page.locator('.channel-records').count(), 1);
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await trigger.evaluate((el) => el.matches(':focus')));
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test('a malformed snapshot and storage quota failure fall back to the server', { timeout: 60000 }, async () => {
  const app = await application();
  let browser, release;
  try {
    await seed(app);
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const first = await context.newPage();
    await goto(first, app.bootstrap());
    await first.locator('.total-streams strong').waitFor();
    await first.waitForFunction(async () => {
      const storage = await new Promise((resolve) => {
        const request = indexedDB.open('stream-panel-viewed-data');
        request.onsuccess = () => resolve(request.result);
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = storage.transaction('responses', 'readwrite');
          const request = transaction.objectStore('responses').openCursor();
          let replaced = false;
          request.onsuccess = () => {
            const cursor = request.result;
            if (cursor?.key[2] === 'overview') {
              cursor.update({ savedAt: Date.now() });
              replaced = true;
            } else cursor?.continue();
          };
          transaction.oncomplete = () => resolve(replaced);
          transaction.onabort = () => reject(transaction.error);
        });
      } finally {
        storage.close();
      }
    });
    const url = first.url();
    await saveCoverage(first);
    await first.close();

    const next = await context.newPage();
    await next.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name === 'stream-panel-viewed-data')
          throw new DOMException('Storage quota reached', 'QuotaExceededError');
        return put.call(this, value, key);
      };
    });
    const held = new Promise((resolve) => (release = resolve));
    await next.route('**/api/v1/overview', async (route) => {
      await held;
      await route.continue();
    });
    const requested = next.waitForRequest('**/api/v1/overview');
    await goto(next, url);
    await requested;
    assert.equal(await next.locator('.channel-metrics').count(), 0);
    release();
    await next.locator('.channel-metrics').waitFor();
    await next.getByRole('button', { name: 'Обновление данных', exact: true }).click();
    await next
      .getByRole('region', { name: 'Обновление данных' })
      .getByText('Браузер не смог сохранить данные для следующего открытия.', { exact: true })
      .waitFor();
    await saveCoverage(next);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});
