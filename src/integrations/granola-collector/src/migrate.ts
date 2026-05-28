/**
 * One-shot migration: staging → ~/brain/meetings/ (v0.41.5+).
 *
 * Pre-v0.41.5 the granola collector wrote digests to
 * `~/.gbrain/integrations/granola/digests/<folder-slug>/<date>-<slug>.md`,
 * with the entire transcript embedded inline under a `## Transcript`
 * heading. The user moved these to `~/brain/meetings/` by hand.
 *
 * v0.41.5+ writes directly to `~/brain/meetings/` AND extracts the
 * transcript to a `.raw/` sidecar (pruneDir-skipped, never ingested).
 * This module migrates the pre-existing staging digests to the new shape
 * — one pass, idempotent, leaves the staging dir intact as a backup.
 *
 * Idempotency: `state.migrated_to_brain_at` is the gate. Unset → run;
 * set → skip. Per-file `existsSync` check on the target path also
 * prevents overwriting user-edited copies in `~/brain/meetings/`.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { State } from './types.js';
import { writeProjectScaffoldIfMissing, slugify } from './scaffold.js';
import { transcriptCompanionPath } from './transcript.js';

/**
 * Folder names + slugs that the migrator NEVER scaffolds a project page
 * for. Mirrors the SENTINEL_NEVER_SCAFFOLD set in index.ts — kept in
 * sync by hand (small + stable). `_unfiled` is the pre-v0.41.5 collector's
 * sentinel for meetings with no folder; `unfiled` is its slugified form.
 */
const SENTINEL_NEVER_SCAFFOLD = new Set(['_unfiled', 'unfiled']);

export interface MigrationResult {
  skipped: boolean;
  reason?: 'already_migrated' | 'staging_missing';
  walked: number;
  migrated: number;
  scaffolds_created: number;
  skipped_excluded: number;
  skipped_existing: number;
  failed: { path: string; reason: string }[];
}

export interface MigrationOpts {
  /** `~/.gbrain/integrations/granola/digests/` (the source). */
  stagingDir: string;
  /** `~/brain/` (the destination root — meetings/ + projects/ live under it). */
  brainDir: string;
  /** Loaded from `preferences.yaml`. Folders in this set get no `project:` field
   *  and no auto-scaffolded project page. */
  excludeFolders: Set<string>;
  /** Mutated on success: `state.migrated_to_brain_at` gets the ISO timestamp.
   *  The caller writes the state back to disk. */
  state: State & { migrated_to_brain_at?: string | null };
  /** Test seam — injectable Date. Defaults to real time. */
  now?: () => Date;
}

/**
 * Walk the staging dir, transform each digest, write to brainDir/meetings/,
 * auto-scaffold project pages for non-excluded folders.
 */
