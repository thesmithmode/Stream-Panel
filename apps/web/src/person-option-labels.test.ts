import test from 'node:test';
import assert from 'node:assert/strict';
import { personOptionLabels } from './person-option-labels.ts';
test('unique labels stay short; similar names show real platforms, ambiguous platforms get distinctive stable card prefixes', () => {
  const people = [
    { id: '1234AA', display_name: 'Иван', sources: 'youtube,twitch' },
    { id: '1234AB', display_name: 'ИВАН', sources: 'twitch,youtube,twitch' },
    { id: '1234', display_name: 'Иван', sources: 'youtube' },
    { id: 'manual', display_name: 'иван' },
    { id: 'only', display_name: 'Лена', sources: 'youtube' },
  ];
  const labels = personOptionLabels(people);
  assert.equal(labels.get('only'), 'Лена');
  assert.equal(labels.get('1234'), 'Иван · YouTube');
  assert.equal(labels.get('manual'), 'иван · без площадки');
  assert.equal(labels.get('1234AA'), 'Иван · Twitch + YouTube · #1234AA');
  assert.equal(labels.get('1234AB'), 'ИВАН · Twitch + YouTube · #1234AB');
  assert.deepEqual([...labels].sort(), [...personOptionLabels(people.toReversed())].sort());
});
