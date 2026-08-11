/**
 * Tests for src/core/binary-extract/sync-folder.ts.
 *
 * Real filesystem in tmpdir; stubbed extractor via the _exec seam so we
 * don't need markitdown installed. Pins the IRON-RULE contracts:
 *   - _md/ created on first run
 *   - companion frontmatter has NO slug: field (SLUG_MISMATCH avoidance)
 *   - unchanged + modified + deleted bookkeeping
 *   - _md/_md/ recursion footgun guard
 *   - pruneDir defers to sync.ts policy
 *   - failures don't throw, they accumulate
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ExecFileSyncLike } from '../../src/core/binary-extract/extract.ts';
import { syncFolder } from '../../src/core/binary-extract/sync-folder.ts';
import type { BinaryWatchConfig } from '../../src/core/binary-watch-config.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'sync-folder-'));
});

afterEach(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {}
});

const DEFAULT_CONFIG: BinaryWatchConfig = {
  paths: ['.'],
  output_subdir: '_md',
  formats: ['pdf', 'docx', 'pptx', 'xlsx'],
  max_bytes: 50_000_000,
  converter: 'markitdown',
};

/** Stub exec that yields a generated markdown body for any converter call. */
function stubExec(body: string): ExecFileSyncLike {
  return (cmd, args) => {
    if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
    return body;
  };
}

/** Write a fake binary at relative path (binary content; we only stub extraction). */
function makeBinary(relPath: string, content = 'fake-binary-bytes-'.repeat(8)): string {
  const abs = join(workdir, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

describe('syncFolder — first-run forward pass', () => {
  it('creates _md/ directory and extracts every binary', async () => {
    makeBinary('a.pdf');
    makeBinary('b.docx');
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted content with plenty of body text on it'),
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(2);
    expect(r.extracted).toBe(2);
    expect(r.unchanged).toBe(0);
    expect(r.deleted).toBe(0);
    expect(r.failed).toEqual([]);
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'b.docx.md'))).toBe(true);
  });

  it('companion frontmatter has no slug: field (SLUG_MISMATCH avoidance)', async () => {
    makeBinary('beschrieb.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Project description with enough text'),
      _converterAvailable: true,
      repoRoot: workdir,
    });
    const body = readFileSync(join(workdir, '_md', 'beschrieb.pdf.md'), 'utf-8');
    expect(body).toMatch(/^---\n/);
    expect(body).toContain('type: source-document\n');
    expect(body).toContain('source_kind: binary-extract\n');
    expect(body).toContain('extracted_via: markitdown\n');
    expect(body).toContain('source_path: beschrieb.pdf\n');
    expect(body).not.toMatch(/^slug:/m);
  });

  it('source_path is repo-relative when repoRoot is set', async () => {
    const nested = makeBinary('sources/2025-foo/intro.pdf');
    expect(existsSync(nested)).toBe(true);
    await syncFolder(join(workdir, 'sources'), DEFAULT_CONFIG, {
      _exec: stubExec('# Intro content with body sufficient length'),
      _converterAvailable: true,
      repoRoot: workdir,
    });
    const body = readFileSync(
      join(workdir, 'sources', '2025-foo', '_md', 'intro.pdf.md'),
      'utf-8',
    );
    expect(body).toContain('source_path: sources/2025-foo/intro.pdf\n');
  });
});

describe('syncFolder — staleness gating', () => {
  it('skips unchanged companions when mtime >= binary mtime', async () => {
    makeBinary('a.pdf');
    // First run: write companion.
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# First extraction with sufficient content'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(true);

    // Force companion mtime > binary mtime by touching companion forward.
    const compPath = join(workdir, '_md', 'a.pdf.md');
    const future = new Date(Date.now() + 60_000);
    utimesSync(compPath, future, future);

    // Second run: should report unchanged.
    let calls = 0;
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: (cmd, args) => {
        if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
        calls += 1;
        return '# Should not be called';
      },
      _converterAvailable: true,
    });
    expect(r.unchanged).toBe(1);
    expect(r.extracted).toBe(0);
    expect(calls).toBe(0);
  });

  it('re-extracts when binary mtime moves past companion mtime', async () => {
    makeBinary('a.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Original content with enough body length'),
      _converterAvailable: true,
    });

    // Make the binary mtime newer than the companion.
    const binPath = join(workdir, 'a.pdf');
    const future = new Date(Date.now() + 120_000);
    utimesSync(binPath, future, future);

    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Revised content with newer body length'),
      _converterAvailable: true,
    });
    expect(r.extracted).toBe(1);
    expect(r.unchanged).toBe(0);
    const body = readFileSync(join(workdir, '_md', 'a.pdf.md'), 'utf-8');
    expect(body).toContain('Revised content');
  });
});

