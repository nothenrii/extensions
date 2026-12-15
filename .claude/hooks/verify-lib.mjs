#!/usr/bin/env node
// verify-lib.mjs — helpers for require-verdict.sh (verify-kit). Node >= 22, no deps.
//
//   node verify-lib.mjs parse <verify.config.json>
//       cwd = project dir. Prints "<max_rounds>\n<mode>\n" then NUL-terminated records:
//         G<cmd>      gate to run
//         V<path>     verdict path or glob to check
//         S<message>  gate skipped by when_changed (log it)
//         N<message>  note for stderr
//         E<message>  config error (counts as a failure)
//         A<message>  top-level when_changed matched nothing: skip everything
//       Always exits 0 so the mode is known even when the config is broken.
//
//   node verify-lib.mjs shadow <review/shadow.log> <max_rounds> <all_skipped 0|1>
//       stdin: NUL-terminated "F<failure>" / "S<skipped>" records.
//       Appends one JSON line to the log and prints a one-line summary on stdout.
//       Never touches review/.rounds or review/ESCALATE.md.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MODES = ['shadow', 'gate'];
export const DEFAULT_MODE = 'shadow';

/** Mode: env VERIFY_MODE wins, then config "mode", then shadow. */
export function resolveMode(envValue, configValue) {
  const notes = [];
  const errors = [];
  const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v);
  let cfgMode;
  if (configValue !== undefined) {
    if (MODES.includes(norm(configValue))) cfgMode = norm(configValue);
    else errors.push(`"mode" must be "shadow" or "gate" (got ${JSON.stringify(configValue)})`);
  }
  if (envValue !== undefined && envValue !== '') {
    if (MODES.includes(norm(envValue))) return { mode: norm(envValue), source: 'env', notes, errors };
    notes.push(`VERIFY_MODE=${JSON.stringify(envValue)} is not shadow|gate; ignoring it`);
  }
  if (cfgMode) return { mode: cfgMode, source: 'config', notes, errors };
  return { mode: DEFAULT_MODE, source: 'default', notes, errors };
}

/** Glob -> RegExp over a project-relative path. ** spans directories, * and ? stay inside one segment. */
export function globToRegExp(glob) {
  let g = glob.trim().replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  if (!/[*?[]/.test(g)) {
    // A plain path matches itself or anything under it ("src" == "src/**").
    const lit = g.replace(/[.+^${}()|\\[\]*?]/g, '\\$&');
    return new RegExp(`^${lit}(?:/.*)?$`);
  }
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = g.indexOf(']', i + 2);
      if (end === -1) { re += '\\['; continue; }
      let cls = g.slice(i + 1, end);
      if (cls.includes('[') || /^!?\]/.test(g.slice(i + 1))) {
        throw new Error(`unsupported glob ${JSON.stringify(glob)} (POSIX classes and a leading ] are not supported)`);
      }
      if (cls.startsWith('!')) cls = '^' + cls.slice(1);
      re += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = end;
    } else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`); }
  catch (e) { throw new Error(`unsupported glob ${JSON.stringify(glob)} (${e.message})`); }
}

export function matchesAny(files, globs) {
  const res = globs.map(globToRegExp);
  return files.some((f) => res.some((r) => r.test(f)));
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw new Error(`git not runnable: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r.stdout;
}
const tryGit = (args, cwd) => { try { return git(args, cwd); } catch { return null; } };
const nulList = (s) => (s || '').split('\0').filter(Boolean);

/**
 * Files changed in this work, relative to cwd:
 *   diff of the working tree against $VERIFY_BASE, else merge-base(HEAD, origin/HEAD), else
 *   merge-base(HEAD, @{upstream}); plus untracked (not ignored) files.
 * Throws (caller then runs every gate) if this is not a git work tree, VERIFY_BASE is not a commit,
 * or there is no base at all.
 */
