/**
 * Source smoke test: loads every sources/<id>.json through the reader app's
 * own engine and checks search, details, chapter list and first-chapter text.
 *
 *   npm run smoke                       # all sources
 *   npm run smoke -- ao3 royalroad      # just these
 *   npm run smoke -- --date 2026-12-14  # name the report for a given night
 *   SMOKE_ORIGIN=mac npm run smoke -- --only ao3,royalroad   # rerun a list from the Mac
 *
 * SMOKE_ORIGIN (mac|box) labels where the run came from, because bot checks
 * depend on the IP. It goes into the report JSON ("origin") and the summary line.
 *
 * Writes review/smoke-<date>.json (and chapter samples, gitignored, under
 * review/samples/<date>/) and exits 1 if any source fails.
 * Engine location: OMNIA_READER_DIR (default ../mugenPage, else ../omniaReader).
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadEngine, REPO_ROOT } from './smoke/engine.ts';
import { makeNodeDeps } from './smoke/nodeDeps.ts';
import { runSource, type SourceReport } from './smoke/runSource.ts';
import { parseArgs, parseOrigin, unknownIds } from './smoke/args.ts';

const PER_SOURCE_TIMEOUT_MS = 420_000;
const CONCURRENCY = 6;

function gitHead(dir: string): string | null {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, id: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${id}: timed out after ${ms / 1000}s`)), ms).unref()),
  ]);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function main(): Promise<number> {
  const { date, ids } = parseArgs(process.argv.slice(2));
  const origin = parseOrigin(process.env.SMOKE_ORIGIN);
  const dir = resolve(REPO_ROOT, 'sources');
  const all = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  const missing = unknownIds(ids, all);
  if (missing.length > 0) {
    throw new Error(`no sources/<id>.json for: ${missing.join(', ')}`);
  }
  const files = all
    .filter((id) => ids.length === 0 || ids.includes(id))
    .sort()
    .map((id) => `${id}.json`);
  if (files.length === 0) {
    throw new Error('no sources found');
  }
  const engine = await loadEngine();

  const reports = await mapLimit(files, CONCURRENCY, async (file): Promise<SourceReport> => {
    const id = file.replace(/\.json$/, '');
    const raw = JSON.parse(readFileSync(resolve(dir, file), 'utf8'));
    const started = Date.now();
    let r: SourceReport;
    try {
      r = await withTimeout(runSource(engine, raw, makeNodeDeps(engine, raw)), PER_SOURCE_TIMEOUT_MS, id);
    } catch (err) {
      r = {
        id, name: raw.name ?? id, ok: false, query: '', notes: [],
        checks: { search: null, details: null, length: null, clean: null },
        failure: err instanceof Error ? err.message : String(err), durationMs: Date.now() - started,
      };
    }
    process.stderr.write(`${r.ok ? 'PASS' : 'FAIL'} ${id} ${r.failure ?? ''}\n`);
    return r;
  });

  const samples = resolve(REPO_ROOT, 'review', 'samples', date);
  mkdirSync(samples, { recursive: true });
  for (const r of reports) {
    if (r.sampleText) {
      writeFileSync(resolve(samples, `${r.id}.txt`), r.sampleText);
    }
  }

  const summary = {
    date,
    origin,
    only: ids.length > 0 ? ids : null,
    ranAt: new Date().toISOString(),
    engine: { dir: engine.dir, commit: gitHead(engine.dir) },
    total: reports.length,
    passed: reports.filter((r) => r.ok).length,
    failed: reports.filter((r) => !r.ok).map((r) => r.id),
    sources: reports.map(({ sampleText: _omit, ...rest }) => rest),
  };
  const out = resolve(REPO_ROOT, 'review', `smoke-${date}.json`);
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);

  console.log(`\n[origin: ${origin}] ${summary.passed}/${summary.total} sources passed → ${out}`);
  console.log('| source | search | details | >2000 chars | clean | result |');
  console.log('|---|---|---|---|---|---|');
  for (const r of reports) {
    const c = (x: { ok: boolean } | null) => (x === null ? '–' : x.ok ? 'ok' : 'FAIL');
    const why = r.ok ? 'PASS' : `FAIL: ${(r.failure ?? '').replace(/\|/g, '/').slice(0, 140)}`;
    console.log(`| ${r.id} | ${c(r.checks.search)} | ${c(r.checks.details)} | ${c(r.checks.length)} | ${c(r.checks.clean)} | ${why} |`);
  }
  return summary.failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  },
);
