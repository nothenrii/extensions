#!/usr/bin/env bash
# clear-verdict.sh — Claude Code PostToolUse hook on Edit|Write|MultiEdit|NotebookEdit (verify-kit).
#
# Reads the hook JSON on stdin. If the edited path (tool_input.file_path or
# tool_input.notebook_path) is NOT inside <project>/review/, the work changed after
# the checker looked at it, so every stale verdict is deleted:
#   - review/verdict*.txt
#   - every path / glob listed under "verdicts" in verify.config.json (if present)
# An Edit/Write that targets a verdict file itself deletes that file: only the
# checker subagent (tools: Read, Bash) writes verdicts, via Bash.
# Other edits inside review/ (notes, proposals) leave verdicts alone.
#
# Project dir: $CLAUDE_PROJECT_DIR, else stdin "cwd", else $PWD. Always exits 0
# (a cleanup hook must never block the tool call). Requires: bash, node.

set -uo pipefail

INPUT=""
if [ ! -t 0 ]; then
  INPUT="$(cat || true)"
fi

node -e '
  const fs = require("fs"), path = require("path");
  let input = {};
  try { input = JSON.parse(process.argv[1] || "{}"); } catch { process.exit(0); }
  const ti = input.tool_input || {};
  const edited = ti.file_path || ti.notebook_path || ti.path;
  if (!edited || typeof edited !== "string") process.exit(0);

  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const real = (p) => {
    // realpath of the longest existing ancestor, so deleted/new files still resolve.
    let cur = path.resolve(p), rest = [];
    while (true) {
      try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
      catch { const parent = path.dirname(cur); if (parent === cur) return path.resolve(p); rest.push(path.basename(cur)); cur = parent; }
    }
  };
  const root = real(projectDir);
  const reviewDir = path.join(root, "review");
  const target = real(path.isAbsolute(edited) ? edited : path.join(root, edited));
  const toDelete = new Set();
  try {
    for (const f of fs.readdirSync(reviewDir)) {
      if (/^verdict.*\.txt$/i.test(f)) toDelete.add(path.join(reviewDir, f));
    }
  } catch {}

  // Also clear verdicts named in verify.config.json (literal paths and simple globs).
  const globToRe = (g) => new RegExp("^" + g.split("/").map(seg =>
    seg.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join("/") + "$");
  const walk = (dir, depth, out) => {
    if (depth > 6) return;
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue; // like bash globs: no dotfiles
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1, out); else out.push(p);
    }
  };
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, "verify.config.json"), "utf8"));
    for (const v of Array.isArray(cfg.verdicts) ? cfg.verdicts : []) {
      if (typeof v !== "string") continue;
      if (/[*?[]/.test(v)) {
        const re = globToRe(v.replace(/^\.\//, ""));
        const base = path.join(root, v.split("/").filter((s, i, a) => i < a.findIndex(x => /[*?[]/.test(x))).join("/"));
        const files = []; walk(base, 0, files);
        for (const f of files) if (re.test(path.relative(root, f))) toDelete.add(f);
      } else {
        toDelete.add(path.resolve(root, v));
      }
    }
  } catch {}

  // Never delete the Stop hook bookkeeping files, whatever glob the config uses.
  for (const keep of [".rounds", "ESCALATE.md", "shadow.log"]) toDelete.delete(path.join(reviewDir, keep));
  const lc = (x) => x.toLowerCase(); // case-insensitive filesystems (macOS): review/Verdict.txt == review/verdict.txt
  const isVerdict = (f) => [...toDelete].some((d) => lc(d) === lc(f)) ||
    (lc(path.dirname(f)) === lc(reviewDir) && /^verdict.*\.txt$/i.test(path.basename(f)));

  // Checkers write verdicts with Bash. An Edit/Write ON a verdict file is a self-written verdict: remove it.
  if (isVerdict(target)) {
    try { fs.unlinkSync(target); } catch {}
    console.error("clear-verdict: deleted " + path.relative(root, target) + ": verdicts are written by the checker subagent (Bash), never via Edit/Write");
    process.exit(0);
  }
  if (lc(target) === lc(reviewDir) || lc(target).startsWith(lc(reviewDir) + path.sep)) process.exit(0);

  for (const f of toDelete) {
    try { fs.unlinkSync(f); console.error("clear-verdict: deleted stale " + path.relative(root, f) + " (edited " + path.relative(root, target) + ")"); }
    catch {}
  }
' "$INPUT"
exit 0