export function changedFiles(cwd, env = process.env) {
  git(['rev-parse', '--is-inside-work-tree'], cwd);
  let base = null;
  let baseDesc = '';
  const wanted = (env.VERIFY_BASE || '').trim();
  if (wanted) {
    const sha = tryGit(['rev-parse', '--verify', '--quiet', `${wanted}^{commit}`], cwd);
    if (!sha) throw new Error(`VERIFY_BASE=${wanted} is not a commit`);
    base = sha.trim();
    baseDesc = `VERIFY_BASE=${wanted}`;
  } else {
    for (const ref of ['origin/HEAD', '@{upstream}']) {
      const mb = tryGit(['merge-base', 'HEAD', ref], cwd);
      if (mb && mb.trim()) { base = mb.trim(); baseDesc = `merge-base with ${ref}`; break; }
    }
    // Diffing against HEAD would hide work already committed in this session: fail safe instead.
    if (!base) throw new Error('no base to diff against: set VERIFY_BASE, or give the branch an origin/HEAD or upstream');
  }
  const files = new Set();
  // --no-renames: a move out of a watched path must show the old path too.
  for (const f of nulList(git(['diff', '--no-renames', '--name-only', '-z', '--relative', base, '--'], cwd))) files.add(f);
  for (const f of nulList(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd))) files.add(f);
  return { files: [...files].sort(), base: baseDesc };
}

const isStrList = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string' && s.trim() !== '');

/** Validate + plan a config. Returns { maxRounds, mode, records: [[kind, text], ...] }. */
export function plan(config, { cwd = process.cwd(), env = process.env, getChanged = changedFiles } = {}) {
  const records = [];
  const c = config && typeof config === 'object' && !Array.isArray(config) ? config : null;
  const m = resolveMode(env.VERIFY_MODE, c ? c.mode : undefined);
  for (const n of m.notes) records.push(['N', n]);
  if (!c) return { maxRounds: 3, mode: m.mode, records: [...records, ['E', 'verify.config.json must be a JSON object']] };

  const errors = [...m.errors];
  const gates = [];
  if (c.gates !== undefined) {
    if (!Array.isArray(c.gates)) errors.push('"gates" must be an array');
    else c.gates.forEach((g, i) => {
      if (typeof g === 'string' && g.trim() !== '') gates.push({ cmd: g });
      else if (g && typeof g === 'object' && !Array.isArray(g) && typeof g.cmd === 'string' && g.cmd.trim() !== '') {
        if (g.when_changed !== undefined && !isStrList(g.when_changed)) {
          errors.push(`gates[${i}].when_changed must be a non-empty array of non-empty glob strings`);
        } else gates.push({ cmd: g.cmd, when_changed: g.when_changed });
      } else errors.push(`gates[${i}] must be a non-empty string or {"cmd": "...", "when_changed": [...]}`);
    });
  }
  let verdicts = [];
  if (c.verdicts !== undefined) {
    if (!Array.isArray(c.verdicts) || c.verdicts.some((s) => typeof s !== 'string' || s.trim() === '')) {
      errors.push('"verdicts" must be an array of non-empty strings');
    } else verdicts = c.verdicts;
  }
  if (c.when_changed !== undefined && !isStrList(c.when_changed)) {
    errors.push('"when_changed" must be a non-empty array of non-empty glob strings');
  }
  for (const globs of [c.when_changed, ...gates.map((g) => g.when_changed)]) {
    if (!isStrList(globs)) continue;
    for (const gl of globs) { try { globToRegExp(gl); } catch (e) { errors.push(e.message); } }
  }
  const max = c.max_rounds === undefined ? 3 : c.max_rounds;
  if (!Number.isInteger(max) || max < 1) errors.push('max_rounds must be an integer >= 1');
  const maxRounds = Number.isInteger(max) && max >= 1 ? max : 3;
  if (errors.length) {
    return { maxRounds, mode: m.mode, records: [...records, ...errors.map((e) => ['E', `invalid verify.config.json: ${e}`])] };
  }

  const needChanged = isStrList(c.when_changed) || gates.some((g) => g.when_changed);
  let changed = null;
  if (needChanged) {
    try {
      changed = getChanged(cwd, env);
    } catch (e) {
      records.push(['N', `when_changed: cannot list changed files (${e.message}); running every gate`]);
    }
  }
  const fmt = (globs) => globs.join(', ');
  if (changed && isStrList(c.when_changed) && !matchesAny(changed.files, c.when_changed)) {
    records.push(['A', `nothing to verify: no changed file matches when_changed [${fmt(c.when_changed)}] (${changed.files.length} changed vs ${changed.base})`]);
    return { maxRounds, mode: m.mode, records };
  }
  for (const g of gates) {
    if (changed && g.when_changed && !matchesAny(changed.files, g.when_changed)) {
      records.push(['S', `SKIPPED gate: ${g.cmd} (no changed file matches [${fmt(g.when_changed)}]; ${changed.files.length} changed vs ${changed.base})`]);
    } else records.push(['G', g.cmd]);
  }
  for (const v of verdicts) records.push(['V', v]);
  return { maxRounds, mode: m.mode, records };
}

