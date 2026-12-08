import test from 'node:test';
import assert from 'node:assert/strict';
import { attendanceInterval, elapsedTime, recordingLink } from './twitch-attendance.ts';

test('display measures from the logical stream but recording links seek within their physical parts', () => {
  const start = 1_234;
  const partStart = start + 3_600_000;
  const runs = [{ join: partStart + 20_300, first: partStart + 52_100, last: partStart + 113_599, streamId: '4' }];
  const [first, last] = attendanceInterval(partStart + 30_000, partStart + 120_000, runs);
  const recordings = [
    { streamId: '4', videoId: '400', start: partStart, end: partStart + 120_000, expires: 5_000_000 },
  ];
  assert.equal(elapsedTime(first.at, start), '1:00:20');
  assert.equal(elapsedTime(last.at, start), '1:01:53');
  assert.equal(recordingLink(first, recordings, 4_999_999)?.href, 'https://www.twitch.tv/videos/400?t=0h0m20s');
  assert.equal(recordingLink(last, recordings, 4_999_999)?.href, 'https://www.twitch.tv/videos/400?t=0h1m53s');
  assert.equal(recordingLink(last, recordings, 5_000_000), undefined);
  assert.equal(recordingLink({ ...last, at: partStart - 1 }, recordings, 0), undefined);
  assert.equal(elapsedTime(start + 9500, start), '0:09');

  const empty = attendanceInterval(10_000, 20_000, runs);
  assert.deepEqual(empty, [{ at: 10_000 }, { at: 20_000 }]);
  assert.equal(recordingLink(empty[0], recordings, 0), undefined);
});
