/**
 * binary-extract/sync-folder.ts — keep a folder's `_md/` companions in sync
 * with its binary contents.
 *
 * Two-pass algorithm, idempotent and recursive:
 *
 *   forward pass: for every binary B matching config.formats, ensure
 *     `<folder>/_md/<basename(B)>.md` exists and is fresh (companion's
 *     mtime ≥ binary's mtime). Re-extract when missing or stale.
 *
 *   reverse pass: for every companion `.md` in `<folder>/_md/`, derive the
 *     expected source binary path and unlink the companion if the binary
 *     no longer exists.
 *
 * The walk recurses into subdirectories, applying both passes per folder.
 * It skips directories whose basename equals `config.output_subdir` (default
 * `_md`) to avoid the `_md/_md/` recursion footgun. It also defers to the
 * existing `pruneDir()` policy from `sync.ts` so node_modules, dot-dirs,
 * `.raw` sidecars, `ops/`, and git-submodule directories stay invisible.
 *
 * Atomic writes via `<target>.tmp` + `rename` so a mid-write crash never
 * leaves a half-written companion that `gbrain sync` would then ingest.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, sep } from 'path';
import { pruneDir } from '../sync.ts';
import type { BinaryWatchConfig } from '../binary-watch-config.ts';
import { extractBinary, fileMatchesFormats, type ExecFileSyncLike, type ExtractSkipReason } from './extract.ts';

export interface SyncFolderResult {
  /** Number of binary files inspected (matched config.formats). */
  scanned: number;
  /** Number of companions written this pass (new or refreshed). */
  extracted: number;
  /** Number of binaries whose companion was already up to date. */
  unchanged: number;
  /** Number of orphan companions unlinked. */
  deleted: number;
  /** Skip events grouped by reason; one element per distinct reason that fired. */
  skipped: { reason: ExtractSkipReason; count: number }[];
  /** Failure events per file — never thrown, always collected. */
  failed: { path: string; reason: string }[];
}

export interface SyncFolderOpts {
  /**
   * The brain repo root (absolute). When set, the companion frontmatter's
   * `source_path` field is rendered repo-relative so the file round-trips
   * across machines. When unset, an absolute path is used.
   */
  repoRoot?: string;
  /**
   * Override `Date.now()` for deterministic frontmatter `extracted_at`.
   * Test-only. */
  now?: () => Date;
  /**
   * Inject the exec function for the underlying extractor. Test seam.
   * @internal
   */
  _exec?: ExecFileSyncLike;
  /**
   * Override the converter PATH probe. Test seam.
   * @internal
   */
  _converterAvailable?: boolean;
}

/**
 * Sync one watched folder (and its subdirectories) against its `_md/`
 * companion subfolders. Resolves with a full result tally; never throws
 * on per-file failure (failures accumulate in `result.failed`).
 *
 * The walk is breadth-first by directory but each directory is processed
 * atomically (forward + reverse pass before descent), so a deletion of a
 * binary that was just extracted in the same pass would correctly leave
 * the companion in place (its mtime would be newer than the binary's).
 */
export async function syncFolder(
  folderPath: string,
  config: BinaryWatchConfig,
  opts: SyncFolderOpts = {},
): Promise<SyncFolderResult> {
  const acc: SyncFolderResult = {
    scanned: 0,
    extracted: 0,
    unchanged: 0,
    deleted: 0,
    skipped: [],
    failed: [],
  };

  await visit(folderPath, config, opts, acc);
  return acc;
}

/**
 * Visit one directory: forward pass, reverse pass, then recurse into
 * non-pruned, non-`_md` subdirectories.
 */
