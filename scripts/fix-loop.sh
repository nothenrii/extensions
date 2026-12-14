#!/usr/bin/env bash
# Nightly source fix loop. NEVER merges anything.
#
#   scripts/fix-loop.sh                 # smoke all sources, try to fix each failure
#   scripts/fix-loop.sh zongheng        # only these ids
#   PUSH=1 scripts/fix-loop.sh          # also push each fix/source-<id> branch (default: local only)
#
# For each failed source:
#   1. skip it if the failure is a bot check, rate limit or login wall (rule 7: stop and note, never bypass)
#   2. branch fix/source-<id> from the current HEAD
#   3. run /omnia-create-source in "fix the <id> source" mode (headless `claude -p`)
#   4. rerun the smoke test for that id
#   5. run the read-only source-checker on the new sample
#   6. commit with the before/after in the body; push the branch only if PUSH=1
# Then return to the starting branch. No PR, no merge, never main.
#
# Env:
#   DATE              night to name reports by (default: today, UTC)
#   OMNIA_READER_DIR  omniaReader checkout (default ../mugenPage, else ../omniaReader)
#   SKILL             omnia-create-source SKILL.md (default ~/.claude/skills/omnia-create-source/SKILL.md)
#   PUSH              1 to push fix branches to origin (default 0)
#   CLAUDE            claude binary (default: claude)

set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
DATE="${DATE:-$(date -u +%F)}"
PUSH="${PUSH:-0}"
CLAUDE="${CLAUDE:-claude}"
SKILL="${SKILL:-$HOME/.claude/skills/omnia-create-source/SKILL.md}"
if [[ -z "${OMNIA_READER_DIR:-}" ]]; then
  for d in ../mugenPage ../omniaReader; do
    [[ -f "$d/apps/reader/src/api/dsl/interpreter.ts" ]] && OMNIA_READER_DIR="$(cd "$d" && pwd)" && break
  done
fi
export OMNIA_READER_DIR
TOOL="node $OMNIA_READER_DIR/apps/reader/scripts/source-tool/cli.mjs"
LOG="review/fix-loop-$DATE.log"
mkdir -p review
log() { echo "[$(date -u +%T)] $*" | tee -a "$LOG"; }

start_branch="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$start_branch" == "main" || "$start_branch" == "master" ]]; then
  echo "Refusing to run on $start_branch: fix branches would fork from the live list. Switch to a work branch." >&2
  exit 2
fi
if [[ -n "$(git status --porcelain -- sources index.min.json)" ]]; then
  echo "sources/ or index.min.json has uncommitted changes; commit or stash first." >&2
  exit 2
fi

entry() { # entry <report.json> <id> -> one-line summary of that source's smoke result
  node -e '
    const r = require(process.argv[1]).sources.find((s) => s.id === process.argv[2]);
    if (!r) { console.log("not run"); process.exit(0); }
    const c = (k) => (r.checks[k] ? (r.checks[k].ok ? "ok" : "FAIL") : "-");
    console.log(`${r.ok ? "PASS" : "FAIL"} search=${c("search")} details=${c("details")} length=${c("length")} clean=${c("clean")}` +
      (r.failure ? ` | ${r.failure}` : "") + (r.work ? ` | work ${r.work.id}: ${r.work.chapters} chapters` : ""));
  ' "$REPO/$1" "$2"
}

log "smoke (before) DATE=$DATE engine=$OMNIA_READER_DIR"
npx tsx scripts/smoke.ts --date "$DATE" "$@" >>"$LOG" 2>&1 || true
BEFORE="review/smoke-$DATE.json"
cp "$BEFORE" "review/smoke-$DATE.before.json"
mapfile -t FAILED < <(node -e 'for (const s of require(process.argv[1]).failed) console.log(s)' "$REPO/$BEFORE")
log "failed: ${FAILED[*]:-none}"

