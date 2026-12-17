# Checklist: source

The definition of a good Omnia Reader source. The `source-checker` agent reads this file;
the worker (or `/omnia-create-source` in fix mode) reads it before starting.

Evidence for source `<id>` on night `<date>`:
- `review/smoke-<date>.json` → the entry with `"id": "<id>"` (checks, `work.chapterTitles`, `notes`)
- `review/samples/<date>/<id>.txt` → the first chapter's text as the reader gets it (paragraphs separated by blank lines)
- `review/screens/<date>/<id>-375.png` → the reader view at 375 px wide, **if present** (see S4)

- Every item has a stable id that verdict lines refer to.
- New items come from `notes/inbox.md` via `promote-notes` (proposals in
  `review/checklist-proposals.md`). Only Henry edits this file.

## HARD

- [ ] **H1** — Smoke checks pass. In `review/smoke-<date>.json`, the `<id>` entry has `"ok": true`
  (search ≥ 1 result, title + non-empty chapter list, first chapter > 2,000 chars, no block page or repeated nav).
- [ ] **H2** — No block page in the sample. `npx tsx scripts/sample-stats.ts review/samples/<date>/<id>.txt`
  prints `"blockMarkers": []`.
- [ ] **H3** — No duplicated paragraphs. Same command prints `"duplicateParagraphs": []`.
- [ ] **H4** — No repeated navigation lines. Same command prints `"repeatedNav": []`.

## SOFT

- [ ] **S1** — Readable prose. Read the sample: good means it is the story's own text in sentences and
  paragraphs, in the site's language — not menus, ads, comment threads, author notes only, a login wall,
  a table of contents, or mojibake (`Ã©`, `�`, `ä¸­`).
- [ ] **S2** — Right chapter order. Look at `work.chapterTitles`: good means numbered chapters go up
  (1, 2, 3 … not newest-first, not shuffled), the list starts with the first chapter or a prologue, and the
  sample's opening fits the first title (not obviously a later chapter).
- [ ] **S3** — Right chapter, right book. The sample's text fits `work.title` / the first chapter title and is
  not another book's text or a site-wide notice.
- [ ] **S4** — Images load. If the sample has image paragraphs (`imageParagraphs > 0`) or a screenshot exists,
  good means the screenshot shows the images rendered (no broken-image icons, no empty boxes). If there is
  **no screenshot**, S4 passes only when `imageParagraphs` is 0; otherwise FAIL with "screenshot missing".
