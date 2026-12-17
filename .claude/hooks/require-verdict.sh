#!/usr/bin/env bash
# require-verdict.sh — Claude Code Stop hook (verify-kit).
#
# Reads <project>/verify.config.json:
#   {"gates": ["npm run lint", ...], "verdicts": ["review/verdict.txt"], "max_rounds": 3}
#
# 1. Runs every gate (shell command, cwd = project dir). Non-zero exit = fail.
# 2. Every verdict path must exist and its first line must start with "PASS".
#    A path containing * ? or [ is a glob: every match must PASS, zero matches = fail.
# 3. Any failure: print reasons to stderr, bump review/.rounds, exit 2 (blocks the stop).
#    Once review/.rounds >= max_rounds: write review/ESCALATE.md and exit 0 so Claude can stop.
# 4. All good: reset review/.rounds, exit 0.
#
# Mode (VERIFY_MODE env, else "mode" in the config, else shadow):
#   gate   = steps 1-4 above.
#   shadow = run everything, ALWAYS exit 0, never touch review/.rounds or ESCALATE.md; append one
#            JSON line per stop to review/shadow.log: {ts, mode, would_exit, would_escalate, reasons[], rounds}.
# when_changed (optional globs, per gate {"cmd","when_changed"} or top-level): a gate whose globs
#   match no changed file is SKIPPED (logged); a top-level miss skips gates AND verdicts.
#   Changed = git diff vs $VERIFY_BASE / merge-base(origin/HEAD | upstream) / HEAD, + untracked.
#   Helpers live in verify-lib.mjs next to this file.
#
# Project dir: $CLAUDE_PROJECT_DIR, else "cwd" from the stdin hook JSON, else $PWD.
# No verify.config.json = nothing to verify = exit 0.
# Requires: bash, node (no jq).

set -uo pipefail

INPUT=""
if [ ! -t 0 ]; then
  INPUT="$(cat || true)"
fi

json_field() { # json_field <json> <dotted.key>  -> prints value or empty
  node -e '
    let v; try { v = JSON.parse(process.argv[1] || "{}"); } catch { process.exit(0); }
    for (const k of process.argv[2].split(".")) { v = (v && typeof v === "object") ? v[k] : undefined; }
    if (v !== undefined && v !== null) process.stdout.write(String(v));
  ' "$1" "$2" 2>/dev/null
}

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-}"
if [ -z "$PROJECT_DIR" ]; then PROJECT_DIR="$(json_field "$INPUT" cwd)"; fi
if [ -z "$PROJECT_DIR" ]; then PROJECT_DIR="$PWD"; fi
if ! cd "$PROJECT_DIR" 2>/dev/null; then
  echo "require-verdict: project dir not found: $PROJECT_DIR (allowing stop)" >&2
  exit 0
fi

CONFIG="verify.config.json"
[ -f "$CONFIG" ] || exit 0

LIB="$(dirname "${BASH_SOURCE[0]}")/verify-lib.mjs"
PARSED="$(mktemp)"
GATE_OUT="$(mktemp)"
trap 'rm -f "$PARSED" "$GATE_OUT"' EXIT

# Parse config (+ mode, + when_changed) with node. Output: max_rounds line, mode line, then
# NUL-separated records G<cmd> / V<path> / S<skipped> / N<note> / E<config error> / A<skip all>.
if ! node "$LIB" parse "$CONFIG" >"$PARSED" 2>/dev/null; then
  # Fail closed: without the helper, honour an explicit mode (env, then a grep of the config); else default shadow.
  FALLBACK_MODE="$(printf '%s' "${VERIFY_MODE:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  case "$FALLBACK_MODE" in
    gate|shadow) ;;
    *) if grep -Eiq '"mode"[[:space:]]*:[[:space:]]*"[[:space:]]*gate[[:space:]]*"' "$CONFIG"; then FALLBACK_MODE=gate; else FALLBACK_MODE=shadow; fi ;;
  esac
  printf '3\n%s\nEverify-lib.mjs failed to run (is node >= 22 installed? is .claude/hooks/verify-lib.mjs present?)\0' "$FALLBACK_MODE" >"$PARSED"
fi

MAX_ROUNDS="$(sed -n 1p "$PARSED" 2>/dev/null)"
[[ "$MAX_ROUNDS" =~ ^[0-9]+$ ]] || MAX_ROUNDS=3
MODE="$(sed -n 2p "$PARSED" 2>/dev/null)"
[ "$MODE" = gate ] || MODE=shadow

FAILURES=()
SKIPPED=()
ALL_SKIPPED=0
VERDICT_DUMP=""

check_verdict_file() { # $1 = relative path
  local f="$1" first
  if [ ! -f "$f" ]; then
    FAILURES+=("verdict missing: $f (run the checker subagent; the worker never writes its own verdict)")
    return
  fi
  first="$(head -n1 "$f" | tr -d '\r')"
  VERDICT_DUMP+=$'\n'"### $f"$'\n```\n'"$(head -n 40 "$f")"$'\n```\n'
  if [[ "$first" != PASS* ]]; then
    FAILURES+=("verdict not PASS: $f (line 1: \"${first:0:120}\")"$'\n'"$(sed -n '2,15p' "$f" | sed 's/^/      /')")
  fi
}

