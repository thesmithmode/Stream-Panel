import test from 'node:test';
import assert from 'node:assert/strict';
import { readRoute, routeUrl } from './route.ts';
test('stream, person and profile survive reload and history; invalid routes do not create a broken screen', () => {
  const route = { view: 'people', session: 'stream id', person: 'viewer', profile: 'gulnaz' } as const;
  assert.deepEqual(readRoute(new URL(routeUrl(route), 'https://fixture.test').search), route);
  assert.equal(readRoute('?view=stream').view, 'overview');
  assert.equal(readRoute('?view=missing').view, 'overview');
  assert.equal(readRoute('', 'gulnaz').profile, 'gulnaz');
  assert.equal(readRoute('?view=stream&stream=stream').view, 'stream');
  assert.equal(readRoute('?profile=ruslan').profile, 'ruslan');
});
test('sections, person return context and people periods survive reload without external return URLs', () => {
  const origin = routeUrl({ view: 'stream', session: 'one', person: '', profile: 'ruslan', section: 'people' });
  const person = {
    view: 'people',
    session: '',
    person: 'youtube:user',
    profile: 'ruslan',
    section: 'messages',
    period: '90',
    returnTo: origin,
  } as const;
  assert.deepEqual(readRoute(new URL(routeUrl(person), 'https://panel.test').search), person);
  for (const bad of [
    'https://evil.test/',
    '//evil.test/',
    '/?view=unknown',
    '/?view=people&returnTo=x',
    '/?view=stream&x=' + 'a'.repeat(2048),
  ])
    assert.equal(readRoute('?view=people&returnTo=' + encodeURIComponent(bad)).returnTo, undefined);
});
test('history pages survive reload and reject invalid page numbers', () => {
  const route = { view: 'sessions', profile: 'ruslan', session: '', person: '', page: 2 } as const;
  assert.deepEqual(readRoute(new URL(routeUrl(route), 'https://panel.test').search), route);
  for (const page of ['-1', '1.5', 'Infinity', '100001', 'NaN'])
    assert.equal(readRoute('?view=sessions&page=' + page).page, undefined);
});
test('comparison keeps order, calendar and page and drops malformed selections', () => {
  const route = {
    view: 'sessions',
    session: '',
    person: '',
    profile: 'gulnaz',
    historyMode: 'calendar',
    month: '2026-10',
    day: '2026-10-04',
    page: 1,
    compare: ['a', 'b', 'c'],
  } as const;
  const { compare, ...rest } = route;
  assert.deepEqual(
    readRoute(new URL(routeUrl({ ...rest, compare: [...compare] }), 'https://panel.test').search),
    route,
  );
  for (const query of [
    'compare=x',
    'compare=x&compare=x',
    'compare=&compare=b',
    'compare=1&compare=2&compare=3&compare=4&compare=5',
  ])
    assert.equal(readRoute('?view=sessions&' + query).compare, undefined);
  assert.equal(readRoute('?view=people&compare=a&compare=b').compare, undefined);
});
