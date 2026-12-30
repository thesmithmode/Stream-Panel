import test from 'node:test';
import assert from 'node:assert/strict';
import { packClockActivity, unpackClockActivity, type ClockActivity } from '../src/clock-activity.js';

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
  assert.deepEqual(unpackClockActivity(JSON.parse(JSON.stringify(packed))), rows);
  assert.deepEqual(unpackClockActivity(packClockActivity([])), []);
  assert.ok(JSON.stringify(packed).length < JSON.stringify(rows).length);
  const legacy = JSON.parse(JSON.stringify(packed)).map((row: unknown[]) => row.slice(0, 9));
  assert.deepEqual(
    unpackClockActivity(legacy),
    rows.map(({ partialBotViewerTotal, ...row }) => row),
  );
});
