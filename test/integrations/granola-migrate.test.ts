/**
 * Tests for src/integrations/granola-collector/src/migrate.ts.
 *
 * One-shot staging → ~/brain/meetings/ migration. Pure helpers + a
 * real-fs end-to-end run against a tmpdir.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  migrateStagingDigests,
  splitFrontmatter,
  splitTranscript,
  transformOneDigest,
} from '../../src/integrations/granola-collector/src/migrate.ts';
import type { State } from '../../src/integrations/granola-collector/src/types.ts';

let workdir: string;
let stagingDir: string;
let brainDir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), 'granola-migrate-'));
  stagingDir = join(workdir, 'staging');
  brainDir = join(workdir, 'brain');
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(workdir, { recursive: true, force: true });
  } catch {}
});

function makeState(): State & { migrated_to_brain_at?: string | null } {
  return {
    schema_version: 1,
    last_created_at_iso: null,
    last_run_at: null,
    seen_ids: {},
    folders: {},
    folders_refreshed_at: null,
    migrated_to_brain_at: null,
  };
}

const SAMPLE_OLD_DIGEST = `---
schema_version: 1
source: granola
granola_id: not_abc123
granola_web_url: https://notes.granola.ai/d/xyz
title: "JF Kaspar Meeting"
created_at: 2026-05-27T06:24:50.791Z
folders: ["Kaspar"]
attendees:
  - { name: "Manuel", email: "manuel@example.com" }
  - { name: "Lena", email: "lena@example.com" }
calendar_event_id: cal_abc
scheduled_start: 2026-05-27T06:30:00Z
scheduled_end: 2026-05-27T07:00:00Z
---

# JF Kaspar Meeting

## Granola Summary

Curated notes from the meeting.

## Transcript

**Manuel** [06:30:05] Hello everyone.
**Lena** [06:30:10] Hi Manuel.
`;

describe('splitFrontmatter', () => {
  test('extracts top-level scalars + raw block', () => {
    const { frontmatter, fmBlock, body } = splitFrontmatter(SAMPLE_OLD_DIGEST);
    expect(frontmatter['granola_id']).toBe('not_abc123');
    expect(frontmatter['title']).toBe('"JF Kaspar Meeting"');
    expect(frontmatter['folders']).toBe('["Kaspar"]');
    // attendees: line captured as a top-level key but its value is empty
    // (the multi-line list lives on indented lines).
    expect(frontmatter['attendees']).toBe('');
    expect(fmBlock).toContain('attendees:');
    expect(fmBlock).toContain('- { name: "Manuel"');
    expect(body).toContain('# JF Kaspar Meeting');
  });

  test('handles missing frontmatter', () => {
    const { frontmatter, fmBlock, body } = splitFrontmatter('# Just a body\n');
    expect(Object.keys(frontmatter)).toHaveLength(0);
    expect(fmBlock).toBe('');
    expect(body).toBe('# Just a body\n');
  });
});

describe('splitTranscript', () => {
  test('returns body + transcript split', () => {
    const body = `# Title

## Granola Summary

Notes.

## Transcript

**A** [00:01] hello
**B** [00:02] hi
`;
    const { bodyClean, transcriptText } = splitTranscript(body);
    expect(bodyClean).toContain('## Granola Summary');
    expect(bodyClean).not.toContain('## Transcript');
    expect(transcriptText).toContain('**A**');
    expect(transcriptText).toContain('**B**');
  });

  test('handles missing transcript', () => {
    const { bodyClean, transcriptText } = splitTranscript('# Title\n\nJust notes.\n');
    expect(transcriptText).toBe('');
    expect(bodyClean).toContain('Just notes.');
  });

  test('stops transcript at the next ## heading', () => {
    const body = `## Transcript

**A** [00:01] hello

## Other Section

Other content.
`;
    const { transcriptText } = splitTranscript(body);
    expect(transcriptText).toContain('**A**');
    expect(transcriptText).not.toContain('## Other Section');
  });
});

describe('transformOneDigest', () => {
  test('produces a clean transform for a typical old digest', () => {
    const t = transformOneDigest(SAMPLE_OLD_DIGEST, '2026-05-27-jf-kaspar-meeting.md', 'kaspar');
    expect(t.humanFolderName).toBe('Kaspar');
    expect(t.newSlug).toBe('2026-05-27-jf-kaspar-meeting');
    expect(t.bodyClean).toContain('## Granola Summary');
    expect(t.bodyClean).not.toContain('## Transcript');
    expect(t.transcriptText).toContain('**Manuel**');
  });
});

describe('migrateStagingDigests — happy path', () => {
  test('walks staging, writes new shape to brainDir/meetings/, scaffolds projects/', () => {
    // Set up staging dir with one folder + one digest.
    mkdirSync(join(stagingDir, 'digests', 'kaspar'), { recursive: true });
    writeFileSync(
      join(stagingDir, 'digests', 'kaspar', '2026-05-27-jf-kaspar-meeting.md'),
      SAMPLE_OLD_DIGEST,
    );

    const state = makeState();
    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(),
      state,
    });

    expect(result.skipped).toBe(false);
    expect(result.walked).toBe(1);
    expect(result.migrated).toBe(1);
    expect(result.scaffolds_created).toBe(1);
    expect(result.failed).toHaveLength(0);
    expect(state.migrated_to_brain_at).toBeDefined();

    // Meeting file lands.
    const meetingPath = join(brainDir, 'meetings', '2026-05-27-jf-kaspar-meeting.md');
    expect(existsSync(meetingPath)).toBe(true);
    const meetingBody = readFileSync(meetingPath, 'utf-8');
    expect(meetingBody).toContain('granola_folder: "Kaspar"');
    expect(meetingBody).toContain('project: kaspar');
    expect(meetingBody).toContain('transcript_path: 2026-05-27-jf-kaspar-meeting.raw/transcript.txt');
    expect(meetingBody).toContain('has_raw_transcript: true');
    // Old `## Transcript` section is gone.
    expect(meetingBody).not.toContain('## Transcript');
    // Attendees preserved (multi-line shape).
    expect(meetingBody).toContain('attendees:');
    expect(meetingBody).toContain('"Manuel"');

    // Transcript companion lands.
    const transcriptPath = join(brainDir, 'meetings', '2026-05-27-jf-kaspar-meeting.raw', 'transcript.txt');
    expect(existsSync(transcriptPath)).toBe(true);
    expect(readFileSync(transcriptPath, 'utf-8')).toContain('**Manuel**');

    // Project scaffold lands.
    const scaffoldPath = join(brainDir, 'projects', 'kaspar.md');
    expect(existsSync(scaffoldPath)).toBe(true);
    const scaffoldBody = readFileSync(scaffoldPath, 'utf-8');
    expect(scaffoldBody).toContain('collector: granola');
    expect(scaffoldBody).toContain('granola_folder: Kaspar');
  });
});

describe('migrateStagingDigests — exclusion list', () => {
  test('excluded folder gets meeting but no project field + no scaffold', () => {
    mkdirSync(join(stagingDir, 'digests', 'write-email'), { recursive: true });
    writeFileSync(
      join(stagingDir, 'digests', 'write-email', '2026-05-26-some-draft.md'),
      SAMPLE_OLD_DIGEST.replace('"Kaspar"', '"Write Email"'),
    );
    const state = makeState();

    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(['Write Email']),
      state,
    });

    expect(result.migrated).toBe(1);
    expect(result.scaffolds_created).toBe(0);
    expect(result.skipped_excluded).toBe(1);

    const meetingPath = join(brainDir, 'meetings', '2026-05-26-some-draft.md');
    expect(existsSync(meetingPath)).toBe(true);
    const body = readFileSync(meetingPath, 'utf-8');
    expect(body).toContain('granola_folder: "Write Email"');
    expect(body).not.toMatch(/^project:/m);

    // No project page scaffolded.
    expect(existsSync(join(brainDir, 'projects', 'write-email.md'))).toBe(false);
  });
});

describe('migrateStagingDigests — idempotency', () => {
  test('skips when migrated_to_brain_at is already set', () => {
    mkdirSync(join(stagingDir, 'digests', 'kaspar'), { recursive: true });
    writeFileSync(
      join(stagingDir, 'digests', 'kaspar', '2026-05-27-jf-kaspar-meeting.md'),
      SAMPLE_OLD_DIGEST,
    );
    const state = makeState();
    state.migrated_to_brain_at = '2026-05-27T08:00:00.000Z';

    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(),
      state,
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('already_migrated');
    expect(result.walked).toBe(0);
    // No files written.
    expect(existsSync(join(brainDir, 'meetings'))).toBe(false);
  });

  test('skips per-file when target already exists', () => {
    mkdirSync(join(stagingDir, 'digests', 'kaspar'), { recursive: true });
    writeFileSync(
      join(stagingDir, 'digests', 'kaspar', '2026-05-27-jf-kaspar-meeting.md'),
      SAMPLE_OLD_DIGEST,
    );
    // Pre-create the target as if the user already moved/edited it.
    mkdirSync(join(brainDir, 'meetings'), { recursive: true });
    writeFileSync(
      join(brainDir, 'meetings', '2026-05-27-jf-kaspar-meeting.md'),
      '# User edits here, never overwrite',
    );

    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(),
      state: makeState(),
    });

    expect(result.skipped_existing).toBe(1);
    expect(result.migrated).toBe(0);
    expect(readFileSync(join(brainDir, 'meetings', '2026-05-27-jf-kaspar-meeting.md'), 'utf-8')).toBe(
      '# User edits here, never overwrite',
    );
  });
});

describe('migrateStagingDigests — sentinel folder never scaffolds', () => {
  test('_unfiled / unfiled folder does NOT get a project page scaffold', () => {
    // The OLD collector created an `unfiled/` directory (slugified from
    // its own `_unfiled` sentinel for meetings with no folder). The
    // migration should still move the meetings BUT not create
    // `projects/unfiled.md`.
    mkdirSync(join(stagingDir, 'digests', 'unfiled'), { recursive: true });
    writeFileSync(
      join(stagingDir, 'digests', 'unfiled', '2026-05-24-orphan-note.md'),
      SAMPLE_OLD_DIGEST.replace('folders: ["Kaspar"]', 'folders: []'),
    );
    const state = makeState();

    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(),
      state,
    });

    expect(result.migrated).toBe(1);
    expect(result.scaffolds_created).toBe(0); // ← the load-bearing assertion
    expect(existsSync(join(brainDir, 'projects', 'unfiled.md'))).toBe(false);
    // The meeting still lands in ~/brain/meetings/.
    expect(existsSync(join(brainDir, 'meetings', '2026-05-24-orphan-note.md'))).toBe(true);
  });
});

describe('migrateStagingDigests — staging missing', () => {
  test('stamps success + reports skipped staging_missing when no staging exists', () => {
    rmSync(stagingDir, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    const newStaging = join(workdir, 'no-staging');
    mkdirSync(newStaging, { recursive: true });
    const state = makeState();

    const result = migrateStagingDigests({
      stagingDir: newStaging,
      brainDir,
      excludeFolders: new Set(),
      state,
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('staging_missing');
    expect(state.migrated_to_brain_at).toBeDefined();
  });
});

describe('migrateStagingDigests — multi-folder', () => {
  test('walks multiple folders and scaffolds each non-excluded one', () => {
    for (const folder of ['kaspar', 'ata-festival', 'cineminds']) {
      mkdirSync(join(stagingDir, 'digests', folder), { recursive: true });
      // Vary the folder name in frontmatter so each is recognizable.
      const folderName = folder === 'ata-festival' ? 'ATA Festival' : folder === 'cineminds' ? 'cineMINDS' : 'Kaspar';
      writeFileSync(
        join(stagingDir, 'digests', folder, `2026-05-27-${folder}-meeting.md`),
        SAMPLE_OLD_DIGEST.replace('"Kaspar"', `"${folderName}"`),
      );
    }

    const result = migrateStagingDigests({
      stagingDir,
      brainDir,
      excludeFolders: new Set(),
      state: makeState(),
    });

    expect(result.walked).toBe(3);
    expect(result.migrated).toBe(3);
    expect(result.scaffolds_created).toBe(3);
    expect(existsSync(join(brainDir, 'projects', 'kaspar.md'))).toBe(true);
    expect(existsSync(join(brainDir, 'projects', 'ata-festival.md'))).toBe(true);
    expect(existsSync(join(brainDir, 'projects', 'cineminds.md'))).toBe(true);
  });
});
