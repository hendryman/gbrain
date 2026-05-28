/**
 * binary-extract/extract.ts — single-file binary→markdown extraction.
 *
 * Pure, sync-by-default, no module-level state. The test seam is an
 * optional `_exec` injection on the per-call opts so unit tests can drive
 * every code path without touching the real filesystem or process spawn
 * machinery (per the test-isolation lint at scripts/check-test-isolation.sh,
 * non-serial test files can't mutate process.env or call mock.module).
 *
 * Caller contract:
 *   - `extractBinary(path, opts)` ALWAYS resolves; never throws on extraction
 *     failure. Failure / skip surfaces are encoded in the tagged ExtractResult
 *     so the folder synchronizer can keep going on bad files.
 *   - Argv-only invocation (no shell) — the converter is treated as a CLI
 *     name to resolve via PATH, never a shell command line. binary_watch-config
 *     additionally refuses converter strings that contain slashes.
 *
 * Default converter: MarkItDown (Microsoft) — one CLI for PDF/DOCX/PPTX/XLSX
 * plus future formats. Install via `pipx install 'markitdown[all]'`.
 */

import { execFileSync, type ExecFileSyncOptions } from 'child_process';
import { statSync } from 'fs';
import { extname } from 'path';

export type ExtractSkipReason =
  | 'unsupported_format'
  | 'converter_missing'
  | 'empty_output'
  | 'oversize';

export type ExtractResult =
  | { kind: 'ok'; markdown: string }
  | { kind: 'skip'; reason: ExtractSkipReason }
  | { kind: 'fail'; reason: string };

/**
 * Injected exec function. Test seam — production callers don't pass this.
 * Mirrors Node's execFileSync: returns stdout as string when exit code is
 * zero; throws an Error whose message contains stderr text on non-zero exit
 * or timeout. Tests drive failure paths by throwing matching shapes.
 */
export type ExecFileSyncLike = (
  cmd: string,
  args: readonly string[],
  opts: ExecFileSyncOptions,
) => string | Buffer;

export interface ExtractOpts {
  /** CLI name resolved via PATH. Default 'markitdown'. */
  converter?: string;
  /** Per-call timeout in milliseconds. Default 60000. */
  timeoutMs?: number;
  /** Skip binaries exceeding this byte count. Default 50_000_000. */
  maxBytes?: number;
  /** Override file size; if set, statSync is skipped (used by tests + the
   *  caller when it already has the stat to avoid double-syscall). */
  fileSize?: number;
  /**
   * Test seam. When set, replaces execFileSync. Production omits.
   * @internal
   */
  _exec?: ExecFileSyncLike;
  /**
   * Test seam for the PATH probe. When set, controls whether the
   * converter is considered available without spawning `which`.
   * @internal
   */
  _converterAvailable?: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 50_000_000;
const DEFAULT_CONVERTER = 'markitdown';
const MAX_STDOUT_BYTES = 100 * 1024 * 1024; // 100MB cap on captured stdout
const NON_WHITESPACE_FLOOR = 16; // <16 non-ws chars → empty_output

// Allow-listed extensions (lowercase, with leading dot). Matches the
// DEFAULT_FORMATS in binary-watch-config.ts, kept independent here so the
// extract library can stand alone without the config import.
const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.xlsx']);

/**
 * Probe whether the converter CLI is on PATH. Returns true if reachable,
 * false otherwise. Never throws — `which` may itself be missing in
 * stripped containers; tests stub via opts._converterAvailable.
 */
function probeConverterAvailable(
  converter: string,
  exec: ExecFileSyncLike,
): boolean {
  try {
    exec('which', [converter], { stdio: 'pipe', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract a binary file to markdown. The entry point both the autopilot
 * cycle phase and the manual CLI consume.
 */
export async function extractBinary(
  binaryPath: string,
  opts: ExtractOpts = {},
): Promise<ExtractResult> {
  const converter = opts.converter ?? DEFAULT_CONVERTER;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const exec: ExecFileSyncLike = opts._exec ?? execFileSync;

  // 1. Extension allow-list. Fast-fail before any I/O.
  const ext = extname(binaryPath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    return { kind: 'skip', reason: 'unsupported_format' };
  }

  // 2. Size gate. Cheap stat before spawning the converter.
  const sizeBytes =
    opts.fileSize !== undefined ? opts.fileSize : (() => {
      try {
        return statSync(binaryPath).size;
      } catch (e) {
        // Treat stat failure as a fail rather than a skip — caller's
        // walk would have stat'd the file moments ago; ENOENT here
        // means a race or symlink target gone.
        return -1;
      }
    })();

  if (sizeBytes < 0) {
    return { kind: 'fail', reason: 'stat failed (file disappeared during scan)' };
  }
  if (sizeBytes > maxBytes) {
    return { kind: 'skip', reason: 'oversize' };
  }

  // 3. Converter PATH probe. Honors test seam.
  const available =
    opts._converterAvailable !== undefined
      ? opts._converterAvailable
      : probeConverterAvailable(converter, exec);
  if (!available) {
    return { kind: 'skip', reason: 'converter_missing' };
  }

  // 4. Run the converter. Argv-only, no shell.
  let stdout: string;
  try {
    const raw = exec(converter, [binaryPath], {
      timeout: timeoutMs,
      maxBuffer: MAX_STDOUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf-8',
    });
    stdout = typeof raw === 'string' ? raw : raw.toString('utf-8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer | string };
    if (e.code === 'ETIMEDOUT') {
      return { kind: 'fail', reason: `timeout after ${timeoutMs}ms` };
    }
    // execFileSync attaches stderr/stdout to the thrown Error on non-zero
    // exit. Surface stderr (truncated) as the reason.
    const stderrText =
      e.stderr === undefined
        ? e.message
        : typeof e.stderr === 'string'
        ? e.stderr
        : e.stderr.toString('utf-8');
    return { kind: 'fail', reason: stderrText.slice(0, 200) };
  }

  // 5. Empty-output guard. MarkItDown on an image-only PDF without LLM
  // produces nothing useful; don't poison the brain with the resulting
  // bare frontmatter shell.
  const nonWhitespaceChars = stdout.replace(/\s+/g, '').length;
  if (nonWhitespaceChars < NON_WHITESPACE_FLOOR) {
    return { kind: 'skip', reason: 'empty_output' };
  }

  return { kind: 'ok', markdown: stdout };
}

/** Exposed for the folder synchronizer's reverse-pass companion-detection. */
export const SUPPORTED_EXTENSIONS_LIST = Array.from(SUPPORTED_EXTENSIONS);

/** Pure: does this filename match the configured `formats` allow-list?
 *  Takes the extension list from binary-watch-config as a Set or array
 *  of bare lowercase names (no dot), e.g. {'pdf','docx','pptx','xlsx'}. */
export function fileMatchesFormats(
  filename: string,
  formats: ReadonlySet<string> | readonly string[],
): boolean {
  const ext = extname(filename).toLowerCase().replace(/^\./, '');
  if (ext === '') return false;
  if (Array.isArray(formats)) return formats.includes(ext);
  return (formats as ReadonlySet<string>).has(ext);
}
