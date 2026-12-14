/**
 * Loads the reader app's own source engine (omniaReader/apps/reader) instead of
 * copying it. Point OMNIA_READER_DIR at the omniaReader checkout:
 *   - Henry's Mac:  ../omniaReader   (sibling of this repo)
 *   - Grok Bot box: ../mugenPage     (same repo, different clone name)
 * The checkout needs its dependencies installed (`npm ci` at its root) for
 * node-html-parser, tldts and jszip.
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface FetchRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  userAgent?: string;
  binary?: boolean;
  charset?: string;
}
export interface FetchResponse {
  status: number;
  finalUrl: string;
  headers?: Record<string, string>;
  body?: string;
  bytes?: ArrayBuffer;
}
export interface Deps {
  fetch(req: FetchRequest): Promise<FetchResponse>;
}

/** Loose view of a validated SourceDoc: only what the smoke test touches. */
export interface SourceDoc {
  id: string;
  name: string;
  lang?: string;
  baseUrl: string;
  userAgent?: string;
  rateLimit?: { perHost?: number };
  capabilities: Record<string, unknown> & { search: unknown };
}

export type PipelineOutput =
  | { as: 'results'; results: { id: string; title: string; url: string }[] }
  | { as: 'work'; work: { title: string; author?: string } }
  | { as: 'chapters'; chapters: { index: number; title: string; url?: string; locked?: boolean }[] }
  | { as: 'prose'; paragraphs: string[] }
  | { as: 'epub'; bytes: ArrayBuffer; filename?: string };

export interface Engine {
  dir: string;
  validateSource(raw: unknown): SourceDoc;
  runPipeline(src: SourceDoc, pipeline: unknown, vars: Record<string, string | number>, deps: Deps): Promise<PipelineOutput>;
  looksChallenged(status: number, body: string | undefined): boolean;
  parseEpub(bytes: ArrayBuffer, filename: string): Promise<{ title: string; chapters: { number: number; title: string; paragraphs: string[] }[] }>;
}

export function engineDir(): string {
  const fromEnv = process.env.OMNIA_READER_DIR;
  const candidates = fromEnv
    ? [resolve(fromEnv)]
    : [resolve(REPO_ROOT, '..', 'mugenPage'), resolve(REPO_ROOT, '..', 'omniaReader')];
  const found = candidates.find((d) => existsSync(resolve(d, 'apps/reader/src/api/dsl/interpreter.ts')));
  if (!found) {
    throw new Error(
      `Reader engine not found (looked in ${candidates.join(', ')}). Set OMNIA_READER_DIR to the omniaReader checkout.`,
    );
  }
  return found;
}

export async function loadEngine(dir = engineDir()): Promise<Engine> {
  const api = resolve(dir, 'apps/reader/src/api');
  const load = (rel: string) => import(pathToFileURL(resolve(api, rel)).href);
  const [validate, interpreter, cloudflare, epub] = await Promise.all([
    load('dsl/validate.ts'),
    load('dsl/interpreter.ts'),
    load('cloudflare.ts'),
    load('epubImport.ts'),
  ]);
  return {
    dir,
    validateSource: validate.validateSource,
    runPipeline: interpreter.runPipeline,
    looksChallenged: cloudflare.looksChallenged,
    parseEpub: epub.parseEpub,
  };
}