async function visit(
  folderPath: string,
  config: BinaryWatchConfig,
  opts: SyncFolderOpts,
  acc: SyncFolderResult,
): Promise<void> {
  if (!existsSync(folderPath)) return;
  let stat;
  try {
    stat = statSync(folderPath);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;

  const formats = new Set(config.formats);
  const formatsRO: ReadonlySet<string> = formats;
  const mdDir = join(folderPath, config.output_subdir);

  // List the folder's immediate entries. Catch IO errors and degrade.
  let entries: { name: string; isDir: boolean; isFile: boolean }[];
  try {
    entries = readdirSync(folderPath, { withFileTypes: true }).map((d) => ({
      name: d.name,
      isDir: d.isDirectory(),
      isFile: d.isFile(),
    }));
  } catch {
    return;
  }

  // Separate binaries (forward pass) from sub-dirs (descent).
  const binaries: string[] = [];
  const subdirs: string[] = [];
  for (const e of entries) {
    if (e.isFile && fileMatchesFormats(e.name, formatsRO)) {
      binaries.push(e.name);
    } else if (e.isDir) {
      subdirs.push(e.name);
    }
  }

  // Forward pass: extract/refresh companions for each binary.
  if (binaries.length > 0) {
    try {
      mkdirSync(mdDir, { recursive: true });
    } catch {
      // mkdir failure on _md/ is fatal for this folder's forward pass —
      // skip the binaries but continue the walk.
      binaries.length = 0;
    }
  }

  for (const binaryName of binaries) {
    acc.scanned += 1;
    const binaryPath = join(folderPath, binaryName);
    const companionPath = join(mdDir, `${binaryName}.md`);

    let binStat;
    try {
      binStat = statSync(binaryPath);
    } catch {
      // Race: file vanished after readdir. Skip.
      continue;
    }

    // Stale check: companion exists AND companion.mtime >= binary.mtime
    if (existsSync(companionPath)) {
      try {
        const compStat = statSync(companionPath);
        if (compStat.mtimeMs >= binStat.mtimeMs) {
          acc.unchanged += 1;
          continue;
        }
      } catch {
        // Companion stat failed — treat as missing, fall through to extract.
      }
    }

    // Extract.
    const result = await extractBinary(binaryPath, {
      converter: config.converter,
      maxBytes: config.max_bytes,
      fileSize: binStat.size,
      _exec: opts._exec,
      _converterAvailable: opts._converterAvailable,
    });

    if (result.kind === 'ok') {
      const body = renderCompanion(binaryPath, result.markdown, config, opts);
      try {
        atomicWrite(companionPath, body);
        acc.extracted += 1;
      } catch (e) {
        acc.failed.push({
          path: binaryPath,
          reason: `companion write failed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    } else if (result.kind === 'skip') {
      bumpSkip(acc, result.reason);
    } else {
      acc.failed.push({ path: binaryPath, reason: result.reason });
    }
  }

  // Reverse pass: unlink orphan companions whose binary is gone.
  if (existsSync(mdDir)) {
    let companions: string[];
    try {
      companions = readdirSync(mdDir).filter((n) => n.endsWith('.md'));
    } catch {
      companions = [];
    }
    for (const compName of companions) {
      // Strip the trailing `.md` to recover the binary basename. The
      // companion `foo.pdf.md` should map back to `foo.pdf`. Note we
      // walk THIS folder's binaries set — companions for files that
      // never existed in this folder aren't ours to delete (the user
      // may have hand-placed them).
      if (!compName.endsWith('.md')) continue;
      const binaryName = compName.slice(0, -3);
      // Only act on companions whose stripped name matches config.formats.
      // If the user wrote `note.md` directly into `_md/`, leave it alone.
      if (!fileMatchesFormats(binaryName, formatsRO)) continue;
      const binaryPath = join(folderPath, binaryName);
      if (!existsSync(binaryPath)) {
        try {
          unlinkSync(join(mdDir, compName));
          acc.deleted += 1;
        } catch (e) {
          acc.failed.push({
            path: join(mdDir, compName),
            reason: `companion unlink failed: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
    }
  }

  // Descent: recurse into non-_md, non-pruned subdirs.
  for (const subName of subdirs) {
    if (subName === config.output_subdir) continue;
    if (!pruneDir(subName, folderPath)) continue;
    await visit(join(folderPath, subName), config, opts, acc);
  }
}

function bumpSkip(acc: SyncFolderResult, reason: ExtractSkipReason): void {
  const entry = acc.skipped.find((s) => s.reason === reason);
  if (entry) entry.count += 1;
  else acc.skipped.push({ reason, count: 1 });
}

/**
 * Render the companion file body with stable frontmatter. No `slug:` field —
 * gbrain derives the slug from the path (avoids SLUG_MISMATCH class).
 */
function renderCompanion(
  binaryPath: string,
  markdown: string,
  config: BinaryWatchConfig,
  opts: SyncFolderOpts,
): string {
  const sourcePath = opts.repoRoot
    ? relative(opts.repoRoot, binaryPath).split(sep).join('/')
    : binaryPath;
  const extractedAt = (opts.now ? opts.now() : new Date()).toISOString();
  const frontmatter =
    `---\n` +
    `type: source-document\n` +
    `source_path: ${quoteIfNeeded(sourcePath)}\n` +
    `source_kind: binary-extract\n` +
    `extracted_via: ${quoteIfNeeded(config.converter)}\n` +
    `extracted_at: ${extractedAt}\n` +
    `---\n\n`;
  // Ensure trailing newline so concatenation is clean.
  const body = markdown.endsWith('\n') ? markdown : markdown + '\n';
  return frontmatter + body;
}

/**
 * Quote YAML scalars that contain characters which would otherwise need
 * escaping. Conservative — quotes anything that isn't plain alphanumeric
 * with path/dash/dot/underscore. The values we put here (source_path,
 * converter) are predictable so the regex is enough.
 */
function quoteIfNeeded(s: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(s)) return s;
  // Use double-quoted form and escape backslashes + double-quotes.
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Atomic write: write to <target>.tmp, then rename. POSIX rename is
 * atomic within the same filesystem.
 */
function atomicWrite(targetPath: string, body: string): void {
  const tmp = `${targetPath}.tmp`;
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
  } catch {
    // mkdir of parent is best-effort; if it fails, writeFileSync will too.
  }
  writeFileSync(tmp, body, { encoding: 'utf-8' });
  renameSync(tmp, targetPath);
}

/** Re-export for test convenience. */
export { renderCompanion as _renderCompanion };

/** Re-export the basename helper for consumers (CLI). */
export { basename as _basename };