while IFS= read -r -d '' rec; do
  kind="${rec:0:1}"; val="${rec:1}"
  if [ "$ALL_SKIPPED" = 1 ]; then continue; fi
  if [ "$kind" = E ]; then
    FAILURES+=("$val")
  elif [ "$kind" = N ]; then
    echo "require-verdict: $val" >&2
  elif [ "$kind" = S ]; then
    SKIPPED+=("$val")
    echo "require-verdict: $val" >&2
  elif [ "$kind" = A ]; then
    ALL_SKIPPED=1
    echo "require-verdict: $val" >&2
  elif [ "$kind" = G ]; then
    # Output to a file, not a pipe: a gate that backgrounds a child (e.g. a dev server) must not hang the hook.
    bash -c "$val" </dev/null >"$GATE_OUT" 2>&1; code=$?
    out="$(cat "$GATE_OUT")"
    if [ $code -ne 0 ]; then
      if [ -n "${out//[[:space:]]/}" ]; then
        FAILURES+=("gate failed (exit $code): $val"$'\n'"$(printf '%s\n' "$out" | tail -n 20 | sed 's/^/      /')")
      else
        FAILURES+=("gate failed (exit $code): $val (no output)")
      fi
    fi
  elif [ "$kind" = V ]; then
    if [[ "$val" == *[\*\?\[]* ]]; then
      shopt -s nullglob; OLDIFS="$IFS"; IFS=$'\n'
      # shellcheck disable=SC2206
      matches=( $val )
      IFS="$OLDIFS"; shopt -u nullglob
      if [ ${#matches[@]} -eq 0 ]; then
        FAILURES+=("verdict missing: no file matches $val")
      else
        checked=0
        for m in "${matches[@]}"; do
          # Kit bookkeeping files are never verdicts, whatever glob the config uses.
          case "$m" in review/ESCALATE.md|review/shadow.log|./review/ESCALATE.md|./review/shadow.log) continue ;; esac
          check_verdict_file "$m"; checked=$((checked + 1))
        done
        [ "$checked" -gt 0 ] || FAILURES+=("verdict missing: no file matches $val")
      fi
    else
      check_verdict_file "$val"
    fi
  fi
done < <(tail -n +3 "$PARSED")

if [ "$MODE" = shadow ]; then
  # Shadow: run everything, never block, never touch review/.rounds or ESCALATE.md. Log what gate mode would do.
  SUMMARY="$( { for f in ${FAILURES[@]+"${FAILURES[@]}"}; do printf 'F%s\0' "$f"; done
                for k in ${SKIPPED[@]+"${SKIPPED[@]}"}; do printf 'S%s\0' "$k"; done; } \
              | node "$LIB" shadow review/shadow.log "$MAX_ROUNDS" "$ALL_SKIPPED")" \
    || SUMMARY="(could not write review/shadow.log)"
  echo "require-verdict [shadow]: $SUMMARY. Not blocking (VERIFY_MODE=gate to enforce)." >&2
  if [ ${#FAILURES[@]} -gt 0 ]; then printf -- '- %s\n' "${FAILURES[@]}" >&2; fi
  exit 0
fi

if [ "$ALL_SKIPPED" = 1 ]; then
  exit 0
fi

ROUNDS_FILE="review/.rounds"

if [ ${#FAILURES[@]} -eq 0 ]; then
  rm -f "$ROUNDS_FILE"
  exit 0
fi

ROUNDS=0
if [ -f "$ROUNDS_FILE" ]; then
  ROUNDS="$(tr -dc '0-9' <"$ROUNDS_FILE")"
  [ -n "$ROUNDS" ] || ROUNDS=0
fi

REASON="$(printf -- '- %s\n' "${FAILURES[@]}")"

if ! mkdir -p review 2>/dev/null || ! { [ ! -e "$ROUNDS_FILE" ] || [ -w "$ROUNDS_FILE" ]; } || ! [ -w review ]; then
  # Without a writable round counter there is no loop guard: allow the stop rather than block forever.
  echo "require-verdict: cannot write $ROUNDS_FILE (no loop guard), allowing stop. Verification FAILED:" >&2
  echo "$REASON" >&2
  exit 0
fi

if [ "$ROUNDS" -ge "$MAX_ROUNDS" ]; then
  {
    echo "# ESCALATE: verification still failing after $ROUNDS rounds"
    echo
    echo "- When: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "- Project: $PWD"
    echo "- max_rounds: $MAX_ROUNDS"
    echo
    echo "## What failed"
    echo
    echo "$REASON"
    echo
    echo "## Last verdict(s)"
    if [ -n "$VERDICT_DUMP" ]; then echo "$VERDICT_DUMP"; else echo; echo "(no verdict file present)"; fi
    echo
    echo "Henry: review and decide. Delete review/.rounds to give the worker another ${MAX_ROUNDS} rounds."
  } >review/ESCALATE.md
  echo "require-verdict: round cap ($MAX_ROUNDS) reached; wrote review/ESCALATE.md and allowing stop." >&2
  echo "$REASON" >&2
  exit 0
fi

ROUNDS=$((ROUNDS + 1))
if ! echo "$ROUNDS" 2>/dev/null >"$ROUNDS_FILE"; then
  echo "require-verdict: cannot write $ROUNDS_FILE (no loop guard), allowing stop. Verification FAILED:" >&2
  echo "$REASON" >&2
  exit 0
fi
{
  echo "Verification failed (round $ROUNDS of $MAX_ROUNDS). Fix these, re-run the checker subagent, then stop again:"
  echo "$REASON"
} >&2
exit 2
