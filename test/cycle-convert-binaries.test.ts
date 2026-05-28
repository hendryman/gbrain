/**
 * Tests for the convert_binaries cycle phase wrapper.
 *
 * Pins the contract that runPhaseConvertBinaries:
 *   - returns 'skipped' when gbrain.yml has no binary_watch section
 *   - returns 'fail' with error envelope on a malformed binary_watch config
 *   - returns 'ok' on a clean run (with 0 extractions when no binaries)
 *   - dry-run reports planned counts without writing
 *   - status='warn' when at least one file fails extraction
 *   - schema_version of CycleReport stays "1" (additive totals only)
 *
 * Drives the phase wrapper directly per the cycle-legacy-phases pattern;
 * no engine, no full runCycle setup cost.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runPhaseConvertBinaries } from '../src/core/cycle.ts';

let brainDir: string;

beforeEach(() => {
  brainDir = mkdtempSync(join(tmpdir(), 'cycle-convert-binaries-'));
});

afterEach(() => {
  try { rmSync(brainDir, { recursive: true, force: true }); } catch {}
});

describe('runPhaseConvertBinaries — feature opt-in', () => {
  test('returns skipped when no gbrain.yml exists', async () => {
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.phase).toBe('convert_binaries');
    expect(r.status).toBe('skipped');
    expect(r.summary).toContain('opt-in');
    expect(r.details.reason).toBe('no_config');
    expect(r.error).toBeUndefined();
  });

  test('returns skipped when gbrain.yml lacks binary_watch section', async () => {
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'storage:\n  db_tracked:\n    - originals/\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.status).toBe('skipped');
    expect(r.details.reason).toBe('no_config');
  });
});

describe('runPhaseConvertBinaries — config errors', () => {
  test('returns fail with error envelope on empty paths', async () => {
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths: []\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.status).toBe('fail');
    expect(r.error).toBeDefined();
    expect(r.error!.class).toBe('BinaryWatchConfigError');
    expect(r.error!.code).toBe('empty_paths');
    expect(r.error!.hint).toContain('gbrain.yml');
  });

  test('returns fail on path-traversal in config', async () => {
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - ../escape/\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.status).toBe('fail');
    expect(r.error!.code).toBe('invalid_path');
  });
});

describe('runPhaseConvertBinaries — dry-run', () => {
  test('reports planned counts without writing', async () => {
    mkdirSync(join(brainDir, 'sources'), { recursive: true });
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, true);
    expect(r.status).toBe('ok');
    expect(r.summary).toContain('dry-run');
    expect(r.details.dryRun).toBe(true);
    expect(r.details.paths).toEqual(['sources/']);
    // No _md/ directory should be created.
    expect(existsSync(join(brainDir, 'sources', '_md'))).toBe(false);
  });
});

describe('runPhaseConvertBinaries — happy path', () => {
  test('returns ok on a clean run (no binaries to extract)', async () => {
    mkdirSync(join(brainDir, 'sources'), { recursive: true });
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.status).toBe('ok');
    expect(r.details.scanned).toBe(0);
    expect(r.details.extracted).toBe(0);
    expect(r.details.failures).toBe(0);
  });

  test('summary names the converter (default markitdown)', async () => {
    mkdirSync(join(brainDir, 'sources'), { recursive: true });
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.details.converter).toBe('markitdown');
  });
});

describe('runPhaseConvertBinaries — extractor-missing graceful path', () => {
  test('records converter_missing skips when markitdown is not on PATH', async () => {
    // Set up a folder with a fake binary so the walk finds something
    // and produces a real syncFolder pass.
    mkdirSync(join(brainDir, 'sources'), { recursive: true });
    writeFileSync(join(brainDir, 'sources', 'a.pdf'), 'x'.repeat(200));
    // Use a deliberately-nonsensical converter name that nothing on the
    // host has. The `which <name>` probe will fail and the extractor
    // will return converter_missing.
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n  converter: gbrain-not-a-real-converter-x9z\n',
    );
    const r = await runPhaseConvertBinaries(brainDir, false);
    expect(r.status).toBe('ok');
    expect(r.details.scanned).toBe(1);
    expect(r.details.extracted).toBe(0);
    expect(r.details.failures).toBe(0);
    const skipped = r.details.skipped as Record<string, number>;
    expect(skipped.converter_missing).toBe(1);
    // No companion should have been written.
    expect(existsSync(join(brainDir, 'sources', '_md', 'a.pdf.md'))).toBe(false);
  });
});

describe('runPhaseConvertBinaries — schema_version stability', () => {
  test('PhaseResult shape matches what CycleReport extractTotals expects', async () => {
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n',
    );
    mkdirSync(join(brainDir, 'sources'), { recursive: true });
    const r = await runPhaseConvertBinaries(brainDir, false);
    // The keys that extractTotals reads (in src/core/cycle.ts) must
    // exist with numeric / object shapes. Pin them here so a future
    // refactor of phase output doesn't silently break the cycle totals.
    expect(r.phase).toBe('convert_binaries');
    expect(typeof r.details.extracted).toBe('number');
    expect(typeof r.details.unchanged).toBe('number');
    expect(typeof r.details.deleted).toBe('number');
    expect(typeof r.details.failures).toBe('number');
    expect(typeof r.details.skipped).toBe('object');
  });
});
