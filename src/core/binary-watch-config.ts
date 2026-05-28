/**
 * binary-watch-config.ts — gbrain.yml `binary_watch:` section.
 *
 * Per-brain configuration for the universal binary→markdown extractor. When
 * this section is present in `<brainDir>/gbrain.yml`, the autopilot cycle's
 * `convert_binaries` phase walks each configured path, maintains a `_md/`
 * subfolder of markdown companions per file, and unlinks orphaned
 * companions whose source binary has disappeared.
 *
 * Decoupled from any specific collector. The dropbox-llm collector drops
 * binaries into `~/brain/sources/<project>/`; granola, apple-mail, or a
 * human running `cp ~/foo.pdf ~/brain/inbox/` all benefit from the same
 * extraction pass.
 *
 * Sibling to storage-config.ts and archive-crawler-config.ts. Lives in
 * its own file because it's a separate concern that just happens to share
 * gbrain.yml.
 *
 * Example gbrain.yml:
 *
 *   binary_watch:
 *     paths:
 *       - sources/        # repo-relative; recursive walk
 *       - inbox/          # for ad-hoc drops
 *     output_subdir: _md  # default; literal "_md"
 *     formats:            # which extensions to convert; lowercase, no dot
 *       - pdf
 *       - docx
 *       - pptx
 *       - xlsx
 *     max_bytes: 50000000 # 50MB cap; binaries larger are skipped
 *     converter: markitdown
 */

import { existsSync, readFileSync } from 'fs';
import { safeLoad as yamlSafeLoad } from 'js-yaml';
import { join } from 'path';

export interface BinaryWatchConfig {
  /** Repo-relative paths to walk recursively. Non-empty when section exists. */
  paths: string[];
  /** Basename of the per-folder companion directory. Default "_md". */
  output_subdir: string;
  /** Lowercase extensions (no leading dot) the converter handles. */
  formats: string[];
  /** Per-file size cap; binaries larger than this are skipped. */
  max_bytes: number;
  /** CLI binary name resolved via PATH. Default "markitdown". */
  converter: string;
}

export type BinaryWatchConfigErrorCode =
  | 'missing_section'
  | 'empty_paths'
  | 'invalid_path'
  | 'invalid_output_subdir'
  | 'invalid_format'
  | 'invalid_max_bytes'
  | 'invalid_converter'
  | 'parse_error';

export class BinaryWatchConfigError extends Error {
  constructor(message: string, public code: BinaryWatchConfigErrorCode) {
    super(message);
    this.name = 'BinaryWatchConfigError';
  }
}

const DEFAULT_OUTPUT_SUBDIR = '_md';
const DEFAULT_FORMATS = ['pdf', 'docx', 'pptx', 'xlsx'] as const;
const DEFAULT_MAX_BYTES = 50_000_000;
const DEFAULT_CONVERTER = 'markitdown';

// output_subdir must be a single directory name — no path separators, no
// dot-prefix (which would clash with the dot-dir prune rule), and shape-
// restricted to lowercase ASCII so the walk's basename comparison is
// trivially robust across filesystems. Leading underscore IS allowed
// (matches the default value `_md` and gbrain's convention of
// `_brain-filing-rules.md`, `_output-rules.md`, etc.).
const OUTPUT_SUBDIR_RE = /^[a-z_][a-z0-9_-]*$/;

// format entries are bare extensions, lowercase, no leading dot.
const FORMAT_RE = /^[a-z0-9]+$/;

/**
 * Load gbrain.yml from the brain repo root and return the binary_watch
 * config, or null when the section is absent (the feature is opt-in).
 *
 * Returns:
 *   - BinaryWatchConfig on success.
 *   - null when no gbrain.yml exists, repoPath is null, or the
 *     binary_watch section is missing. Callers treat this as
 *     "feature disabled for this brain" — no warning, no error.
 *
 * Throws BinaryWatchConfigError on:
 *   - parse_error: gbrain.yml is malformed YAML.
 *   - empty_paths: section present but `paths` empty or missing.
 *   - invalid_path / invalid_output_subdir / invalid_format /
 *     invalid_max_bytes / invalid_converter: shape violations.
 *
 * Callers (autopilot phase, CLI, doctor) should catch and surface
 * the error code so the user gets a paste-ready fix hint.
 */
export function loadBinaryWatchConfig(
  repoPath?: string | null,
): BinaryWatchConfig | null {
  if (!repoPath) return null;

  const yamlPath = join(repoPath, 'gbrain.yml');
  if (!existsSync(yamlPath)) return null;

  const content = readFileSync(yamlPath, 'utf-8');

  let doc: unknown;
  try {
    doc = yamlSafeLoad(content);
  } catch (e) {
    throw new BinaryWatchConfigError(
      `Failed to parse ${yamlPath}: ${e instanceof Error ? e.message : String(e)}`,
      'parse_error',
    );
  }

  if (!doc || typeof doc !== 'object') return null;
  const raw = (doc as Record<string, unknown>)['binary_watch'];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BinaryWatchConfigError(
      `${yamlPath}: binary_watch must be a mapping, got ${Array.isArray(raw) ? 'array' : typeof raw}`,
      'parse_error',
    );
  }

  return normalizeAndValidate(raw as Record<string, unknown>);
}

