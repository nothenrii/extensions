import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, parseOrigin, unknownIds } from './args.ts';

const T = '2026-12-15';

test('args: no args means all sources, today', () => {
  assert.deepEqual(parseArgs([], T), { date: T, ids: [] });
});

test('args: bare ids still work (fix-loop.sh passes them)', () => {
  assert.deepEqual(parseArgs(['ao3', '--date', '2026-12-14', 'royalroad'], T), { date: '2026-12-14', ids: ['ao3', 'royalroad'] });
});

test('args: --only takes a comma list, repeatable, also --only=', () => {
  assert.deepEqual(parseArgs(['--only', 'ao3, royalroad,,inkitt'], T).ids, ['ao3', 'royalroad', 'inkitt']);
  assert.deepEqual(parseArgs(['--only=ao3', '--only', 'ao3,fimfiction', 'honeyfeed'], T).ids, ['ao3', 'fimfiction', 'honeyfeed']);
});

test('args: --only without a list, bad date and unknown flags are errors', () => {
  assert.throws(() => parseArgs(['--only'], T), /--only needs/);
  assert.throws(() => parseArgs(['--only', '--date', T], T), /--only needs/);
  assert.throws(() => parseArgs(['--only='], T), /--only needs/);
  assert.throws(() => parseArgs(['--date', '12/14'], T), /YYYY-MM-DD/);
  assert.throws(() => parseArgs(['--onyl', 'ao3'], T), /unknown flag --onyl/);
});

test('origin: mac|box, unset allowed, anything else rejected', () => {
  assert.equal(parseOrigin(undefined), 'unset');
  assert.equal(parseOrigin(''), 'unset');
  assert.equal(parseOrigin('mac'), 'mac');
  assert.equal(parseOrigin(' BOX '), 'box');
  assert.throws(() => parseOrigin('laptop'), /SMOKE_ORIGIN must be one of mac\|box/);
});

test('unknownIds: reports typos instead of silently running nothing', () => {
  assert.deepEqual(unknownIds(['ao3', 'royalroadd'], ['ao3', 'royalroad']), ['royalroadd']);
});
