# FORK-MODIFICATIONS.md

Tracks every file that diverges between `hendryman/gbrain` (this fork) and
`garrytan/gbrain` (upstream). The drift-detector (`scripts/check-upstream-drift.sh`)
reads this list and reports when upstream evolves any entry, so we can
reconcile before merging changes that would overwrite fork-specific patches.

**Convention:** every fork-modified line of source carries a
`// hendryman fork patch (YYYY-MM-DD):` comment at the edit site. The marker
is the source-level signal; this manifest is the file-level index.

**When you modify a file from upstream:** add an entry below with reason.
**When the drift detector reports drift:** read `git diff upstream/master -- <file>`,
decide: merge / fork-patch / revert. Update the entry.

---

## Modified files

- `.gitignore`
- `docs/integrations/README.md`
- `recipes/apple-mail-to-brain.md`
- `recipes/ical-to-brain.md`
- `skills/apple-mail-enrich/routing-eval.jsonl`
- `skills/apple-mail-enrich/SKILL.md`
- `skills/manifest.json`
- `skills/RESOLVER.md`
- `skills/skillpack-harvest/SKILL.md`
- `src/integrations/apple-mail-collector/.gitignore`
- `src/integrations/apple-mail-collector/package.json`
- `src/integrations/apple-mail-collector/README.md`
- `src/integrations/apple-mail-collector/src/digest.ts`
- `src/integrations/apple-mail-collector/src/envelope.ts`
- `src/integrations/apple-mail-collector/src/index.ts`
- `src/integrations/apple-mail-collector/src/noise-filter.ts`
- `src/integrations/apple-mail-collector/src/state.ts`
- `src/integrations/apple-mail-collector/src/types.ts`
- `src/integrations/apple-mail-collector/tsconfig.json`
- `src/integrations/ical-collector/.gitignore`
- `src/integrations/ical-collector/package.json`
- `src/integrations/ical-collector/src/digest.ts`
- `src/integrations/ical-collector/src/helper.ts`
- `src/integrations/ical-collector/src/index.ts`
- `src/integrations/ical-collector/src/state.ts`
- `src/integrations/ical-collector/src/types.ts`
- `src/integrations/ical-collector/tsconfig.json`
- `src/integrations/ical-helper/build.sh`
- `src/integrations/ical-helper/Package.swift`
- `src/integrations/ical-helper/Sources/ICalHelper/main.swift`
- `test/integrations/apple-mail-digest.test.ts`
- `test/integrations/ical-digest.test.ts`

---

_Initial manifest generated 2026-05-25 by phase-0 plan Task 0.4. Build
artifacts under `src/integrations/<sense>/.build/`, `dist/`, `node_modules/`
and `package-lock.json` files are intentionally EXCLUDED — they're
regenerable and don't represent meaningful fork divergence. Per-file
reasons can be back-filled from `git log -- <file>` as needed._

---

## Reverted fork patches (upstream superseded)

- `src/core/postgres-engine.ts` — fork patch of 2026-05-25 added a `'shared-module'`
  connection style so a secondary engine wouldn't tear down a module singleton it
  didn't create. Upstream's #1471 fixes the same bug atomically: `db.connect()` now
  returns whether THIS call created the singleton, so ownership is decided without a
  pre-connect probe. Fork patch dropped during the v0.44.0.0 merge (2026-08-10).

## Files added by fork reconciliation

- `docs/architecture/KEY_FILES.md` — upstream's new home for the per-file index that
  used to live in CLAUDE.md. The fork's 13 v0.41.3.0–v0.41.5.0 entries were relocated
  here during the v0.44.0.0 merge (2026-08-10).
