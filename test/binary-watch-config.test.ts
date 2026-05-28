/**
 * Tests for src/core/binary-watch-config.ts.
 *
 * Pins every gate in the binary_watch contract:
 *   - feature opt-in: null repoPath, missing gbrain.yml, missing section → null (not throw)
 *   - paths required + non-empty → empty_paths
 *   - paths repo-relative + no traversal → invalid_path
 *   - output_subdir shape gate → invalid_output_subdir
 *   - formats allow-list shape → invalid_format
 *   - max_bytes positive int → invalid_max_bytes
 *   - converter shape (no slashes) → invalid_converter
 *   - happy paths apply defaults + normalize trailing slashes
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  loadBinaryWatchConfig,
  normalizeAndValidate,
  BinaryWatchConfigError,
} from '../src/core/binary-watch-config.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'binary-watch-config-'));
});

afterEach(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

function writeYaml(content: string): string {
  const path = join(workdir, 'gbrain.yml');
  writeFileSync(path, content);
  return path;
}

describe('loadBinaryWatchConfig — opt-in absence semantics', () => {
  it('returns null when repoPath is null (feature off by default)', () => {
    expect(loadBinaryWatchConfig(null)).toBeNull();
    expect(loadBinaryWatchConfig(undefined)).toBeNull();
  });

  it('returns null when gbrain.yml does not exist', () => {
    expect(loadBinaryWatchConfig(workdir)).toBeNull();
  });

  it('returns null when gbrain.yml has no binary_watch section', () => {
    writeYaml('storage:\n  db_tracked:\n    - originals/\n');
    expect(loadBinaryWatchConfig(workdir)).toBeNull();
  });

  it('returns null when gbrain.yml is empty', () => {
    writeYaml('');
    expect(loadBinaryWatchConfig(workdir)).toBeNull();
  });
});

describe('loadBinaryWatchConfig — parse_error', () => {
  it('throws parse_error on malformed YAML', () => {
    writeYaml('binary_watch:\n  paths: [unclosed\n');
    expect(() => loadBinaryWatchConfig(workdir)).toThrow(BinaryWatchConfigError);
    try {
      loadBinaryWatchConfig(workdir);
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('parse_error');
    }
  });

  it('throws parse_error when binary_watch is a scalar instead of a mapping', () => {
    writeYaml('binary_watch: "not a mapping"\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('parse_error');
    }
  });

  it('throws parse_error when binary_watch is an array instead of a mapping', () => {
    writeYaml('binary_watch:\n  - sources/\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('parse_error');
    }
  });
});

describe('loadBinaryWatchConfig — empty_paths', () => {
  it('throws empty_paths when paths is omitted', () => {
    writeYaml('binary_watch:\n  formats:\n    - pdf\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('empty_paths');
    }
  });

  it('throws empty_paths when paths is []', () => {
    writeYaml('binary_watch:\n  paths: []\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('empty_paths');
    }
  });
});

describe('loadBinaryWatchConfig — invalid_path', () => {
  it('throws on absolute path', () => {
    writeYaml('binary_watch:\n  paths:\n    - /Users/foo/sources/\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_path');
    }
  });

  it('throws on ~-prefixed path', () => {
    writeYaml('binary_watch:\n  paths:\n    - ~/Documents/\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_path');
    }
  });

  it('throws on path-traversal segment ..', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/../etc/\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_path');
    }
  });

  it('throws on empty-string path entry', () => {
    writeYaml('binary_watch:\n  paths:\n    - ""\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_path');
    }
  });
});

describe('loadBinaryWatchConfig — invalid_output_subdir', () => {
  it('throws on output_subdir with slash', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  output_subdir: a/b\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_output_subdir');
    }
  });

  it('throws on output_subdir with leading dot', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  output_subdir: .md\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_output_subdir');
    }
  });

  it('accepts output_subdir with leading underscore (default _md)', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  output_subdir: _md\n');
    const cfg = loadBinaryWatchConfig(workdir);
    expect(cfg!.output_subdir).toBe('_md');
  });

  it('throws on output_subdir with uppercase', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  output_subdir: MD\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_output_subdir');
    }
  });

  it('throws on empty output_subdir', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  output_subdir: ""\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_output_subdir');
    }
  });
});

describe('loadBinaryWatchConfig — invalid_format', () => {
  it('throws on format with leading dot', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  formats:\n    - .pdf\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_format');
    }
  });

  it('throws on uppercase format', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  formats:\n    - PDF\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_format');
    }
  });

  it('throws on empty formats array', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  formats: []\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_format');
    }
  });

  it('throws on format with hyphen or special char', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  formats:\n    - "pdf-x"\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_format');
    }
  });
});

describe('loadBinaryWatchConfig — invalid_max_bytes', () => {
  it('throws on negative max_bytes', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  max_bytes: -1\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_max_bytes');
    }
  });

  it('throws on zero max_bytes', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  max_bytes: 0\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_max_bytes');
    }
  });

  it('throws on non-integer max_bytes', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  max_bytes: 1.5\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_max_bytes');
    }
  });

  it('throws on string max_bytes', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  max_bytes: "50000000"\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_max_bytes');
    }
  });
});

describe('loadBinaryWatchConfig — invalid_converter', () => {
  it('throws on converter containing /', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  converter: /usr/bin/foo\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_converter');
    }
  });

  it('throws on empty converter', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n  converter: ""\n');
    try {
      loadBinaryWatchConfig(workdir);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_converter');
    }
  });
});

describe('loadBinaryWatchConfig — happy paths + defaults', () => {
  it('returns config with defaults when only paths is set', () => {
    writeYaml('binary_watch:\n  paths:\n    - sources/\n');
    const cfg = loadBinaryWatchConfig(workdir);
    expect(cfg).not.toBeNull();
    expect(cfg!.paths).toEqual(['sources/']);
    expect(cfg!.output_subdir).toBe('_md');
    expect(cfg!.formats).toEqual(['pdf', 'docx', 'pptx', 'xlsx']);
    expect(cfg!.max_bytes).toBe(50_000_000);
    expect(cfg!.converter).toBe('markitdown');
  });

  it('normalizes trailing slash on paths', () => {
    writeYaml(`binary_watch:
  paths:
    - sources
    - inbox/
`);
    const cfg = loadBinaryWatchConfig(workdir);
    expect(cfg!.paths).toEqual(['sources/', 'inbox/']);
  });

  it('round-trips a fully-populated config', () => {
    writeYaml(`binary_watch:
  paths:
    - sources/
    - inbox/
    - imported/
  output_subdir: extracted
  formats:
    - pdf
    - docx
  max_bytes: 25000000
  converter: markitdown
`);
    const cfg = loadBinaryWatchConfig(workdir);
    expect(cfg).toEqual({
      paths: ['sources/', 'inbox/', 'imported/'],
      output_subdir: 'extracted',
      formats: ['pdf', 'docx'],
      max_bytes: 25_000_000,
      converter: 'markitdown',
    });
  });

  it('coexists with other gbrain.yml sections', () => {
    writeYaml(`storage:
  db_tracked:
    - originals/
binary_watch:
  paths:
    - sources/
archive-crawler:
  scan_paths:
    - /Users/foo/Documents/
`);
    const cfg = loadBinaryWatchConfig(workdir);
    expect(cfg!.paths).toEqual(['sources/']);
  });
});

describe('normalizeAndValidate — pure', () => {
  it('rejects non-string path entries', () => {
    try {
      normalizeAndValidate({ paths: [42 as unknown as string] });
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_path');
    }
  });

  it('rejects non-string format entries', () => {
    try {
      normalizeAndValidate({
        paths: ['sources/'],
        formats: [42 as unknown as string],
      });
      throw new Error('expected throw');
    } catch (e) {
      expect((e as BinaryWatchConfigError).code).toBe('invalid_format');
    }
  });

  it('accepts a minimal config', () => {
    const cfg = normalizeAndValidate({ paths: ['sources/'] });
    expect(cfg.paths).toEqual(['sources/']);
    expect(cfg.output_subdir).toBe('_md');
  });
});
