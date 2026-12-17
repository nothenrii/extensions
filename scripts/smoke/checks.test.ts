/** Offline tests: the pure checks, plus one end-to-end run of runSource
 * through the real reader engine with fixture pages instead of the network. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkClean,
  checkDetails,
  checkLength,
  checkSearch,
  chapterText,
  findBlockMarkers,
  findDuplicateParagraphs,
  findRepeatedBoilerplate,
} from './checks.ts';
import { loadEngine, type Deps, type FetchRequest } from './engine.ts';
import { BotCheckError, runSource } from './runSource.ts';

const FIX = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const json = (name: string): string[] => JSON.parse(readFileSync(resolve(FIX, name), 'utf8'));
const html = (name: string): string => readFileSync(resolve(FIX, name), 'utf8');

test('search: needs at least one result', () => {
  assert.equal(checkSearch(0).ok, false);
  assert.equal(checkSearch(1).ok, true);
});

test('details: needs a title and a non-empty chapter list', () => {
  assert.equal(checkDetails('A Title', 3).ok, true);
  assert.equal(checkDetails('', 3).ok, false);
  assert.equal(checkDetails('   ', 3).ok, false);
  assert.equal(checkDetails('A Title', 0).ok, false);
  assert.match(checkDetails(undefined, 0).detail, /no title; empty chapter list/);
});

test('length: strictly over 2000 characters, counted as code points', () => {
  assert.equal(checkLength('a'.repeat(2000)).ok, false);
  assert.equal(checkLength('a'.repeat(2001)).ok, true);
  // 2001 CJK characters pass even though that is many more UTF-16 units than needed
  assert.equal(checkLength('字'.repeat(2001)).ok, true);
  assert.equal(checkLength('𠀋'.repeat(1001)).ok, false); // surrogate pairs are one char each
  assert.equal(checkLength(chapterText(json('good-chapter.json'))).ok, true);
});

test('clean: a normal chapter passes', () => {
  assert.deepEqual(checkClean(json('good-chapter.json')), { ok: true, detail: 'clean' });
});

test('clean: scene breaks repeated are not boilerplate', () => {
  assert.equal(checkClean(json('scene-breaks.json')).ok, true);
});

test('clean: Cloudflare interstitial text is caught', () => {
  const markers = findBlockMarkers(chapterText(json('cloudflare.json')));
  assert.ok(markers.some((m) => /Just a moment/.test(m)), markers.join());
  assert.ok(markers.some((m) => /Ray ID/.test(m)), markers.join());
  assert.equal(checkClean(json('cloudflare.json')).ok, false);
});

test('clean: "enable JavaScript" wall is caught', () => {
  const r = checkClean(json('enable-js.json'));
  assert.equal(r.ok, false);
  assert.match(r.detail, /enable JavaScript/);
});

test('clean: nav links repeated top and bottom are caught', () => {
  const found = findRepeatedBoilerplate(json('nav-boilerplate.json'));
  assert.deepEqual(found.sort(), ['"Next Chapter" x2', '"Previous Chapter" x2', '"Table of Contents" x2']);
  assert.equal(checkClean(json('nav-boilerplate.json')).ok, false);
});

test('clean: a short line repeated three times is caught, twice is not', () => {
  assert.equal(findRepeatedBoilerplate(['Advertisement', 'x y z', 'Advertisement']).length, 0);
  assert.equal(findRepeatedBoilerplate(['Advertisement', 'a', 'Advertisement', 'b', 'Advertisement']).length, 1);
});

test('duplicates: a long paragraph scraped twice is caught; short repeats are not', () => {
  const p = 'The tide came in faster than anyone in the village expected that night.';
  assert.deepEqual(findDuplicateParagraphs([p, 'Then silence.', p]).length, 1);
  assert.deepEqual(findDuplicateParagraphs(['Yes.', 'Yes.', 'No.']), []);
});

// ── End to end through the reader engine, offline ──────────────────────────

const PAGES: Record<string, string> = {
  '/search': 'search.html',
  '/novels/101': 'details.html',
  '/novels/101/chapters': 'chapters.html',
  '/chapters/9001': 'chapter.html',
};

function fixtureDeps(overrides: Record<string, string> = {}, log: string[] = []): Deps {
  return {
    async fetch(req: FetchRequest) {
      const url = new URL(req.url);
      log.push(url.pathname);
      const file = overrides[url.pathname] ?? PAGES[url.pathname];
      if (file === 'BOT') {
        throw new BotCheckError(req.url, 403);
      }
      if (!file) {
        return { status: 404, finalUrl: req.url, body: 'not found' };
      }
      return { status: 200, finalUrl: req.url, body: html(file) };
    },
  };
}

const source = JSON.parse(readFileSync(resolve(FIX, 'source.json'), 'utf8'));

test('engine: a working source passes every check', async () => {
  const engine = await loadEngine();
  const log: string[] = [];
  const r = await runSource(engine, source, fixtureDeps({}, log));
  assert.equal(r.failure, null);
  assert.equal(r.ok, true);
  assert.equal(r.work?.title, 'The Lighthouse Keeper');
  assert.equal(r.work?.chapters, 2);
  assert.deepEqual(log, ['/search', '/novels/101', '/novels/101/chapters', '/chapters/9001']);
});

test('engine: a broken chapter selector fails the length check', async () => {
  const engine = await loadEngine();
  const broken = structuredClone(source);
  broken.capabilities.chapterContent.pipeline[1].select.selector = 'div.missing p';
  const r = await runSource(engine, broken, fixtureDeps());
  assert.equal(r.ok, false);
  assert.match(r.failure ?? '', /^length: 0 chars/);
});

test('engine: a broken search selector fails search', async () => {
  const engine = await loadEngine();
  const broken = structuredClone(source);
  broken.capabilities.search.pipeline[1].select.selector = 'div.nope';
  const r = await runSource(engine, broken, fixtureDeps());
  assert.equal(r.ok, false);
  assert.match(r.failure ?? '', /^search: search returned 0 results/);
});

test('engine: a bot check is reported as blocked, not retried around', async () => {
  const engine = await loadEngine();
  const log: string[] = [];
  const r = await runSource(engine, source, fixtureDeps({ '/novels/101': 'BOT' }, log));
  assert.equal(r.ok, false);
  assert.match(r.failure ?? '', /blocked: bot check/);
  // stops at the first gated work instead of hammering the site
  assert.equal(log.filter((p) => p.startsWith('/novels/')).length, 1);
});

test('engine: an invalid source document fails validation', async () => {
  const engine = await loadEngine();
  const r = await runSource(engine, { ...source, baseUrl: 'not a url' }, fixtureDeps());
  assert.equal(r.ok, false);
  assert.match(r.failure ?? '', /^validate:/);
});

test('fixtures: the good chapter has no duplicated paragraphs', () => {
  assert.deepEqual(findDuplicateParagraphs(json('good-chapter.json')), []);
});
