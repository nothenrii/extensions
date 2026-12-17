/**
 * Node I/O for the engine: plain HTTP, one request per second per host (the
 * app's pace, or slower if a source asks), and a hard stop on bot checks.
 * It never tries to solve or route around a challenge.
 */

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';
import type { Deps, Engine, FetchRequest, FetchResponse, SourceDoc } from './engine.ts';
import { BotCheckError } from './runSource.ts';

const TIMEOUT_MS = 30_000;
const nextSlot = new Map<string, number>();

async function waitTurn(url: string, intervalMs: number): Promise<void> {
  const host = new URL(url).host;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + intervalMs);
  if (at > now) {
    await new Promise((r) => setTimeout(r, at - now));
  }
}

function headersOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

interface RawResponse {
  status: number;
  finalUrl: string;
  headers: Record<string, string>;
  bytes: ArrayBuffer;
}

/** Some servers (qimao) send header lines with leading whitespace. Phones'
 * native HTTP stacks accept that; Node's fetch (undici) rejects the whole
 * response. Retry those with node:https and its lenient parser. This is only
 * about malformed headers; it has nothing to do with bot checks. */
function isParserError(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string; name?: string } })?.cause;
  return cause?.name === 'HTTPParserError' || /^HPE_/.test(cause?.code ?? '');
}

function lenientRequest(url: string, init: RequestInit & { headers: Record<string, string> }, hops = 5): Promise<RawResponse> {
  return new Promise((resolveP, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'http:' ? httpRequest : httpsRequest)(
      u,
      {
        method: init.method,
        headers: { ...init.headers, 'Accept-Encoding': 'gzip, deflate, br' },
        insecureHTTPParser: true,
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && hops > 0) {
          res.resume();
          resolveP(lenientRequest(new URL(res.headers.location, u).toString(), init, hops - 1));
          return;
        }
        const enc = String(res.headers['content-encoding'] ?? '');
        let stream: Readable = res;
        if (enc.includes('gzip')) stream = res.pipe(createGunzip());
        else if (enc.includes('br')) stream = res.pipe(createBrotliDecompress());
        else if (enc.includes('deflate')) stream = res.pipe(createInflate());
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('error', reject);
        stream.on('end', () => {
          const buf = Buffer.concat(chunks);
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
          }
          resolveP({ status, finalUrl: url, headers, bytes: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout after ${TIMEOUT_MS}ms`)));
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

async function rawFetch(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<RawResponse> {
  try {
    const res = await fetch(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, finalUrl: res.url || url, headers: headersOf(res), bytes: await res.arrayBuffer() };
  } catch (err) {
    if (isParserError(err)) {
      return lenientRequest(url, init);
    }
    throw err;
  }
}

export function makeNodeDeps(engine: Engine, source: SourceDoc): Deps {
  const perSecond = source.rateLimit?.perHost;
  const intervalMs = perSecond !== undefined && perSecond < 1 ? Math.round(1000 / perSecond) : 1000;
  return {
    async fetch(req: FetchRequest): Promise<FetchResponse> {
      await waitTurn(req.url, intervalMs);
      const res = await rawFetch(req.url, {
        method: req.method ?? 'GET',
        headers: {
          'User-Agent': req.userAgent ?? source.userAgent ?? 'Mozilla/5.0',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(req.headers ?? {}),
        },
        body: req.body,
      });
      const base = { status: res.status, finalUrl: res.finalUrl, headers: res.headers };
      if (req.binary) {
        return { ...base, bytes: res.bytes };
      }
      const body = new TextDecoder(req.charset ?? 'utf-8').decode(res.bytes);
      if (engine.looksChallenged(res.status, body)) {
        throw new BotCheckError(req.url, res.status);
      }
      return { ...base, body };
    },
  };
}
