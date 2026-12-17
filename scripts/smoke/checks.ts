/**
 * Pure checks for the source smoke test. No network, no engine import, so
 * they run offline in the unit tests (checks.test.ts).
 */

export const MIN_CHAPTER_CHARS = 2000;

export interface CheckResult {
  ok: boolean;
  detail: string;
}

/** Text that means we got a bot check / JS wall instead of the chapter. */
const BLOCK_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /just a moment\.{0,3}/i, label: 'Cloudflare "Just a moment"' },
  { re: /attention required!?\s*\|?\s*cloudflare/i, label: 'Cloudflare "Attention Required"' },
  { re: /checking (if the site connection is secure|your browser)/i, label: 'Cloudflare browser check' },
  { re: /verify(ing)? you are (a )?human/i, label: 'human verification' },
  { re: /cf-chl-|__cf_chl_|challenge-platform/i, label: 'Cloudflare challenge markup' },
  { re: /(please )?enable javascript( and cookies)?( to continue)?/i, label: '"enable JavaScript" page' },
  { re: /you need to enable javascript to run this app/i, label: '"enable JavaScript" page' },
  { re: /ray id:\s*[0-9a-f]{8,}/i, label: 'Cloudflare Ray ID' },
];

/** Short lines that are site navigation, not prose. */
const NAV_RE =
  /^(?:<<?|«|‹)?\s*(?:next(?: chapter| page)?|prev(?:ious)?(?: chapter| page)?|table of contents|contents|index|back(?: to top)?|home|chapter list|report|share|comments?|bookmark|login|log in|sign in|sign up|menu)\s*(?:>>?|»|›)?$/i;

export function checkSearch(count: number): CheckResult {
  return count >= 1
    ? { ok: true, detail: `${count} result(s)` }
    : { ok: false, detail: 'search returned 0 results' };
}

export function checkDetails(title: string | undefined, chapterCount: number): CheckResult {
  const problems: string[] = [];
  if (!title || !title.trim()) {
    problems.push('no title');
  }
  if (chapterCount < 1) {
    problems.push('empty chapter list');
  }
  return problems.length === 0
    ? { ok: true, detail: `title "${title!.trim().slice(0, 60)}", ${chapterCount} chapter(s)` }
    : { ok: false, detail: problems.join('; ') };
}

export function chapterText(paragraphs: string[]): string {
  return paragraphs.map((p) => p.trim()).filter(Boolean).join('\n\n');
}

export function checkLength(text: string, min = MIN_CHAPTER_CHARS): CheckResult {
  const n = [...text].length;
  return n > min
    ? { ok: true, detail: `${n} chars` }
    : { ok: false, detail: `${n} chars (need > ${min})` };
}

/** Bot-check / JS-wall text anywhere in the chapter. */
export function findBlockMarkers(text: string): string[] {
  // Only look at the head and tail: a story can mention JavaScript, but a
  // block page is short and the marker sits near the start or end.
  const probe = text.length > 6000 ? `${text.slice(0, 3000)}\n${text.slice(-3000)}` : text;
  return [...new Set(BLOCK_PATTERNS.filter((p) => p.re.test(probe)).map((p) => p.label))];
}

/** Navigation lines that repeat (e.g. "Next Chapter" top and bottom), or any
 * short line repeated three or more times. Scene breaks (no letters) are fine. */
export function findRepeatedBoilerplate(paragraphs: string[]): string[] {
  const counts = new Map<string, number>();
  for (const raw of paragraphs) {
    const p = raw.trim().replace(/\s+/g, ' ');
    if (!p || !/\p{L}/u.test(p) || p.length > 80) {
      continue;
    }
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const found: string[] = [];
  for (const [p, n] of counts) {
    if ((n >= 2 && NAV_RE.test(p)) || n >= 3) {
      found.push(`"${p}" x${n}`);
    }
  }
  return found;
}

export function checkClean(paragraphs: string[]): CheckResult {
  const text = chapterText(paragraphs);
  const blocks = findBlockMarkers(text);
  const nav = findRepeatedBoilerplate(paragraphs);
  const issues = [...blocks.map((b) => `block page: ${b}`), ...nav.map((n) => `repeated nav: ${n}`)];
  return issues.length === 0 ? { ok: true, detail: 'clean' } : { ok: false, detail: issues.join('; ') };
}

/** Prose paragraphs (40+ chars) that appear more than once: the scraper
 * caught the same block twice, or a nested selector matched parent and child. */
export function findDuplicateParagraphs(paragraphs: string[]): string[] {
  const counts = new Map<string, number>();
  for (const raw of paragraphs) {
    const p = raw.trim().replace(/\s+/g, ' ');
    if ([...p].length >= 40) {
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
  }
  return [...counts].filter(([, n]) => n > 1).map(([p, n]) => `"${p.slice(0, 60)}…" x${n}`);
}