describe('syncFolder — reverse pass (orphan unlink)', () => {
  it('unlinks orphan companions whose binary is gone', async () => {
    makeBinary('a.pdf');
    makeBinary('b.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted with sufficient body length'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'b.pdf.md'))).toBe(true);

    // Remove b.pdf.
    rmSync(join(workdir, 'b.pdf'));

    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted again'),
      _converterAvailable: true,
    });
    expect(r.deleted).toBe(1);
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'b.pdf.md'))).toBe(false);
  });

  it('does not unlink user-placed .md files in _md/ that don\'t match formats', async () => {
    makeBinary('a.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted body sufficient length here'),
      _converterAvailable: true,
    });
    // User drops a hand-written note in _md/
    writeFileSync(join(workdir, '_md', 'note.md'), '# my hand-written notes');
    expect(existsSync(join(workdir, '_md', 'note.md'))).toBe(true);

    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted again'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'note.md'))).toBe(true);
  });

  it('handles binary deleted at root + companion at _md/ correctly across many files', async () => {
    makeBinary('keep.pdf');
    makeBinary('drop.pdf');
    makeBinary('also.docx');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted with sufficient body length'),
      _converterAvailable: true,
    });
    rmSync(join(workdir, 'drop.pdf'));

    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Re-extracted ok'),
      _converterAvailable: true,
    });
    expect(r.deleted).toBe(1);
    expect(existsSync(join(workdir, '_md', 'keep.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'drop.pdf.md'))).toBe(false);
    expect(existsSync(join(workdir, '_md', 'also.docx.md'))).toBe(true);
  });
});

describe('syncFolder — recursion + pruning', () => {
  it('recurses into subdirectories and processes each', async () => {
    makeBinary('top.pdf');
    makeBinary('subA/a.pdf');
    makeBinary('subA/subB/deep.pdf');
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted ok with sufficient body length'),
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(3);
    expect(r.extracted).toBe(3);
    expect(existsSync(join(workdir, '_md', 'top.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, 'subA', '_md', 'a.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, 'subA', 'subB', '_md', 'deep.pdf.md'))).toBe(true);
  });

  it('does NOT recurse into _md/ (avoids _md/_md/ recursion footgun)', async () => {
    makeBinary('a.pdf');
    // Manually put a binary inside _md/ — if the walk descended, it would
    // extract this and create _md/_md/. It MUST NOT.
    mkdirSync(join(workdir, '_md'), { recursive: true });
    writeFileSync(join(workdir, '_md', 'sneaky.pdf'), 'x'.repeat(100));

    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted ok with sufficient body length'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', '_md'))).toBe(false);
    expect(existsSync(join(workdir, '_md', '_md', 'sneaky.pdf.md'))).toBe(false);
  });

  // hendryman fork patch (2026-08-11): `ops/` is NO LONGER pruned. Upstream
  // #2404 (commit 42375bd) removed the v0.2.0-era `'ops'` entry from
  // PRUNE_DIR_NAMES because matching the bare segment pruned EVERY user `ops/`
  // directory at any depth — sync silently deleted `ops/*` pages and never
  // imported `ops/*` files, while the bundled daily-task-manager skill
  // prescribes `ops/tasks` as its canonical page. This test previously
  // asserted the old, data-losing behavior; it now asserts that `ops/` is
  // walked like ordinary content. Do NOT "fix" this by re-adding the prune.
  it('respects pruneDir (skips node_modules, dot-dirs, *.raw — but NOT ops/)', async () => {
    makeBinary('node_modules/dep.pdf');
    makeBinary('.cache/x.pdf');
    makeBinary('ops/op.pdf');
    makeBinary('person.raw/raw.pdf');
    makeBinary('keep.pdf');
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted ok with sufficient body length'),
      _converterAvailable: true,
    });
    // keep.pdf + ops/op.pdf — the three genuinely pruned trees stay invisible.
    expect(r.scanned).toBe(2);
    expect(r.extracted).toBe(2);
    expect(existsSync(join(workdir, 'node_modules', '_md'))).toBe(false);
    expect(existsSync(join(workdir, '.cache', '_md'))).toBe(false);
    expect(existsSync(join(workdir, 'person.raw', '_md'))).toBe(false);
    // ops/ is ordinary content — it gets its own companion dir.
    expect(existsSync(join(workdir, 'ops', '_md', 'op.pdf.md'))).toBe(true);
  });

  it('honors output_subdir override', async () => {
    makeBinary('a.pdf');
    const config: BinaryWatchConfig = { ...DEFAULT_CONFIG, output_subdir: 'extracted' };
    await syncFolder(workdir, config, {
      _exec: stubExec('# Extracted ok with sufficient body length'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, 'extracted', 'a.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(false);
  });
});

describe('syncFolder — failure surfaces', () => {
  it('accumulates failures without throwing', async () => {
    makeBinary('a.pdf');
    makeBinary('b.pdf');
    const exec: ExecFileSyncLike = (cmd, args) => {
      if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
      // Fail every conversion.
      const err = new Error('boom') as NodeJS.ErrnoException & { stderr: string };
      err.stderr = 'pdf is corrupt';
      throw err;
    };
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: exec,
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(2);
    expect(r.extracted).toBe(0);
    expect(r.failed.length).toBe(2);
    expect(r.failed[0]!.reason).toContain('pdf is corrupt');
  });

  it('records converter_missing skip when probe says off', async () => {
    makeBinary('a.pdf');
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# ignored'),
      _converterAvailable: false,
    });
    expect(r.scanned).toBe(1);
    expect(r.extracted).toBe(0);
    expect(r.skipped).toEqual([{ reason: 'converter_missing', count: 1 }]);
  });

  it('does NOT write companion on extraction failure', async () => {
    makeBinary('a.pdf');
    const exec: ExecFileSyncLike = (cmd, args) => {
      if (cmd === 'which') return `/usr/bin/${args[0]}\n`;
      const err = new Error('failed') as NodeJS.ErrnoException & { stderr: string };
      err.stderr = 'corrupt';
      throw err;
    };
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: exec,
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(false);
  });
});

