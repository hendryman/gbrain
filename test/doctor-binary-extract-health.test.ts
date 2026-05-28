/**
 * Tests for src/commands/doctor.ts:checkBinaryExtractHealth.
 *
 * Pins:
 *   - no brain repo configured → ok (silent — feature opt-in)
 *   - no binary_watch section in gbrain.yml → ok (opt-in)
 *   - malformed binary_watch section → fail with config-edit hint
 *   - converter missing from PATH → warn with paste-ready install hint
 *   - converter on PATH + valid config → ok with config summary
 *
 * The PATH probe is exercised live (execFileSync('which', [...])) because
 * intercepting child_process in a non-serial test file would require
 * mock.module, banned by scripts/check-test-isolation.sh. Instead we use
 * `gbrain-not-a-real-converter-x9z` as the converter name in the
 * "missing" case — guaranteed absent on any host.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { checkBinaryExtractHealth } from '../src/commands/doctor.ts';

let engine: PGLiteEngine;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  brainDir = mkdtempSync(join(tmpdir(), 'doctor-binary-extract-'));
});

function cleanup(): void {
  try { rmSync(brainDir, { recursive: true, force: true }); } catch {}
}

describe('checkBinaryExtractHealth — feature opt-in', () => {
  test('no brain repo configured → ok with explanation', async () => {
    const check = await checkBinaryExtractHealth(engine);
    expect(check.name).toBe('binary_extract_health');
    expect(check.status).toBe('ok');
    expect(check.message).toContain('opt-in');
  });

  test('brain repo set, no gbrain.yml → ok (feature not configured)', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('ok');
      expect(check.message).toContain('binary_watch not configured');
    } finally {
      cleanup();
    }
  });

  test('brain repo set, gbrain.yml without binary_watch → ok', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'storage:\n  db_tracked:\n    - originals/\n',
    );
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('ok');
      expect(check.message).toContain('opt-in');
    } finally {
      cleanup();
    }
  });
});

describe('checkBinaryExtractHealth — config errors', () => {
  test('malformed binary_watch (empty paths) → fail with hint', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths: []\n',
    );
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('fail');
      expect(check.message).toContain('invalid');
      expect(check.message).toContain(brainDir);
    } finally {
      cleanup();
    }
  });

  test('invalid_path (absolute) → fail', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - /etc/passwd\n',
    );
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('fail');
    } finally {
      cleanup();
    }
  });
});

describe('checkBinaryExtractHealth — converter availability', () => {
  test('converter missing from PATH → warn with install hint', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n  converter: gbrain-not-a-real-converter-x9z\n',
    );
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('not found on PATH');
      expect(check.message).toContain('gbrain-not-a-real-converter-x9z');
    } finally {
      cleanup();
    }
  });

  test('default markitdown missing → warn with pipx hint', async () => {
    // Skip when markitdown happens to be installed on the test host.
    // The autopilot user (you) WILL have it installed eventually; CI
    // shouldn't.
    const { execFileSync } = await import('child_process');
    let markitdownInstalled = false;
    try {
      execFileSync('which', ['markitdown'], { stdio: 'pipe', timeout: 2000 });
      markitdownInstalled = true;
    } catch {}
    if (markitdownInstalled) {
      // On hosts where markitdown IS installed, just assert the ok branch.
      await engine.setConfig('sync.repo_path', brainDir);
      writeFileSync(
        join(brainDir, 'gbrain.yml'),
        'binary_watch:\n  paths:\n    - sources/\n',
      );
      try {
        const check = await checkBinaryExtractHealth(engine);
        expect(check.status).toBe('ok');
        expect(check.message).toContain("converter='markitdown'");
        expect(check.message).toContain('on PATH');
      } finally {
        cleanup();
      }
      return;
    }
    await engine.setConfig('sync.repo_path', brainDir);
    writeFileSync(
      join(brainDir, 'gbrain.yml'),
      'binary_watch:\n  paths:\n    - sources/\n',
    );
    try {
      const check = await checkBinaryExtractHealth(engine);
      expect(check.status).toBe('warn');
      expect(check.message).toContain("'markitdown' not found");
      expect(check.message).toContain("pipx install 'markitdown[all]'");
    } finally {
      cleanup();
    }
  });
});