/**
 * Pure normalize+validate. Exported so tests can drive it without
 * touching the filesystem.
 *
 * Applies defaults for output_subdir, formats, max_bytes, converter.
 * Validates paths shape (non-empty, repo-relative, no `..`) and value
 * shapes for each scalar key. Throws BinaryWatchConfigError on any
 * violation — no warnings, no silent skips, because misconfigured
 * binary_watch could silently disable extraction across the brain.
 */
export function normalizeAndValidate(
  raw: Record<string, unknown>,
): BinaryWatchConfig {
  // paths — required, non-empty, repo-relative
  const rawPaths = raw['paths'];
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new BinaryWatchConfigError(
      'binary_watch.paths must be a non-empty array of repo-relative directories (e.g. ["sources/", "inbox/"])',
      'empty_paths',
    );
  }
  const paths: string[] = [];
  for (const p of rawPaths) {
    if (typeof p !== 'string' || p.length === 0) {
      throw new BinaryWatchConfigError(
        `binary_watch.paths contains a non-string or empty entry`,
        'invalid_path',
      );
    }
    paths.push(normalizePath(p));
  }

  // output_subdir — optional, default '_md', shape-restricted
  const rawOutput = raw['output_subdir'];
  let output_subdir: string;
  if (rawOutput === undefined) {
    output_subdir = DEFAULT_OUTPUT_SUBDIR;
  } else if (typeof rawOutput !== 'string' || !OUTPUT_SUBDIR_RE.test(rawOutput)) {
    throw new BinaryWatchConfigError(
      `binary_watch.output_subdir must match /^[a-z][a-z0-9_-]*$/ (no slashes, no dots, no uppercase). Got "${String(rawOutput)}".`,
      'invalid_output_subdir',
    );
  } else {
    output_subdir = rawOutput;
  }

  // formats — optional, default ['pdf','docx','pptx','xlsx'], allow-list of bare lowercase extensions
  const rawFormats = raw['formats'];
  let formats: string[];
  if (rawFormats === undefined) {
    formats = [...DEFAULT_FORMATS];
  } else if (!Array.isArray(rawFormats) || rawFormats.length === 0) {
    throw new BinaryWatchConfigError(
      `binary_watch.formats must be a non-empty array of lowercase extensions without leading dot (e.g. ["pdf","docx"])`,
      'invalid_format',
    );
  } else {
    formats = [];
    for (const f of rawFormats) {
      if (typeof f !== 'string' || !FORMAT_RE.test(f)) {
        throw new BinaryWatchConfigError(
          `binary_watch.formats contains invalid entry "${String(f)}" — must be lowercase ASCII alphanumeric, no leading dot`,
          'invalid_format',
        );
      }
      formats.push(f);
    }
  }

  // max_bytes — optional, default 50MB, positive integer
  const rawMaxBytes = raw['max_bytes'];
  let max_bytes: number;
  if (rawMaxBytes === undefined) {
    max_bytes = DEFAULT_MAX_BYTES;
  } else if (
    typeof rawMaxBytes !== 'number' ||
    !Number.isInteger(rawMaxBytes) ||
    rawMaxBytes <= 0
  ) {
    throw new BinaryWatchConfigError(
      `binary_watch.max_bytes must be a positive integer (bytes). Got ${String(rawMaxBytes)}.`,
      'invalid_max_bytes',
    );
  } else {
    max_bytes = rawMaxBytes;
  }

  // converter — optional, default 'markitdown', non-empty string. No slashes
  // (resolve via PATH, not absolute) so a typo can't escape sandboxing.
  const rawConverter = raw['converter'];
  let converter: string;
  if (rawConverter === undefined) {
    converter = DEFAULT_CONVERTER;
  } else if (
    typeof rawConverter !== 'string' ||
    rawConverter.length === 0 ||
    rawConverter.includes('/') ||
    rawConverter.includes('\\')
  ) {
    throw new BinaryWatchConfigError(
      `binary_watch.converter must be a non-empty CLI name without slashes (resolved via PATH). Got "${String(rawConverter)}".`,
      'invalid_converter',
    );
  } else {
    converter = rawConverter;
  }

  return { paths, output_subdir, formats, max_bytes, converter };
}

/**
 * Normalize one path entry. Repo-relative, no `..` traversal, no leading
 * absolute marker (`/` or `~`). Trailing slash added for prefix-match
 * unambiguity (matches storage-config's policy: `media/x/` does NOT match
 * `media/xerox/foo`).
 */
function normalizePath(raw: string): string {
  // Reject absolute paths and ~ — the brain repo root is the anchor.
  if (raw.startsWith('/') || raw.startsWith('~')) {
    throw new BinaryWatchConfigError(
      `binary_watch.paths entry "${raw}" is absolute. Use repo-relative paths (e.g. "sources/", not "/Users/.../sources/").`,
      'invalid_path',
    );
  }

  // Reject path traversal segments. resolve() would collapse them, but
  // the literal `..` in the user's config indicates intent worth refusing.
  // Matches archive-crawler-config.ts policy.
  if (raw.includes('..')) {
    throw new BinaryWatchConfigError(
      `binary_watch.paths entry "${raw}" contains path-traversal "..". Use the canonical relative path instead.`,
      'invalid_path',
    );
  }

  // Trailing slash for unambiguous prefix matching.
  return raw.endsWith('/') ? raw : raw + '/';
}
