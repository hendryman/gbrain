/**
 * Tests for src/integrations/granola-collector/src/digest.ts (v0.41.5 shape).
 *
 * Pins the new renderDigest output: no inline transcript section, new
 * frontmatter fields (granola_folder, project, transcript_path,
 * has_raw_transcript). Drives renderDigest with synthetic Note objects.
 */
import { describe, test, expect } from 'bun:test';
import { renderDigest } from '../../src/integrations/granola-collector/src/digest.ts';
import type { Note } from '../../src/integrations/granola-collector/src/types.ts';

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'not_abc123',
    object: 'note',
    title: 'JF Kaspar Meeting',
    owner: { name: 'Manuel', email: 'manuel@example.com' },
    created_at: '2026-05-27T06:24:50.791Z',
    updated_at: '2026-05-27T06:24:50.791Z',
    web_url: 'https://notes.granola.ai/d/xyz',
    calendar_event: {
      event_title: 'JF Kaspar',
      invitees: [{ email: 'lena@example.com' }],
      organiser: 'manuel@example.com',
      calendar_event_id: 'cal_abc',
      scheduled_start_time: '2026-05-27T06:30:00Z',
      scheduled_end_time: '2026-05-27T07:00:00Z',
    },
    attendees: [
      { name: 'Manuel', email: 'manuel@example.com' },
      { name: 'Lena', email: 'lena@example.com' },
    ],
    folder_membership: [
      { id: 'fld_kaspar', object: 'folder', name: 'Kaspar', parent_folder_id: null },
    ],
    summary_text: 'A meeting about KASPAR.',
    summary_markdown: '## Decisions\n\n- Ship by November.',
    transcript: null,
    ...overrides,
  };
}

describe('renderDigest — v0.41.5 frontmatter shape', () => {
  test('emits granola_folder + project + transcript fields for a non-excluded folder', () => {
    const out = renderDigest(makeNote(), 'Kaspar', '2026-05-27-jf-kaspar-meeting', {
      excluded: false,
    });
    expect(out).toContain('type: meeting');
    expect(out).toContain('granola_folder: "Kaspar"');
    expect(out).toContain('project: kaspar');
    expect(out).toContain('has_raw_transcript: false');
    // No transcript present → no transcript_path field either.
    expect(out).not.toContain('transcript_path:');
  });

  test('omits the project field when excluded=true', () => {
    const out = renderDigest(makeNote(), 'Write Email', '2026-05-26-some-draft', {
      excluded: true,
    });
    expect(out).toContain('granola_folder: "Write Email"');
    expect(out).not.toMatch(/^project:/m);
    expect(out).toContain('has_raw_transcript: false');
  });

  test('emits transcript_path + has_raw_transcript: true when transcript present', () => {
    const note = makeNote({
      transcript: [
        {
          speaker: { source: 'microphone', diarization_label: 'Manuel' },
          text: 'Hello.',
          start_time: '2026-05-27T06:30:00.000Z',
          end_time: '2026-05-27T06:30:05.000Z',
        },
      ],
    });
    const out = renderDigest(note, 'Kaspar', '2026-05-27-jf-kaspar-meeting', { excluded: false });
    expect(out).toContain('has_raw_transcript: true');
    expect(out).toContain('transcript_path: 2026-05-27-jf-kaspar-meeting.raw/transcript.txt');
  });
});

describe('renderDigest — no inline transcript section', () => {
  test('NEVER emits ## Transcript section in the body', () => {
    const note = makeNote({
      transcript: [
        {
          speaker: { source: 'microphone', diarization_label: 'A' },
          text: 'hello',
          start_time: '2026-05-27T06:30:00.000Z',
          end_time: '2026-05-27T06:30:05.000Z',
        },
      ],
    });
    const out = renderDigest(note, 'Kaspar', '2026-05-27-test', { excluded: false });
    expect(out).not.toContain('## Transcript');
    expect(out).not.toContain('**A** [');
  });
});

describe('renderDigest — body sections preserved', () => {
  test('Granola Summary section still emitted', () => {
    const out = renderDigest(makeNote(), 'Kaspar', '2026-05-27-test', { excluded: false });
    expect(out).toContain('## Granola Summary');
    expect(out).toContain('Ship by November');
  });

  test('falls back to summary_text when summary_markdown is null', () => {
    const out = renderDigest(
      makeNote({ summary_markdown: null }),
      'Kaspar',
      '2026-05-27-test',
      { excluded: false },
    );
    expect(out).toContain('A meeting about KASPAR.');
  });

  test('uses _(no summary)_ when both summary fields are nullish', () => {
    // Note's TypeScript shape says summary_text is `string`, but the
    // collector's `??` fallback only triggers on null/undefined. Mirror
    // pre-v0.41.5 behavior; test the truly-nullish case.
    const note = makeNote({ summary_markdown: null });
    (note as { summary_text: unknown }).summary_text = null;
    const out = renderDigest(note, 'Kaspar', '2026-05-27-test', { excluded: false });
    expect(out).toContain('_(no summary)_');
  });
});

describe('renderDigest — attendees + calendar preserved', () => {
  test('attendees line preserves shape', () => {
    const out = renderDigest(makeNote(), 'Kaspar', '2026-05-27-test', { excluded: false });
    expect(out).toContain('attendees:');
    expect(out).toContain('"Manuel"');
    expect(out).toContain('"lena@example.com"');
  });

  test('calendar fields preserved when present', () => {
    const out = renderDigest(makeNote(), 'Kaspar', '2026-05-27-test', { excluded: false });
    expect(out).toContain('calendar_event_id: cal_abc');
    expect(out).toContain('scheduled_start: 2026-05-27T06:30:00Z');
  });
});