export function migrateStagingDigests(opts: MigrationOpts): MigrationResult {
  const now = opts.now ?? (() => new Date());

  if (opts.state.migrated_to_brain_at) {
    return {
      skipped: true,
      reason: 'already_migrated',
      walked: 0,
      migrated: 0,
      scaffolds_created: 0,
      skipped_excluded: 0,
      skipped_existing: 0,
      failed: [],
    };
  }

  const stagingDigests = join(opts.stagingDir, 'digests');
  if (!existsSync(stagingDigests)) {
    // No staging dir → nothing to migrate, but stamp success so we don't
    // re-check on every collector run.
    opts.state.migrated_to_brain_at = now().toISOString();
    return {
      skipped: true,
      reason: 'staging_missing',
      walked: 0,
      migrated: 0,
      scaffolds_created: 0,
      skipped_excluded: 0,
      skipped_existing: 0,
      failed: [],
    };
  }

  const result: MigrationResult = {
    skipped: false,
    walked: 0,
    migrated: 0,
    scaffolds_created: 0,
    skipped_excluded: 0,
    skipped_existing: 0,
    failed: [],
  };

  // Track folders we've already scaffolded so each project page only gets
  // written once even when the folder has many meetings.
  const scaffolded = new Set<string>();

  let folderEntries;
  try {
    folderEntries = readdirSync(stagingDigests, { withFileTypes: true });
  } catch (e) {
    // Staging dir unreadable → bail without stamping success (caller can retry).
    result.failed.push({
      path: stagingDigests,
      reason: `readdir failed: ${e instanceof Error ? e.message : String(e)}`,
    });
    return result;
  }

  for (const folderEntry of folderEntries) {
    if (!folderEntry.isDirectory()) continue;
    const folderSlug = folderEntry.name; // already-slugified from pre-v0.41.5 writes
    const folderDir = join(stagingDigests, folderSlug);

    // Recover the human-readable folder name from the first digest's frontmatter
    // — we'll need it for `granola_folder` + scaffold display name.
    let humanFolderName: string | null = null;

    let fileEntries;
    try {
      fileEntries = readdirSync(folderDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const fileEntry of fileEntries) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue;
      result.walked += 1;

      const digestPath = join(folderDir, fileEntry.name);
      try {
        const content = readFileSync(digestPath, 'utf-8');
        const transformed = transformOneDigest(content, fileEntry.name, folderSlug);

        if (!humanFolderName && transformed.humanFolderName) {
          humanFolderName = transformed.humanFolderName;
        }
        const recoveredFolderName = humanFolderName ?? folderSlug;
        const excluded = opts.excludeFolders.has(recoveredFolderName);

        // Compute target paths.
        const meetingPath = join(opts.brainDir, 'meetings', `${transformed.newSlug}.md`);
        if (existsSync(meetingPath)) {
          result.skipped_existing += 1;
          continue;
        }

        // Build new digest body.
        const newBody = buildNewDigestBody({
          oldFmBlock: transformed.fmBlock,
          bodyWithoutTranscript: transformed.bodyClean,
          folderName: recoveredFolderName,
          excluded,
          slug: transformed.newSlug,
          hasTranscript: transformed.transcriptText.length > 0,
        });

        atomicWrite(meetingPath, newBody);

        // Write transcript companion if present.
        if (transformed.transcriptText.length > 0) {
          const transcriptPath = transcriptCompanionPath(opts.brainDir, transformed.newSlug);
          atomicWrite(transcriptPath, transformed.transcriptText);
        }

        // Auto-scaffold project page (once per folder, when not excluded
        // AND not a sentinel like `_unfiled`).
        const isSentinel =
          SENTINEL_NEVER_SCAFFOLD.has(recoveredFolderName) ||
          SENTINEL_NEVER_SCAFFOLD.has(folderSlug);
        if (!excluded && !isSentinel && !scaffolded.has(folderSlug)) {
          const outcome = writeProjectScaffoldIfMissing(
            opts.brainDir,
            folderSlug,
            recoveredFolderName,
            now().toISOString().slice(0, 10),
          );
          if (outcome === 'created') result.scaffolds_created += 1;
          scaffolded.add(folderSlug);
        }
        if (excluded) result.skipped_excluded += 1;

        result.migrated += 1;
      } catch (e) {
        result.failed.push({
          path: digestPath,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  // Only stamp success if there were no critical failures OR every file
  // we attempted succeeded. Partial completion leaves the timestamp unset
  // so the next run resumes.
  if (result.failed.length === 0) {
    opts.state.migrated_to_brain_at = now().toISOString();
  }

  return result;
}

/**
 * Pure helper: pull the frontmatter, body-without-transcript, and the
 * transcript text out of an old-shape digest. Exported for unit tests.
 */
export interface TransformedDigest {
  frontmatter: Record<string, string>;
  /** Raw frontmatter block (between `---` delimiters, no delimiters included).
   *  Preserved verbatim so multi-line shapes like `attendees:\n  - ...` survive. */
  fmBlock: string;
  bodyClean: string;
  transcriptText: string;
  /** Recovered from `folders:` frontmatter if present. */
  humanFolderName: string | null;
  /** New slug shape: same as the old filename stem (already date + title). */
  newSlug: string;
}

export function transformOneDigest(
  content: string,
  filename: string,
  folderSlug: string,
): TransformedDigest {
  const { frontmatter, fmBlock, body } = splitFrontmatter(content);
  const { bodyClean, transcriptText } = splitTranscript(body);

  // New slug = the filename stem (already shaped as `<date>-<slug>` by the
  // pre-v0.41.5 collector). Re-slugify defensively.
  const stem = filename.replace(/\.md$/, '');
  const newSlug = slugify(stem) || stem;

  // Recover the human folder name from the OLD frontmatter's `folders:` field
  // when present. Old shape was JSON-array-style: `folders: ["Kaspar"]`.
  const humanFolderName = parseFoldersArray(frontmatter['folders']);

  // suppress unused-var lint
  void folderSlug;

  return { frontmatter, fmBlock, bodyClean, transcriptText, humanFolderName, newSlug };
}

/**
 * Pure helper: split a markdown document into its YAML frontmatter block
 * and body. Returns both:
 *   - `frontmatter`: a flat dict for the top-level scalar keys we look up
 *     (granola_id, title, folders, etc.). Multi-line array values like
 *     `attendees:` skip this lookup but stay in `fmBlock` for verbatim
 *     preservation by the migrator.
 *   - `fmBlock`: the raw frontmatter text (between the `---` delimiters,
 *     no delimiters included). Caller can slice in new lines without
 *     losing multi-line shapes like attendees + calendar.
 *
 * Conservative — we only parse top-level scalar keys; multi-line lists
 * are preserved by including their indented lines in `fmBlock`.
 */
export function splitFrontmatter(content: string): {
  frontmatter: Record<string, string>;
  fmBlock: string;
  body: string;
} {
  const fm: Record<string, string> = {};
  if (!content.startsWith('---\n')) {
    return { frontmatter: fm, fmBlock: '', body: content };
  }
  const rest = content.slice(4);
  const closeIdx = rest.indexOf('\n---\n');
  if (closeIdx < 0) {
    return { frontmatter: fm, fmBlock: '', body: content };
  }
  const fmBlock = rest.slice(0, closeIdx);
  const body = rest.slice(closeIdx + 5); // skip past `\n---\n`

  for (const line of fmBlock.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    // Only capture top-level scalars (no leading indent). Indented lines
    // (multi-line array entries) stay in `fmBlock` only.
    if (key && !line.startsWith(' ') && !line.startsWith('\t')) {
      fm[key] = val;
    }
  }
  return { frontmatter: fm, fmBlock, body };
}

/** Pull the `## Transcript` section out of a body. Returns the body minus
 *  the transcript section, and the transcript text on its own. */
export function splitTranscript(body: string): { bodyClean: string; transcriptText: string } {
  const headingIdx = body.search(/^##\s+Transcript\b/m);
  if (headingIdx < 0) return { bodyClean: body.trimEnd(), transcriptText: '' };
  const before = body.slice(0, headingIdx).trimEnd();
  let after = body.slice(headingIdx).replace(/^##\s+Transcript\s*\n+/m, '');
  // Stop transcript at the next `##` heading (if any).
  const nextHeading = after.search(/^##\s/m);
  if (nextHeading > 0) after = after.slice(0, nextHeading);
  return { bodyClean: before, transcriptText: after.trim() };
}

/** Parse the old `folders: ["Kaspar"]` array shape back to a name. */
function parseFoldersArray(raw: string | undefined): string | null {
  if (!raw) return null;
  // raw is something like `["Kaspar"]` (JSON.stringify of array of strings).
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'string') {
      return parsed[0] as string;
    }
  } catch {
    // fall through
  }
  return null;
}

function buildNewDigestBody(args: {
  oldFmBlock: string;
  bodyWithoutTranscript: string;
  folderName: string;
  excluded: boolean;
  slug: string;
  hasTranscript: boolean;
}): string {
  // v0.41.5: preserve the OLD frontmatter block verbatim (so attendees,
  // calendar_event, and any other multi-line shapes survive intact), and
  // inject the new fields BEFORE the closing `---`. Preserves all existing
  // information losslessly.
  //
  // New fields go at the top of the block (just after `type: meeting`)
  // so they're prominent in `head` output.
  const projectSlug = slugify(args.folderName);
  const newFields: string[] = [
    'type: meeting',
    `granola_folder: ${JSON.stringify(args.folderName)}`,
  ];
  if (!args.excluded) {
    newFields.push(`project: ${projectSlug}`);
  }
  if (args.hasTranscript) {
    newFields.push(`transcript_path: ${args.slug}.raw/transcript.txt`);
    newFields.push(`has_raw_transcript: true`);
  } else {
    newFields.push(`has_raw_transcript: false`);
  }

  // Strip any existing `type:` or `granola_folder:` or `project:` or
  // `transcript_path:` or `has_raw_transcript:` lines from the old block
  // — we're about to inject fresh ones.
  const oldLines = args.oldFmBlock.split('\n').filter((line) => {
    const colon = line.indexOf(':');
    if (colon < 0) return true;
    if (line.startsWith(' ') || line.startsWith('\t')) return true; // indented = belongs to a multi-line block
    const key = line.slice(0, colon).trim();
    return ![
      'type',
      'granola_folder',
      'project',
      'transcript_path',
      'has_raw_transcript',
    ].includes(key);
  });

  return (
    '---\n' +
    newFields.join('\n') +
    '\n' +
    oldLines.join('\n').trimEnd() +
    '\n---\n\n' +
    args.bodyWithoutTranscript.trim() +
    '\n'
  );
}

function atomicWrite(path: string, body: string): void {
  const dir = path.slice(0, path.lastIndexOf('/'));
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body, { encoding: 'utf-8' });
  renameSync(tmp, path);
}

// Used by some test helpers — re-export the slugifier so tests don't double-import.
export { slugify } from './scaffold.js';

// suppress unused-var lint when statSync isn't needed
void statSync;