/**
 * Shadow bookkeeping, derived from the log itself so review/.rounds is never touched:
 * the would-be round counter is the run of consecutive would-block lines at the end of the log
 * (a would-escalate line means the counter was already at the cap).
 */
export function shadowEntry({ prevLines, maxRounds, failures, skipped, allSkipped, now = new Date() }) {
  let prev = 0;
  for (let i = prevLines.length - 1; i >= 0; i--) {
    let e; try { e = JSON.parse(prevLines[i]); } catch { continue; }
    if (e.would_escalate) { prev = maxRounds; break; }
    if (e.would_exit === 2) prev++; else break;
  }
  const entry = { ts: now.toISOString(), mode: 'shadow', would_exit: 0, would_escalate: false, reasons: failures, rounds: 0, max_rounds: maxRounds };
  if (skipped.length) entry.skipped = skipped;
  if (allSkipped) {
    entry.nothing_to_verify = true;
    entry.rounds = prev;
  } else if (failures.length) {
    if (prev >= maxRounds) { entry.would_escalate = true; entry.rounds = prev; }
    else { entry.would_exit = 2; entry.rounds = prev + 1; }
  }
  return entry;
}

function cmdParse(configPath) {
  let config;
  let parseError = null;
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (e) { parseError = e.message; }
  let out;
  if (parseError) {
    // Unparsable config: keep gate mode if the text asked for it, so breaking the JSON can't switch enforcement off.
    let raw = '';
    try { raw = fs.readFileSync(configPath, 'utf8'); } catch {}
    const m = resolveMode(process.env.VERIFY_MODE, /"mode"\s*:\s*"\s*gate\s*"/i.test(raw) ? 'gate' : undefined);
    out = { maxRounds: 3, mode: m.mode, records: [...m.notes.map((n) => ['N', n]), ['E', `invalid verify.config.json: ${parseError}`]] };
  } else out = plan(config);
  process.stdout.write(`${out.maxRounds}\n${out.mode}\n` + out.records.map(([k, t]) => `${k}${t}\0`).join(''));
}

function cmdShadow(logPath, maxArg, allSkippedArg) {
  const maxRounds = Number.parseInt(maxArg, 10) || 3;
  const recs = nulList(fs.readFileSync(0, 'utf8'));
  const failures = recs.filter((r) => r[0] === 'F').map((r) => r.slice(1));
  const skipped = recs.filter((r) => r[0] === 'S').map((r) => r.slice(1));
  let prevLines = [];
  try { prevLines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(-200); } catch {}
  const entry = shadowEntry({ prevLines, maxRounds, failures, skipped, allSkipped: allSkippedArg === '1' });
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
  const what = entry.would_escalate ? `would ESCALATE (round cap ${maxRounds} reached)`
    : entry.would_exit === 2 ? `would BLOCK (round ${entry.rounds} of ${maxRounds})`
    : entry.nothing_to_verify ? 'nothing to verify' : 'would PASS';
  process.stdout.write(what + '\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'parse') cmdParse(args[0]);
  else if (cmd === 'shadow') cmdShadow(args[0], args[1], args[2]);
  else { console.error('usage: verify-lib.mjs parse <config> | shadow <log> <max_rounds> <all_skipped>'); process.exit(64); }
}