for id in "${FAILED[@]}"; do
  before="$(entry "review/smoke-$DATE.before.json" "$id")"
  if grep -Eqi 'bot check|limiting requests|HTTP 429|log ?in|sign ?in|captcha' <<<"$before"; then
    log "$id: SKIP (bot check / rate limit / login: stop and note, not fixable headless) | $before"
    continue
  fi
  branch="fix/source-$id"
  if git rev-parse --verify --quiet "$branch" >/dev/null; then
    log "$id: SKIP ($branch already exists; review it first)"
    continue
  fi
  git switch -q -c "$branch"
  log "$id: fixing on $branch | before: $before"

  # Prompts go on stdin: --allowedTools takes a variable number of values and
  # would swallow a trailing prompt argument.
  printf '%s\n' "Fix the $id source, it stopped working. Follow the omnia-create-source skill at $SKILL in repair mode.
Paths on this machine: app = $OMNIA_READER_DIR, extensions repo = $REPO, tool = $TOOL.
The nightly smoke test (npx tsx scripts/smoke.ts $id) reported: $before
Edit only sources/$id.json, then publish it with: $TOOL add sources/$id.json --repo $REPO --replace
Do not commit, push, or ask questions. If the site shows a bot check, CAPTCHA or login wall, change nothing and reply BLOCKED with the reason." |
  "$CLAUDE" -p --permission-mode acceptEdits \
    --allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Bash(node:*)" "Bash(npx tsx:*)" "Bash(curl:*)" "Bash(git diff:*)" "Bash(git status:*)" \
    >>"$LOG" 2>&1 || log "$id: claude exited non-zero"

  if [[ -z "$(git status --porcelain -- "sources/$id.json")" ]]; then
    log "$id: no change made; deleting the empty $branch"
    git switch -q "$start_branch"
    git branch -q -D "$branch"
    continue
  fi
  if [[ -n "$(git status --porcelain | grep -vE " (sources/$id\.json|index\.min\.json|review/.*)$")" ]]; then
    log "$id: fixer touched files outside sources/$id.json + index.min.json; discarding"
    git status --porcelain >>"$LOG"
    git checkout -q -- . && git switch -q "$start_branch" && git branch -q -D "$branch"
    continue
  fi

  npx tsx scripts/smoke.ts --date "$DATE" "$id" >>"$LOG" 2>&1 || true
  after="$(entry "review/smoke-$DATE.json" "$id")"
  log "$id: after: $after"

  printf '%s\n' "You are the source-checker agent. Read agents/source-checker.md (or .claude/agents/source-checker.md) and follow it exactly. Source id: $id. Date: $DATE." |
  "$CLAUDE" -p --allowedTools "Read" "Bash" \
    >>"$LOG" 2>&1 || true
  verdict="$(head -1 "review/verdicts/$DATE/$id.txt" 2>/dev/null || echo 'NO VERDICT')"
  log "$id: checker: $verdict"

  npm test >>"$LOG" 2>&1 || { log "$id: npm test failed; not committing"; git checkout -q -- . ; git switch -q "$start_branch"; git branch -q -D "$branch"; continue; }
  git add "sources/$id.json" index.min.json
  git commit -q -F - <<EOF
fix: repair $id source

Nightly fix loop ($DATE), via /omnia-create-source "fix the $id source".

Before: $before
After:  $after
Checker: $verdict
$(sed -n '2,$p' "review/verdicts/$DATE/$id.txt" 2>/dev/null)

Not merged. Review the diff and the checker verdict before merging.
EOF
  log "$id: committed $(git rev-parse --short HEAD) on $branch"
  if [[ "$PUSH" == "1" ]]; then
    git push -q origin "$branch" && log "$id: pushed $branch (no PR, no merge)"
  fi
  git switch -q "$start_branch"
done

# The per-id reruns overwrote smoke-$DATE.json with one source; put the full run back.
cp "review/smoke-$DATE.before.json" "$BEFORE"
log "done"
