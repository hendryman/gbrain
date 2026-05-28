/**
 * `gbrain extract-binaries` — manual escape hatch for the binary→markdown
 * extractor. The autopilot cycle's `convert_binaries` phase runs this on
 * every tick when `binary_watch` is configured in gbrain.yml; this CLI
 * lets you trigger an ad-hoc pass against either the configured paths or
 * any arbitrary directory.
 *
 * Usage:
 *   gbrain extract-binaries                  # walk all gbrain.yml binary_watch.paths
 *   gbrain extract-binaries <path>           # one-shot against a single folder
 *                                            # (no gbrain.yml needed; uses defaults)
 *   gbrain extract-binaries --all            # explicit form of the no-arg case
 *   gbrain extract-binaries --dry-run        # report what would happen; no writes
 *   gbrain extract-binaries --json           # stable envelope for monitoring
 *   gbrain extract-binaries --quiet          # suppress human output
 */

import { existsSync, statSync } from 'fs';
import { isAbsolute, resolve as resolvePath } from 'path';
import type { BrainEngine } from '../core/engine.ts';
import {
  loadBinaryWatchConfig,
  BinaryWatchConfigError,
  type BinaryWatchConfig,
} from '../core/binary-watch-config.ts';
import {
  syncFolder,
  type SyncFolderResult,
} from '../core/binary-extract/sync-folder.ts';

const DEFAULT_CONFIG: BinaryWatchConfig = {
  paths: ['.'],
  output_subdir: '_md',
  formats: ['pdf', 'docx', 'pptx', 'xlsx'],
  max_bytes: 50_000_000,
  converter: 'markitdown',
};

interface PathResult extends SyncFolderResult {
  path: string;
}

interface CliResult {
  schema_version: 1;
  status: 'ok' | 'warn' | 'fail' | 'skipped';
  dryRun: boolean;
  totals: {
    paths_walked: number;
    scanned: number;
    extracted: number;
    unchanged: number;
    deleted: number;
    failures: number;
    skipped: Record<string, number>;
  };
  paths: PathResult[];
  message: string;
}

export async function runExtractBinaries(
  engine: BrainEngine | null,
  args: string[],
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  const dryRun = args.includes('--dry-run');
  const json = args.includes('--json');
  const quiet = args.includes('--quiet');
  // First non-flag positional argument (if any) = explicit path
  const explicit = args.find((a) => !a.startsWith('-'));

  let pathsToWalk: { abs: string; config: BinaryWatchConfig }[];

  if (explicit) {
    // One-shot mode: a single absolute or relative path. Uses defaults
    // unless a gbrain.yml exists at the path AND it declares binary_watch.
    const abs = isAbsolute(explicit) ? explicit : resolvePath(process.cwd(), explicit);
    if (!existsSync(abs)) {
      console.error(`Path does not exist: ${abs}`);
      process.exit(1);
    }
    // Stat outside try/catch so a thrown process.exit (in tests) doesn't
    // re-trigger inside a catch block. Stat errors on existsSync=true paths
    // are vanishingly rare and the error message remains clear.
    let isDir = false;
    let statErr: Error | null = null;
    try {
      isDir = statSync(abs).isDirectory();
    } catch (e) {
      statErr = e instanceof Error ? e : new Error(String(e));
    }
    if (statErr) {
      console.error(`Cannot stat path: ${abs} (${statErr.message})`);
      process.exit(1);
    }
    if (!isDir) {
      console.error(`Path is not a directory: ${abs}`);
      process.exit(1);
    }

    pathsToWalk = [{ abs, config: DEFAULT_CONFIG }];
  } else {
    // Configured-paths mode: load gbrain.yml from the configured brain repo
    // (`sync.repo_path` config key) and walk each declared `binary_watch.paths` entry.
    const brainDir = await resolveBrainDir(engine);
    let cfg: BinaryWatchConfig | null;
    try {
      cfg = loadBinaryWatchConfig(brainDir);
    } catch (e) {
      if (e instanceof BinaryWatchConfigError) {
        if (json) {
          const out: CliResult = {
            schema_version: 1,
            status: 'fail',
            dryRun,
            totals: emptyTotals(),
            paths: [],
            message: `binary_watch config invalid (${e.code}): ${e.message}`,
          };
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.error(`binary_watch config invalid: ${e.message}`);
          console.error(`  Fix the binary_watch section in ${brainDir}/gbrain.yml`);
        }
        process.exit(1);
      }
      throw e;
    }

    if (!cfg) {
      const msg =
        `No binary_watch section in ${brainDir}/gbrain.yml. ` +
        `Add a binary_watch section to enable, or pass an explicit path:\n` +
        `  gbrain extract-binaries <path>`;
      if (json) {
        const out: CliResult = {
          schema_version: 1,
          status: 'skipped',
          dryRun,
          totals: emptyTotals(),
          paths: [],
          message: msg,
        };
        console.log(JSON.stringify(out, null, 2));
      } else if (!quiet) {
        console.error(msg);
      }
      // Skipped is exit 0 — feature opt-in.
      return;
    }

    pathsToWalk = cfg.paths.map((rel) => ({
      abs: resolvePath(brainDir, rel),
      config: cfg!,
    }));
  }

  // Walk each path. Aggregate.
  const pathResults: PathResult[] = [];
  const totals = emptyTotals();

  for (const { abs, config } of pathsToWalk) {
    if (dryRun) {
      // Report path but don't extract.
      pathResults.push({
        path: abs,
        scanned: 0,
        extracted: 0,
        unchanged: 0,
        deleted: 0,
        skipped: [],
        failed: [],
      });
      totals.paths_walked += 1;
      continue;
    }
    if (!existsSync(abs)) {
      pathResults.push({
        path: abs,
        scanned: 0,
        extracted: 0,
        unchanged: 0,
        deleted: 0,
        skipped: [],
        failed: [{ path: abs, reason: 'path does not exist' }],
      });
      totals.paths_walked += 1;
      totals.failures += 1;
      continue;
    }
    const r = await syncFolder(abs, config, { repoRoot: explicit ? undefined : abs });
    pathResults.push({ path: abs, ...r });
    totals.paths_walked += 1;
    totals.scanned += r.scanned;
    totals.extracted += r.extracted;
    totals.unchanged += r.unchanged;
    totals.deleted += r.deleted;
    totals.failures += r.failed.length;
    for (const s of r.skipped) {
      totals.skipped[s.reason] = (totals.skipped[s.reason] ?? 0) + s.count;
    }
  }

  const status: 'ok' | 'warn' =
    totals.failures > 0 ? 'warn' : 'ok';
  const message = dryRun
    ? `Dry-run: would walk ${pathResults.length} path(s).`
    : `Walked ${pathResults.length} path(s); ${totals.extracted} extracted, ${totals.deleted} orphans removed, ${totals.unchanged} unchanged, ${totals.failures} failures.`;

  const out: CliResult = {
    schema_version: 1,
    status,
    dryRun,
    totals,
    paths: pathResults,
    message,
  };

  if (json) {
    console.log(JSON.stringify(out, null, 2));
  } else if (!quiet) {
    console.log(message);
    if (totals.failures > 0) {
      console.log('Failures:');
      for (const pr of pathResults) {
        for (const f of pr.failed) {
          console.log(`  ${f.path}: ${f.reason}`);
        }
      }
    }
  }

  // status here is 'ok' | 'warn'; warn does NOT exit non-zero. The
  // operator's monitoring layer reads totals.failures from --json output
  // if they want to alarm. Path-config errors above already exit 1.
}

