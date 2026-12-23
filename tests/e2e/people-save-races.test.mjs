import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

const selectedTab = (page, name) =>
  page.locator('.person-tab-wrap').getByRole('tab', { name, exact: true }).getAttribute('aria-selected');

test('rename completion preserves a tab the user selected while saving', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  let release;
  let intercept;
  const blocked = new Promise((resolve) => (intercept = resolve));
  const waiting = new Promise((resolve) => (release = resolve));
  try {
    await seed(app);
    const [person] = await app.db.call('persons', '', false, 0);
    browser = await launchBrowser();
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    page.setDefaultTimeout(15000);
    await page.route(`**/api/v1/persons/${person.id}/rename`, async (route) => {
      intercept(route.request().postDataJSON());
      await waiting;
      await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.locator('.person-tab-wrap').getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    await page.locator('.person-detail input').first().fill('Новое имя');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    assert.deepEqual(await blocked, {
      name: 'Новое имя',
      revision: (await app.db.call('person', person.id, false)).revision,
    });
    await page.locator('.person-tab-wrap').getByRole('tab', { name: 'Активность', exact: true }).click();
    const saved = page.waitForResponse((response) => response.url().includes(`/api/v1/persons/${person.id}/rename`));
    release();
    await saved;
    await page.locator('.person-detail h2').getByText('Новое имя', { exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('.person-tab-wrap [role="tab"][aria-selected="true"]')?.textContent?.trim() ===
        'Активность',
    );
    assert.equal(await selectedTab(page, 'Активность'), 'true');
    await saveCoverage(page);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});

test('a concurrent rename keeps the mobile draft and the other window’s saved name', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    const [person] = await app.db.call('persons', '', false, 0);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 414, height: 896 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(10000);
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    const input = page.locator('.person-detail input').first();
    await input.fill('Черновик');
    await page.route(`**/api/v1/persons/${person.id}/rename`, async (route) => {
      await app.db.call('renamePerson', person.id, 'Другое окно');
      await route.continue();
    });
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Карточка изменилась' }).waitFor();
    assert.equal(await input.inputValue(), 'Черновик');
    assert.equal((await app.db.call('person', person.id, false)).display_name, 'Другое окно');
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test('a stale refresh cannot overwrite the card after switching away and back', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  let release;
  let intercept;
  let delayRefresh = false;
  const blocked = new Promise((resolve) => (intercept = resolve));
  const waiting = new Promise((resolve) => (release = resolve));
  try {
    await seed(app);
    const [person, other] = await app.db.call('persons', '', false, 0);
    browser = await launchBrowser();
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    page.setDefaultTimeout(15000);
    await page.route(`**/api/v1/persons/${person.id}?events=false`, async (route) => {
      if (!delayRefresh) return route.continue();
      delayRefresh = false;
      const response = await route.fetch();
      const value = await response.json();
      value.display_name = 'Устаревшее имя';
      intercept();
      await waiting;
      await route.fulfill({ response, json: value });
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.locator('.person-detail h2').waitFor();
    const actualName = await page.locator('.person-detail h2').innerText();
    delayRefresh = true;
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('sp:data-refresh', { detail: { validated: true } })),
    );
    await blocked;
    await page.locator(`.person-row[data-person-id="${other.id}"]`).click();
    await page.locator('.person-detail h2').getByText(other.display_name, { exact: true }).waitFor();
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.locator('.person-detail h2').getByText(actualName, { exact: true }).waitFor();
    const lateResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/v1/persons/${person.id}?events=false`),
    );
    release();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('.person-detail h2').innerText(), actualName);
    await saveCoverage(page);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});

test('undo does not reload another card selected while undo was saving', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  let release;
  let intercept;
  const blocked = new Promise((resolve) => (intercept = resolve));
  const waiting = new Promise((resolve) => (release = resolve));
  try {
    const at = Date.now();
    for (const id of ['one', 'two', 'three'])
      await app.db.call('youtubeMessages', 'channel', 'chat', [
        {
          id,
          snippet: {
            type: 'textMessageEvent',
            publishedAt: new Date(at).toISOString(),
            displayMessage: id,
          },
          authorDetails: { channelId: id, displayName: id },
        },
      ]);
    const source = await app.db.call('person', 'youtube:one');
    const mergeSource = await app.db.call('person', 'youtube:two');
    await app.db.call('merge', mergeSource.id, source.id, mergeSource.revision, source.revision, at);
    const merged = await app.db.call('person', 'youtube:one');
    const detachedIdentity = merged.identities.find((identity) => identity.external_id === 'two');
    const third = await app.db.call('person', 'youtube:three');
    await app.db.call('splitIdentities', [detachedIdentity.id], 'two detached', merged.revision, at + 1);
    const split = (await app.db.call('splits'))[0];

    browser = await launchBrowser();
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    page.setDefaultTimeout(15000);
    let thirdReads = 0;
    let splitReads = 0;
    let nextSplitRead;
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (
        request.method() === 'GET' &&
        url.pathname === `/api/v1/persons/${third.id}` &&
        url.searchParams.get('events') === 'false'
      )
        thirdReads++;
    });
    await page.route(`**/api/v1/splits/${split.id}/undo`, async (route) => {
      intercept();
      await waiting;
      await route.continue();
    });
    await page.route('**/api/v1/splits', async (route) => {
      splitReads++;
      nextSplitRead?.();
      nextSplitRead = undefined;
      await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${source.id}"]`).click();
    await page.locator('.person-tab-wrap').getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    await page
      .locator('.audit .capability')
      .filter({ hasText: 'Разъединение' })
      .getByRole('button', { name: 'Отменить' })
      .click();
    await page.locator('dialog .danger').click();
    await blocked;
    await page.locator(`.person-row[data-person-id="${third.id}"]`).click();
    await page.locator('.person-detail h2').getByText('three', { exact: true }).waitFor();
    const readsAfterSwitch = thirdReads;
    const undoResponse = page.waitForResponse((response) => response.url().includes(`/api/v1/splits/${split.id}/undo`));
    const currentTab = await page.locator('.person-tab-wrap [role="tab"][aria-selected="true"]').innerText();
    const splitsBeforeUndo = splitReads;
    const auditRefresh = new Promise((resolve) => (nextSplitRead = resolve));
    release();
    await undoResponse;
    await auditRefresh;
    assert.equal(await page.locator('.person-detail h2').innerText(), 'three');
    assert.equal(await page.locator('.person-tab-wrap [role="tab"][aria-selected="true"]').innerText(), currentTab);
    assert.equal(splitReads, splitsBeforeUndo + 1);
    assert.equal(thirdReads, readsAfterSwitch);
    await saveCoverage(page);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});

test('a split keeps the section selected while waiting for the new person on mobile', { timeout: 60000 }, async () => {
  const app = await application();
  const blocked = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(10000);
    await page.route('**/api/v1/persons/split', async (route) => {
      blocked.resolve();
      await waiting.promise;
      await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator('.person-row').first().click();
    await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    await page.locator('.identity-account input[type="checkbox"]').first().check();
    await page.getByLabel('Имя нового человека').fill('Отдельная карточка');
    await page.getByRole('button', { name: 'Разъединить выбранные', exact: true }).click();
    await page.locator('dialog .danger').click();
    await blocked.promise;
    await page.locator('.person-tab-wrap').getByRole('tab', { name: 'Активность', exact: true }).click();
    const updated = page.waitForResponse((response) => response.url().includes('/persons/page?'));
    waiting.resolve();
    await updated;
    await page.locator('.person-detail h2').getByText('Отдельная карточка', { exact: true }).waitFor();
    assert.equal(await selectedTab(page, 'Активность'), 'true');
    await saveCoverage(page);
  } finally {
    waiting.resolve();
    await browser?.close();
    await app.close();
  }
});

test('a failed metrics request does not hide a successfully loaded person', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    const [person] = await app.db.call('persons', '', false, 0);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.route(`**/api/v1/persons/${person.id}/stats*`, (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'metrics unavailable' }),
      }),
    );
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.locator('.person-detail h2').getByText(person.display_name, { exact: true }).waitFor();
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test('a refreshed preview preserves account selection made while loading', { timeout: 120000 }, async () => {
  const app = await application();
  let browser;
  let release;
  let intercept;
  let block = false;
  const blocked = new Promise((resolve) => (intercept = resolve));
  const waiting = new Promise((resolve) => (release = resolve));
  try {
    await seed(app);
    const [person, other] = await app.db.call('persons', '', false, 0);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.route(`**/api/v1/persons/${person.id}?events=false`, async (route) => {
      if (!block) return route.continue();
      intercept();
      await waiting;
      await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await page.locator('.person-detail h2').waitFor();
    await page.locator(`.person-row[data-person-id="${other.id}"]`).click();
    await page.locator('.person-detail h2').getByText(other.display_name, { exact: true }).waitFor();
    block = true;
    await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
    await blocked;
    await page.locator('.person-tab-wrap').getByRole('tab', { name: 'Аккаунты', exact: true }).click();
    const checkbox = page.locator('.identity-account input[type=checkbox]').first();
    await checkbox.check();
    const name = page.locator('.person-detail input').first();
    await name.fill('Новое имя в процессе ввода');
    const response = page.waitForResponse((r) => r.url().endsWith(`/api/v1/persons/${person.id}?events=false`));
    release();
    await (await response).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await name.inputValue(), 'Новое имя в процессе ввода');
    await page.route(`**/api/v1/persons/${person.id}?events=false`, async (route) => {
      const current = await route.fetch();
      await route.fulfill({ response: current, json: { ...(await current.json()), identities: [] } });
    });
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('sp:data-refresh', { detail: { validated: true } })),
    );
    await checkbox.waitFor({ state: 'detached' });
    assert.equal(await page.getByLabel('Имя нового человека').count(), 0);
    await saveCoverage(page);
  } finally {
    release?.();
    await browser?.close();
    await app.close();
  }
});

for (const kind of ['refresh', 'candidates']) {
  test(`a failed background ${kind} cannot show an error on another card`, { timeout: 120000 }, async () => {
    const app = await application();
    let browser;
    let release;
    let intercept;
    let block = false;
    const blocked = new Promise((resolve) => (intercept = resolve));
    const waiting = new Promise((resolve) => (release = resolve));
    try {
      await seed(app);
      const [person, other] = await app.db.call('persons', '', false, 0);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(15000);
      const path = `/api/v1/persons/${person.id}${kind === 'refresh' ? '?events=false' : '/candidates?details=1'}`;
      await page.route('**' + path, async (route) => {
        if (!block) return route.continue();
        intercept();
        await waiting;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'OLD_REFRESH_FAILED' }),
        });
      });
      await goto(page, app.bootstrap());
      await navigate(page, 'Люди');
      await page.locator(`.person-row[data-person-id="${person.id}"]`).click();
      await page.locator('.person-detail h2').getByText(person.display_name, { exact: true }).waitFor();
      block = true;
      if (kind === 'candidates') await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
      else
        await page.evaluate(() =>
          window.dispatchEvent(new CustomEvent('sp:data-refresh', { detail: { validated: true } })),
        );
      await blocked;
      await page.locator(`.person-row[data-person-id="${other.id}"]`).click();
      await page.locator('.person-detail h2').getByText(other.display_name, { exact: true }).waitFor();
      const response = page.waitForResponse((r) => r.url().endsWith(path));
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.getByText('OLD_REFRESH_FAILED', { exact: false }).count(), 0);
      await saveCoverage(page);
    } finally {
      release?.();
      await browser?.close();
      await app.close();
    }
  });
}
