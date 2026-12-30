import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeClockActivity,
  packClockActivity,
  unpackClockActivity,
  type ClockActivity,
} from '../src/clock-activity.js';

test('clock wire round-trips precise minute, missing values, zeros, bots and exact minor units', () => {
  const rows: ClockActivity[] = [
    { day: 'пн', minute: 17, totals: [0, 3], durations: [0, 60000] },
    {
      day: 'вт',
      minute: 144,
      totals: [12, 0],
      durations: [60000, 0],
      botTotals: [1, 0],
      donationAmounts: { RUB: '9007199254740993' },
      knownViewerTotal: 0,
      knownViewerDuration: 60000,
      partialViewerDuration: 0,
      partialBotViewerTotal: 7,
    },
  ];
  const packed = packClockActivity(rows);
  assert.deepEqual(packed[0], ['пн', 17, [0, 3], [0, 60000], null, null, null, null, null]);
  assert.equal(packed[1]![9], 7);
  assert.equal(packClockActivity([{ ...rows[0]!, partialBotViewerTotal: 0 }])[0]![9], 0);
  assert.equal(packClockActivity(mergeClockActivity([rows[0]!, rows[0]!]))[0]!.length, 9);
  assert.deepEqual(unpackClockActivity(JSON.parse(JSON.stringify(packed))), rows);
  assert.deepEqual(unpackClockActivity(packClockActivity([])), []);
  assert.ok(JSON.stringify(packed).length < JSON.stringify(rows).length);
  const legacy = JSON.parse(JSON.stringify(packed)).map((row: unknown[]) => row.slice(0, 9));
  assert.deepEqual(
    unpackClockActivity(legacy),
    rows.map(({ partialBotViewerTotal, ...row }) => row),
  );
});

test('merging legacy and extended clock rows preserves explicit zero and exact donations in either order', () => {
  const legacy: ClockActivity = {
    day: 'пн',
    minute: 17,
    totals: [60000],
    durations: [60000],
    donationAmounts: { RUB: '9007199254740993' },
  };
  const extended = { ...legacy, partialBotViewerTotal: 0, donationAmounts: { RUB: '2', USD: '1' } };
  for (const rows of [
    [legacy, extended],
    [extended, legacy],
  ]) {
    const packed = packClockActivity(mergeClockActivity(rows));
    assert.equal(packed.length, 1);
    assert.equal(packed[0]![9], 0);
    assert.deepEqual(packed[0]![5], { RUB: '9007199254740995', USD: '1' });
  }
});
