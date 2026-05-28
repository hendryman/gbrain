/**
 * Tests for src/integrations/granola-collector/src/transcript.ts.
 *
 * Pure helpers with real-fs writes. Pins the TSV format + path shape +
 * atomic-write contract.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  extractTranscriptFile,
  transcriptCompanionPath,
  transcriptCompanionRelPath,
  writeTranscriptAtomic,
} from '../../src/integrations/granola-collector/src/transcript.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'granola-transcript-'));
});

afterEach(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {}
});

describe('extractTranscriptFile', () => {
  test('returns empty string for null transcript', () => {
    expect(extractTranscriptFile(null)).toBe('');
  });

  test('returns empty string for empty array', () => {
    expect(extractTranscriptFile([])).toBe('');
  });

  test('formats one segment as TSV', () => {
    const out = extractTranscriptFile([
      {
        speaker: { source: 'microphone', diarization_label: 'Manuel' },
        text: 'Hello world.',
        start_time: '2026-05-27T10:00:00.000Z',
        end_time: '2026-05-27T10:00:05.000Z',
      },
    ]);
    expect(out).toBe('10:00:00\tManuel\tHello world.');
  });

  test('falls back to speaker.source when no diarization_label', () => {
    const out = extractTranscriptFile([
      {
        speaker: { source: 'speaker' },
        text: 'No label here.',
        start_time: '2026-05-27T10:00:00.000Z',
        end_time: '2026-05-27T10:00:05.000Z',
      },
    ]);
    expect(out).toBe('10:00:00\tspeaker\tNo label here.');
  });

  test('joins multi-segment with newlines', () => {
    const out = extractTranscriptFile([
      {
        speaker: { source: 'microphone', diarization_label: 'A' },
        text: 'First.',
        start_time: '2026-05-27T10:00:00.000Z',
        end_time: '2026-05-27T10:00:05.000Z',
      },
      {
        speaker: { source: 'speaker', diarization_label: 'B' },
        text: 'Second.',
        start_time: '2026-05-27T10:00:05.000Z',
        end_time: '2026-05-27T10:00:10.000Z',
      },
    ]);
    expect(out).toBe('10:00:00\tA\tFirst.\n10:00:05\tB\tSecond.');
  });

  test('defangs literal tabs + newlines in text', () => {
    const out = extractTranscriptFile([
      {
        speaker: { source: 'microphone' },
        text: 'tab\there\nand newline.',
        start_time: '2026-05-27T10:00:00.000Z',
        end_time: '2026-05-27T10:00:05.000Z',
      },
    ]);
    expect(out).toContain('tab    here');
    expect(out).toContain('and newline');
    expect(out.split('\n').length).toBe(1); // single segment = single line
  });
});

describe('transcriptCompanionPath + RelPath', () => {
  test('returns absolute path under brainDir/meetings/<slug>.raw/transcript.txt', () => {
    expect(transcriptCompanionPath('/Users/foo/brain', '2026-05-27-kaspar-jf')).toBe(
      '/Users/foo/brain/meetings/2026-05-27-kaspar-jf.raw/transcript.txt',
    );
  });

  test('relative path uses the same shape', () => {
    expect(transcriptCompanionRelPath('2026-05-27-kaspar-jf')).toBe(
      '2026-05-27-kaspar-jf.raw/transcript.txt',
    );
  });
});

describe('writeTranscriptAtomic', () => {
  test('skips on empty body', () => {
    const path = join(workdir, 'foo.raw', 'transcript.txt');
    expect(writeTranscriptAtomic(path, '')).toBe('skipped');
    expect(existsSync(path)).toBe(false);
  });

  test('creates .raw/ dir + writes body atomically', () => {
    const path = join(workdir, '2026-05-27-foo.raw', 'transcript.txt');
    expect(writeTranscriptAtomic(path, 'transcript body')).toBe('written');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe('transcript body');
    // No .tmp leftover.
    expect(existsSync(path + '.tmp')).toBe(false);
  });
});
