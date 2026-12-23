import test from 'node:test';
import assert from 'node:assert/strict';
import { chartLayout, chartPages, countAxis, countAxisInset } from './chart-layout.ts';
import { chartSeries } from './chart-series.ts';
test('phone and desktop honor the chosen 1/5/15 minute interval without automatic aggregation', () => {
  for (const resolution of [1, 5, 15]) {
    assert.equal(chartLayout(0, 180 * 60000, 340, resolution).resolution, resolution);
    assert.equal(chartLayout(0, 180 * 60000, 1200, resolution).resolution, resolution);
  }
  assert.equal(chartLayout(0, 60000, 340, 0).resolution, 1);
  assert.equal(chartLayout(0, 60000, 0, NaN).resolution, 1);
  assert.equal(chartLayout(0, 60000, 340, 1).plotWidth, 340);
});

test('chart pages omit multi-day gaps and preserve every point with at most six hours per page', () => {
  const points = [
    ...Array.from({ length: 400 }, (_, i) => ({ at: i * 60000 })),
    ...Array.from({ length: 20 }, (_, i) => ({ at: 3 * 86400000 + i * 60000 })),
  ];
  const pages = chartPages(points);
  assert.equal(pages.length, 3);
  assert.equal(pages[0]!.length, 20);
  assert.deepEqual(pages.toReversed().flat(), points);
  assert.deepEqual(chartPages([]), []);
  for (const page of pages) assert.ok(page.at(-1)!.at - page[0]!.at < 360 * 60000);
});

test('paging a long stream never splits a minute bucket or changes the count shown on selection', () => {
  const minute = 60_000;
  const points = Array.from({ length: 721 }, (_, i) => ({ at: (i + 1) * minute, messages: 1 }));
  for (const step of [5, 15]) {
    const pages = chartPages(points, step);
    assert.ok(pages.length > 1 && pages.every((page) => page.length <= 360));
    assert.deepEqual(pages.toReversed().flat(), points, 'every minute survives exactly once');
    const expected = chartSeries(points, 'messages', step);
    const visible = pages.toReversed().flatMap((page) => chartSeries(page, 'messages', step));
    assert.deepEqual(
      visible.map(({ at, value }) => [at, value]),
      expected.map(({ at, value }) => [at, value]),
    );
  }
});

test('count axes use integer intermediate ticks and round nine up to ten without changing values', () => {
  assert.deepEqual(countAxis(9), { maximum: 10, ticks: [0, 2, 4, 6, 8, 10] });
  assert.deepEqual(countAxis(4.69), { maximum: 5, ticks: [0, 1, 2, 3, 4, 5] });
  for (const value of [0, 1, 0.28, 11, 100, 999, 1000000, NaN, Infinity]) {
    const axis = countAxis(value);
    assert.ok(axis.maximum >= Math.max(1, Number.isFinite(value) ? value : 0));
    assert.ok(axis.ticks.length >= 2 && axis.ticks.length <= 6);
    assert.ok(axis.ticks.every(Number.isInteger));
  }
});

test('count axes reserve enough horizontal space for thousands and millions', () => {
  assert.equal(countAxisInset(10), 32);
  assert.equal(countAxisInset(10, 36), 36);
  assert.ok(countAxisInset(1000000) >= 64);
});