describe('syncFolder — graceful absence', () => {
  it('returns empty result for a path that does not exist', async () => {
    const r = await syncFolder(join(workdir, 'no-such-dir'), DEFAULT_CONFIG, {
      _exec: stubExec('# ignored'),
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(0);
    expect(r.failed).toEqual([]);
  });

  it('returns empty result when path is a file, not a dir', async () => {
    const file = join(workdir, 'just-a-file');
    writeFileSync(file, 'hi');
    const r = await syncFolder(file, DEFAULT_CONFIG, {
      _exec: stubExec('# ignored'),
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(0);
  });

  it('handles a folder with no matching binaries (no _md/ created)', async () => {
    writeFileSync(join(workdir, 'readme.md'), 'hi');
    writeFileSync(join(workdir, 'photo.png'), 'x');
    const r = await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# ignored'),
      _converterAvailable: true,
    });
    expect(r.scanned).toBe(0);
    expect(existsSync(join(workdir, '_md'))).toBe(false);
  });
});

describe('syncFolder — atomic write', () => {
  it('no .tmp file left behind on success', async () => {
    makeBinary('a.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted ok with sufficient body length'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'a.pdf.md.tmp'))).toBe(false);
    expect(existsSync(join(workdir, '_md', 'a.pdf.md'))).toBe(true);
  });
});

describe('syncFolder — filename oddities', () => {
  it('handles filenames with spaces', async () => {
    makeBinary('260526 RayOS.pdf');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted with sufficient body length on the file'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', '260526 RayOS.pdf.md'))).toBe(true);
  });

  it('handles filename collisions cleanly (foo.pdf + foo.docx)', async () => {
    makeBinary('report.pdf');
    makeBinary('report.docx');
    await syncFolder(workdir, DEFAULT_CONFIG, {
      _exec: stubExec('# Extracted with sufficient body length on the file'),
      _converterAvailable: true,
    });
    expect(existsSync(join(workdir, '_md', 'report.pdf.md'))).toBe(true);
    expect(existsSync(join(workdir, '_md', 'report.docx.md'))).toBe(true);
  });
});
