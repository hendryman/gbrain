/**
 * Tests for src/integrations/granola-collector/src/preferences.ts.
 *
 * Pure parser + default-write logic. Real filesystem in tmpdir, no
 * environment mutation.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  loadPreferences,
  parsePreferences,
  GranolaPreferencesError,
} from '../../src/integrations/granola-collector/src/preferences.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'granola-prefs-'));
});

afterEach(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {}
});

describe('parsePreferences — happy path', () => {
  test('parses the default body shape', () => {
    const body = `exclude_from_project_scaffold:
  - "Write Email"
  - "Drafts"
`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.has('Write Email')).toBe(true);
    expect(prefs.exclude_from_project_scaffold.has('Drafts')).toBe(true);
    expect(prefs.exclude_from_project_scaffold.size).toBe(2);
  });

  test('empty list returns empty set', () => {
    const body = `exclude_from_project_scaffold: []\n`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.size).toBe(0);
  });

  test('handles single-quoted entries', () => {
    const body = `exclude_from_project_scaffold:\n  - 'Write Email'\n`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.has('Write Email')).toBe(true);
  });

  test('handles unquoted entries', () => {
    const body = `exclude_from_project_scaffold:\n  - WriteEmail\n`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.has('WriteEmail')).toBe(true);
  });

  test('ignores comments + blank lines', () => {
    const body = `# leading comment\n\nexclude_from_project_scaffold:\n  # inline comment\n  - "A"\n  - "B"  # trailing comment\n\n# trailing\n`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.has('A')).toBe(true);
    expect(prefs.exclude_from_project_scaffold.has('B')).toBe(true);
    expect(prefs.exclude_from_project_scaffold.size).toBe(2);
  });

  test('comments inside quoted strings are preserved', () => {
    const body = `exclude_from_project_scaffold:\n  - "A # not a comment"\n`;
    const prefs = parsePreferences(body);
    expect(prefs.exclude_from_project_scaffold.has('A # not a comment')).toBe(true);
  });
});

describe('parsePreferences — error surfaces', () => {
  test('rejects inline scalar value for exclude_from_project_scaffold', () => {
    expect(() => parsePreferences('exclude_from_project_scaffold: just-a-string\n')).toThrow(
      GranolaPreferencesError,
    );
  });

  test('rejects empty list entries', () => {
    try {
      parsePreferences('exclude_from_project_scaffold:\n  - ""\n');
      throw new Error('expected throw');
    } catch (e) {
      expect((e as GranolaPreferencesError).code).toBe('invalid_entry');
    }
  });

  test('rejects indented non-list lines under exclude', () => {
    try {
      parsePreferences('exclude_from_project_scaffold:\n  random: not_a_list\n');
      throw new Error('expected throw');
    } catch (e) {
      expect((e as GranolaPreferencesError).code).toBe('invalid_exclude_shape');
    }
  });

  test('returns empty set when no exclude_from_project_scaffold section present', () => {
    const prefs = parsePreferences('other_key: value\n');
    expect(prefs.exclude_from_project_scaffold.size).toBe(0);
  });
});

describe('loadPreferences — first run writes default', () => {
  test('creates preferences.yaml when missing + returns the parsed default', () => {
    const prefs = loadPreferences(workdir);
    expect(existsSync(join(workdir, 'preferences.yaml'))).toBe(true);
    expect(prefs.exclude_from_project_scaffold.has('Write Email')).toBe(true);
    // Default file should have explanatory comments.
    const content = readFileSync(join(workdir, 'preferences.yaml'), 'utf-8');
    expect(content).toContain('# Granola collector preferences');
    expect(content).toContain('# The Write Email folder');
  });

  test('re-reads on subsequent runs without rewriting', () => {
    loadPreferences(workdir); // first call writes default
    const path = join(workdir, 'preferences.yaml');
    const firstMtime = readFileSync(path);
    // Edit the file manually
    writeFileSync(
      path,
      `exclude_from_project_scaffold:\n  - "Custom Folder"\n`,
    );
    const prefs = loadPreferences(workdir);
    expect(prefs.exclude_from_project_scaffold.has('Custom Folder')).toBe(true);
    expect(prefs.exclude_from_project_scaffold.has('Write Email')).toBe(false);
    // Defensive: confirm the default body wasn't restored.
    expect(readFileSync(path, 'utf-8')).not.toContain('# Granola collector preferences');
  });
});
