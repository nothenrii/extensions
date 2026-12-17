# Extensions

Sources for MugenPage, the web novel and EPUB reader at [mugenpage.com](https://mugenpage.com).

To use them, open **Browse** in the phone app, choose **Add source list from URL** and paste:

```text
https://raw.githubusercontent.com/nothenrii/extensions/main/index.min.json
```

MugenPage isn't affiliated with any of the sites these sources read. Stories belong to their authors.

## Files

- `sources/<id>.json`: one readable file per source. Edit these.
- `index.min.json`: the list the app installs. It's generated from `sources/`, so don't edit it by hand.

## Smoke test

`scripts/smoke.ts` runs every `sources/<id>.json` through the reader app's own
engine (imported from omniaReader's `apps/reader`, not copied) and checks:

- search for a common term (per language) returns 1 or more results
- details give a title, and the chapter list isn't empty
- the first chapter's text is over 2,000 characters
- that text has no Cloudflare / "enable JavaScript" page and no repeated nav lines

```sh
npm install
# the engine needs omniaReader's dependencies once: (cd ../omniaReader && npm ci)
OMNIA_READER_DIR=../omniaReader npm run smoke             # all sources
OMNIA_READER_DIR=../omniaReader npm run smoke -- ao3      # one source
npm test                                                  # offline unit tests (fixtures)
```

`--only <id,id,…>` runs just those sources (same as listing them; unknown ids
are an error). `SMOKE_ORIGIN=mac|box` labels the run in the report
(`"origin"`) and the summary line, so a Mac rerun of sources that are
IP-blocked on the box is easy to tell apart. Rerun the box's bot-checked
sources from the Mac with:

```sh
cd ~/Documents/projects/extensions && SMOKE_ORIGIN=mac OMNIA_READER_DIR=../omniaReader npx tsx scripts/smoke.ts --only alternatehistory,ao3,asianfanfics,ficbook,fimfiction,honeyfeed,inkitt,royalroad,spacebattles
```

That writes `review/smoke-<date>.json` too, so it replaces a same-day box report
in that checkout.

`OMNIA_READER_DIR` defaults to `../mugenPage`, then `../omniaReader`. The run
writes `review/smoke-<date>.json` (chapter samples go to the gitignored
`review/samples/<date>/`) and exits 1 if any source fails. Sites that answer
with a bot check fail with the reason `blocked: bot check`; the script never
tries to get past one. It tries up to three search results per source, so one
deleted or locked work doesn't fail the source; the first failure is reported.

## Source checker and nightly fix loop

- `checklists/source.md`: what a good source looks like (HARD items measured by
  the smoke report and `npx tsx scripts/sample-stats.ts <sample>`; SOFT items judged).
- `agents/source-checker.md`: read-only checker (`tools: Read, Bash`). Install it
  with `mkdir -p .claude/agents && git mv agents/source-checker.md .claude/agents/`.
  It writes only `review/verdicts/<date>/<id>.txt`.
- `scripts/fix-loop.sh [ids…]`: smoke, then for each failed source (skipping
  bot checks, rate limits and logins) branch `fix/source-<id>`, run
  `/omnia-create-source` in "fix the <id> source" mode via `claude -p`, rerun
  smoke, run the checker, and commit with the before/after in the body.
  `PUSH=1` pushes the branch. It never merges and refuses to run on `main`.