function emptyTotals(): CliResult['totals'] {
  return {
    paths_walked: 0,
    scanned: 0,
    extracted: 0,
    unchanged: 0,
    deleted: 0,
    failures: 0,
    skipped: {},
  };
}

async function resolveBrainDir(engine: BrainEngine | null): Promise<string> {
  // sync.repo_path is a DB-plane key — set by `gbrain init` via
  // engine.setConfig. Read through the engine handle the dispatcher
  // provides.
  if (engine) {
    const repoPath = await engine.getConfig('sync.repo_path').catch(() => null);
    if (typeof repoPath === 'string' && repoPath.length > 0 && existsSync(repoPath)) {
      return repoPath;
    }
  }
  console.error(
    'No brain directory configured. Run `gbrain init` or pass an explicit path:\n' +
      '  gbrain extract-binaries <path>',
  );
  process.exit(1);
}

function printHelp(): void {
  console.log(`Usage: gbrain extract-binaries [<path>] [flags]

Convert binary documents (PDF/DOCX/PPTX/XLSX) under one or more watched
folders into searchable markdown companions. Maintains a \`_md/\` subfolder
in each scanned directory; orphan companions whose source binary
disappeared are unlinked automatically.

This is the manual entry point. The autopilot cycle's \`convert_binaries\`
phase runs the same code path on every tick when \`binary_watch\` is
configured in gbrain.yml.

Arguments:
  <path>           One-shot mode: walk this directory with default config.
                   No gbrain.yml is required; defaults are
                   formats=[pdf,docx,pptx,xlsx], output_subdir=_md,
                   max_bytes=50000000, converter=markitdown.
                   When omitted, walks every gbrain.yml \`binary_watch.paths\`
                   entry under the configured brain repo.

Flags:
  --all            Same as omitting <path> (explicit form).
  --dry-run        Report what would happen without writing.
  --json           Emit a stable JSON envelope with schema_version=1.
  --quiet          Suppress human-readable output.
  --help, -h       Show this help.

Examples:
  gbrain extract-binaries                       # walk gbrain.yml-configured paths
  gbrain extract-binaries ~/brain/sources/      # one-shot against this folder
  gbrain extract-binaries ~/Downloads/diligence # ad-hoc extraction
  gbrain extract-binaries --dry-run --json      # CI / monitoring use

Required external tool: MarkItDown (Microsoft).
  pipx install 'markitdown[all]'
`);
}
