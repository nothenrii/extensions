# Checklist: <job>

The definition of good for `<job>`. The checker reads this file; the worker reads it before starting.

- Every item has a stable id (`H1`, `S1`, ...) that verdict lines refer to.
- **HARD** items are checked by a script or command. Name the exact command and what counts as pass.
- **SOFT** items are judged by the checker. Say what to look at and what "good" looks like.
- New items come from `notes/inbox.md` via the `promote-notes` skill (proposals in
  `review/checklist-proposals.md`). Only Henry edits this file.

## HARD

- [ ] **H1** — Lint is clean. `npm run lint` exits 0.
- [ ] **H2** — Tests pass. `npm test` exits 0.

## SOFT

- [ ] **S1** — <what the checker judges> — look at <evidence>; good means <...>.
