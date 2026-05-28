/**
 * Tests for src/integrations/dropbox-llm-collector/src/scaffold.ts.
 *
 * Pure functions (no Dropbox dependency). Drives the scaffold writer
 * against a real-filesystem tmpdir to pin idempotence + frontmatter
 * shape + source-list ordering.
 *
 * IRON-RULE contracts pinned here:
 *   - Scaffold's frontmatter has NO `slug:` field (avoids SLUG_MISMATCH).
 *   - Re-running the writer NEVER overwrites a user-edited scaffold.
 *   - Source-list is deterministic (sorted by filename).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  slugify,
  projectSlugFromLlmPath,
  projectDisplayFromLlmPath,
  writeProjectScaffoldIfMissing,
} from '../../src/integrations/dropbox-llm-collector/src/scaffold.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'dropbox-llm-scaffold-'));
});

afterEach(() => {
  try { rmSync(workdir, { recursive: true, force: true }); } catch {}
});

describe('slugify', () => {
  test('strips non-alphanumeric to hyphens', () => {
    expect(slugify('Hello World')).toBe('hello-world');
    expect(slugify('Foo_Bar 123')).toBe('foo-bar-123');
  });

  test('trims leading/trailing hyphens', () => {
    expect(slugify('--Foo--')).toBe('foo');
  });

  test('caps at 60 chars', () => {
    const long = 'a'.repeat(200);
    expect(slugify(long).length).toBe(60);
  });

  test('handles empty / pure-symbol input', () => {
    expect(slugify('')).toBe('');
    expect(slugify('!!!')).toBe('');
  });
});

describe('projectSlugFromLlmPath', () => {
  test('takes the segment before _llm', () => {
    expect(projectSlugFromLlmPath('/projects/after-the-algorithm/_llm')).toBe('after-the-algorithm');
  });

  test('case-insensitive _llm match', () => {
    expect(projectSlugFromLlmPath('/Projects/Foo Bar/_LLM')).toBe('foo-bar');
  });

  test('falls back to second-to-last segment when no _llm', () => {
    expect(projectSlugFromLlmPath('/a/b/c')).toBe('b');
  });

  test('handles the user\'s real paths', () => {
    expect(projectSlugFromLlmPath('/projects/2025 digitale kultur/_llm')).toBe('2025-digitale-kultur');
    expect(projectSlugFromLlmPath('/projects/2026 innosuisse booster/_llm')).toBe('2026-innosuisse-booster');
  });
});

describe('projectDisplayFromLlmPath', () => {
  test('returns the human-readable segment before _llm', () => {
    expect(projectDisplayFromLlmPath('/projects/2025 digitale kultur/_llm', '2025-digitale-kultur')).toBe('2025 digitale kultur');
  });

  test('falls back to slug when path shape unexpected', () => {
    expect(projectDisplayFromLlmPath('/just-a-string', 'fallback-slug')).toBe('fallback-slug');
  });
});

describe('writeProjectScaffoldIfMissing — happy path', () => {
  test('creates a new scaffold with proper frontmatter', () => {
    const result = writeProjectScaffoldIfMissing(
      workdir,
      '2025-digitale-kultur',
      '2025 Digitale Kultur',
      ['beschrieb.pdf', 'budget.pdf'],
      '2026-05-27',
    );
    expect(result).toBe('created');
    const path = join(workdir, 'projects', '2025-digitale-kultur.md');
    expect(existsSync(path)).toBe(true);
    const body = readFileSync(path, 'utf-8');
    expect(body).toMatch(/^---\n/);
    expect(body).toContain('type: project\n');
    expect(body).toContain('status: active\n');
    expect(body).toContain('sources_dir: sources/2025-digitale-kultur/\n');
    expect(body).toContain('collector: dropbox-llm\n');
    expect(body).toContain('# 2025 Digitale Kultur');
  });

  test('frontmatter has NO slug: field (SLUG_MISMATCH avoidance)', () => {
    writeProjectScaffoldIfMissing(
      workdir,
      'foo',
      'Foo',
      ['a.pdf'],
      '2026-05-27',
    );
    const body = readFileSync(join(workdir, 'projects', 'foo.md'), 'utf-8');
    // The body MIGHT contain "slug" inside the source-dir path; assert
    // the frontmatter line specifically.
    expect(body).not.toMatch(/^slug:/m);
  });

  test('lists each source with binary + companion links', () => {
    writeProjectScaffoldIfMissing(
      workdir,
      'p',
      'P',
      ['budget.pdf', 'beschrieb.pdf', 'lois.pdf'],
      '2026-05-27',
    );
    const body = readFileSync(join(workdir, 'projects', 'p.md'), 'utf-8');
    // Sorted (alpha): beschrieb, budget, lois
    expect(body).toContain('- [beschrieb.pdf](../sources/p/beschrieb.pdf) · [extracted](../sources/p/_md/beschrieb.pdf.md)');
    expect(body).toContain('- [budget.pdf](../sources/p/budget.pdf) · [extracted](../sources/p/_md/budget.pdf.md)');
    expect(body).toContain('- [lois.pdf](../sources/p/lois.pdf) · [extracted](../sources/p/_md/lois.pdf.md)');

    // Determinism: order is alphabetical regardless of input order.
    const lines = body.split('\n');
    const sourceLines = lines.filter((l) => l.startsWith('- ['));
    expect(sourceLines[0]).toContain('beschrieb');
    expect(sourceLines[1]).toContain('budget');
    expect(sourceLines[2]).toContain('lois');
  });

  test('uses placeholder when source list is empty', () => {
    writeProjectScaffoldIfMissing(workdir, 'empty', 'Empty', [], '2026-05-27');
    const body = readFileSync(join(workdir, 'projects', 'empty.md'), 'utf-8');
    expect(body).toContain('_(no source files yet');
  });

  test('includes the today timestamp in the auto-generated header', () => {
    writeProjectScaffoldIfMissing(
      workdir,
      'p',
      'P',
      ['a.pdf'],
      '2026-12-25',
    );
    const body = readFileSync(join(workdir, 'projects', 'p.md'), 'utf-8');
    expect(body).toContain('on 2026-12-25');
  });

  test('returns existing for re-runs (user edits preserved)', () => {
    // First write
    expect(
      writeProjectScaffoldIfMissing(workdir, 'p', 'P', ['a.pdf'], '2026-05-27'),
    ).toBe('created');

    // User edits the scaffold
    const path = join(workdir, 'projects', 'p.md');
    const userBody = '---\ntype: project\n---\n\n# P\n\nI wrote this by hand and the collector must NOT touch it.';
    writeFileSync(path, userBody);

    // Re-run
    expect(
      writeProjectScaffoldIfMissing(workdir, 'p', 'P', ['a.pdf', 'b.pdf'], '2026-05-28'),
    ).toBe('exists');

    // User's edit survives
    const body = readFileSync(path, 'utf-8');
    expect(body).toBe(userBody);
  });
});

describe('writeProjectScaffoldIfMissing — atomic write', () => {
  test('no .tmp file left behind on success', () => {
    writeProjectScaffoldIfMissing(workdir, 'p', 'P', ['a.pdf'], '2026-05-27');
    expect(existsSync(join(workdir, 'projects', 'p.md.tmp'))).toBe(false);
    expect(existsSync(join(workdir, 'projects', 'p.md'))).toBe(true);
  });
});
