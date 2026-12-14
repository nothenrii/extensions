/**
 * Smoke-test one source through the reader engine: search → details →
 * chapter list → first chapter text, then the pure checks in checks.ts.
 * I/O comes in through `deps`, so the unit tests can feed fixtures.
 */

import { checkClean, checkDetails, checkLength, checkSearch, chapterText, type CheckResult } from './checks.ts';
import type { Deps, Engine, PipelineOutput, SourceDoc } from './engine.ts';

/** A common search term per language (sources can override in QUERY_BY_ID). */
export const QUERY_BY_LANG: Record<string, string> = {
  en: 'love',
  ja: '異世界',
  ko: '사랑',
  ru: 'любовь',
  zh: '修仙',
};
export const QUERY_BY_ID: Record<string, string> = {};

/** How many search results to try before giving up on a source. A single
 * work can be locked or deleted; the source is still fine if another reads. */
export const MAX_WORKS_TRIED = 3;

export class BotCheckError extends Error {
  constructor(public url: string, public status: number) {
    super(`bot check / Cloudflare challenge at ${url} (HTTP ${status}) — not bypassed`);
    this.name = 'BotCheckError';
  }
}

export interface SourceReport {
  id: string;
  name: string;
  ok: boolean;
  query: string;
  checks: {
    search: CheckResult | null;
    details: CheckResult | null;
    length: CheckResult | null;
    clean: CheckResult | null;
  };
  /** First failing stage and why (null when ok). */
  failure: string | null;
  work?: { id: string; title: string; chapters: number; chapterUrl?: string; chapterTitles?: string[] };
  excerpt?: string;
  /** Full chapter text, for the checker; not written to the JSON report. */
  sampleText?: string;
  notes: string[];
  durationMs: number;
}

export function queryFor(doc: SourceDoc): string {
  const lang = (doc.lang ?? 'en').toLowerCase().split('-')[0];
  return QUERY_BY_ID[doc.id] ?? QUERY_BY_LANG[lang] ?? QUERY_BY_LANG.en;
}

function errText(err: unknown): string {
  if (err instanceof BotCheckError) {
    return `blocked: ${err.message}`;
  }
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const why = cause instanceof Error ? ` (${cause.name}: ${cause.message})` : '';
    return `${err.name}: ${err.message}${why}`;
  }
  return String(err);
}

interface Chapter1 {
  title: string;
  chapterCount: number;
  /** First ten and last chapter titles, in the order the reader shows them. */
  chapterTitles?: string[];
  chapterUrl?: string;
  paragraphs: string[];
}

function sampleTitles(titles: string[]): string[] {
  return titles.length <= 11 ? titles : [...titles.slice(0, 10), `… (${titles.length - 11} more)`, titles[titles.length - 1]];
}

/** Details + chapter list + first chapter, the way the app's dslSource does it. */
async function readFirstChapter(engine: Engine, doc: SourceDoc, rawId: string, deps: Deps): Promise<Chapter1> {
  const caps = doc.capabilities;
  const run = (cap: string, vars: Record<string, string | number>) =>
    engine.runPipeline(doc, caps[cap], vars, deps) as Promise<PipelineOutput>;

  let title = '';
  if (caps.details) {
    const d = await run('details', { 'item.id': rawId });
    title = d.as === 'work' ? d.work.title : '';
  }

  if (caps.chapters && caps.chapterContent) {
    const list = await run('chapters', { 'item.id': rawId });
    const refs = list.as === 'chapters' ? list.chapters : [];
    const first = refs[0];
    if (!first) {
      return { title, chapterCount: 0, paragraphs: [] };
    }
    if (first.locked) {
      throw new Error('first chapter is locked');
    }
    const prose = await run('chapterContent', { 'chapter.url': first.url ?? '', 'item.id': rawId });
    return {
      title,
      chapterCount: refs.length,
      chapterTitles: sampleTitles(refs.map((r) => r.title)),
      chapterUrl: first.url,
      paragraphs: prose.as === 'prose' ? prose.paragraphs : [],
    };
  }

  if (caps.content) {
    const out = await run('content', { 'item.id': rawId });
    if (out.as !== 'epub') {
      throw new Error(`content pipeline emitted "${out.as}", not an EPUB`);
    }
    const story = await engine.parseEpub(out.bytes, `${rawId}.epub`);
    // Whole-book EPUBs open with front matter (title page, licence header);
    // "first chapter" here is the first one the reader would show with prose.
    const firstReal = story.chapters.find((c) => chapterText(c.paragraphs).length > 0);
    return {
      title: title || story.title,
      chapterCount: story.chapters.length,
      chapterTitles: sampleTitles(story.chapters.map((c) => c.title)),
      chapterUrl: firstReal ? `epub#${firstReal.number}` : undefined,
      paragraphs: firstReal?.paragraphs ?? [],
    };
  }

  throw new Error('source declares neither chapters+chapterContent nor content');
}

export async function runSource(engine: Engine, raw: unknown, deps: Deps): Promise<SourceReport> {
  const started = Date.now();
  const rawId = (raw as { id?: string })?.id ?? '?';
  const report: SourceReport = {
    id: rawId,
    name: (raw as { name?: string })?.name ?? rawId,
    ok: false,
    query: '',
    checks: { search: null, details: null, length: null, clean: null },
    failure: null,
    notes: [],
    durationMs: 0,
  };
  const done = (failure: string | null): SourceReport => ({
    ...report,
    ok: failure === null,
    failure,
    durationMs: Date.now() - started,
  });

  let doc: SourceDoc;
  try {
    doc = engine.validateSource(raw);
  } catch (err) {
    return done(`validate: ${errText(err)}`);
  }
  report.query = queryFor(doc);

  let results: { id: string; title: string }[] = [];
  try {
    const out = await engine.runPipeline(doc, doc.capabilities.search, { query: report.query, page: 1 }, deps);
    results = out.as === 'results' ? out.results : [];
  } catch (err) {
    report.checks.search = { ok: false, detail: errText(err) };
    return done(`search: ${errText(err)}`);
  }
  report.checks.search = checkSearch(results.length);
  if (!report.checks.search.ok) {
    return done(`search: ${report.checks.search.detail}`);
  }

  let firstFailure = '';
  for (const result of results.slice(0, MAX_WORKS_TRIED)) {
    let ch: Chapter1;
    try {
      ch = await readFirstChapter(engine, doc, result.id, deps);
    } catch (err) {
      const why = `work ${result.id}: ${errText(err)}`;
      firstFailure ||= why;
      report.notes.push(why);
      report.checks.details = report.checks.details ?? { ok: false, detail: errText(err) };
      if (err instanceof BotCheckError) {
        break; // the whole site is gated; more works won't help
      }
      continue;
    }
    const details = checkDetails(ch.title, ch.chapterCount);
    const text = chapterText(ch.paragraphs);
    const length = checkLength(text);
    const clean = checkClean(ch.paragraphs);
    report.checks = { search: report.checks.search, details, length, clean };
    report.work = {
      id: result.id,
      title: ch.title,
      chapters: ch.chapterCount,
      chapterUrl: ch.chapterUrl,
      chapterTitles: ch.chapterTitles,
    };
    report.excerpt = text.slice(0, 200);
    report.sampleText = text;
    const failed = (['details', 'length', 'clean'] as const).find((k) => !report.checks[k]!.ok);
    if (!failed) {
      return done(null);
    }
    const why = `${failed}: ${report.checks[failed]!.detail} (work ${result.id})`;
    firstFailure ||= why;
    report.notes.push(why);
  }
  return done(firstFailure || 'no work could be read');
}
