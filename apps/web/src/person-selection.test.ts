import test from 'node:test';
import assert from 'node:assert/strict';
import { createPersonSelectionGate } from './person-selection.ts';

test('newer reads of the same card supersede older reads of that resource', () => {
  const gate = createPersonSelectionGate();
  gate.begin('alice', 'week');
  const old = gate.beginRead('person');
  const stats = gate.beginRead('stats');
  const fresh = gate.beginRead('person');
  assert.equal(gate.isLatestRead(old, 'person'), false);
  assert.equal(gate.isLatestRead(fresh, 'person'), true);
  assert.equal(gate.isLatestRead(stats, 'stats'), true);
  gate.begin('bob', 'week');
  assert.equal(gate.isLatestRead(fresh, 'person'), false);
});

test('only the latest person and period selection can apply an async result', () => {
  const gate = createPersonSelectionGate();
  const first = gate.begin('alice', 'week');
  const second = gate.begin('bob', 'week');
  assert.equal(gate.isCurrent(first, 'alice', 'week'), false);
  assert.equal(gate.isCurrent(second, 'bob', 'week'), true);

  const newPeriod = gate.begin('bob', 'month');
  assert.equal(gate.isCurrent(second, 'bob', 'week'), false);
  assert.equal(gate.isCurrent(newPeriod, 'bob', 'month'), true);
});

test('clearing selection invalidates pending person reads', () => {
  const gate = createPersonSelectionGate();
  const pending = gate.begin('alice', 'week');
  gate.clear();
  assert.equal(gate.isCurrent(pending, 'alice', 'week'), false);
});

test('a background read belongs to the current card and period until the next selection', () => {
  const gate = createPersonSelectionGate();
  gate.begin('first', '7');
  const read = gate.currentRequest();
  assert.equal(gate.isCurrent(read, 'first', '7'), true);
  assert.equal(gate.isCurrent(read, 'second', '7'), false);
  assert.equal(gate.isCurrent(read, 'first', '30'), false);
  gate.begin('second', '7');
  assert.equal(gate.isCurrent(read, 'first', '7'), false);
});
