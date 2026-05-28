/**
 * Pure transcript-extraction helpers for the granola collector (v0.41.5+).
 *
 * The granola API returns each meeting's transcript as an array of
 * `TranscriptSeg` blocks. Pre-v0.41.5, those blocks were embedded inline
 * in the meeting markdown under a `## Transcript` section — and therefore
 * ingested into the brain DB as searchable content. That polluted search
 * results: every meeting matched on every word ever spoken.
 *
 * v0.41.5 splits the two: the curated note lands in `~/brain/meetings/<slug>.md`
 * (ingested), and the raw transcript lands in
 * `~/brain/meetings/<slug>.raw/transcript.txt` (NOT ingested — the `.raw/`
 * sidecar is pruned by `src/core/sync.ts:pruneDir`). The user / chat agent
 * can still reach the transcript via the frontmatter `transcript_path`
 * field for the rare "scroll back to what was actually said" case.
 *
 * Format: TSV-shape, one segment per line: `<HH:MM:SS>\t<speaker>\t<text>`.
 * Speaker = `diarization_label` when present, else `speaker.source`. No
 * markdown formatting; the file is a flat text dump.
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TranscriptSeg } from './types.js';

/**
 * Format the transcript array as a TSV string. Empty / null input yields
 * an empty string (caller decides whether to write the file).
 */
export function extractTranscriptFile(transcript: TranscriptSeg[] | null): string {
  if (!transcript || transcript.length === 0) return '';
  return transcript
    .map((seg) => {
      const speaker = seg.speaker.diarization_label ?? seg.speaker.source ?? 'unknown';
      // start_time is ISO-8601; pull HH:MM:SS out of position 11-19.
      const time = seg.start_time.length >= 19 ? seg.start_time.slice(11, 19) : seg.start_time;
      // Defang any literal tabs in text so the TSV stays parseable.
      const text = (seg.text ?? '').replace(/\t/g, '    ').replace(/\r\n|\n|\r/g, ' ');
      return `${time}\t${speaker}\t${text}`;
    })
    .join('\n');
}

/**
 * Compute the absolute path for a meeting's transcript companion file.
 * `<brainDir>/meetings/<slug>.raw/transcript.txt`.
 *
 * The `.raw/` directory is pruneDir-skipped, so the file lands on disk but
 * never enters the brain DB.
 */
export function transcriptCompanionPath(brainDir: string, slug: string): string {
  return join(brainDir, 'meetings', `${slug}.raw`, 'transcript.txt');
}

/**
 * Repo-relative path for the same file (used in meeting frontmatter so
 * the path round-trips across machines).
 */
export function transcriptCompanionRelPath(slug: string): string {
  return `${slug}.raw/transcript.txt`;
}

/**
 * Write the transcript text to disk atomically. `<target>.tmp` first,
 * then `rename`. Creates the `.raw/` directory if missing.
 *
 * Best-effort: on write failure, logs and continues (the meeting markdown
 * still lands; the user just doesn't get a transcript sidecar this round).
 */
export function writeTranscriptAtomic(targetPath: string, body: string): 'written' | 'skipped' | 'failed' {
  if (body.length === 0) return 'skipped';

  try {
    mkdirSync(dirname(targetPath), { recursive: true });
  } catch {
    // best-effort
  }

  try {
    const tmp = `${targetPath}.tmp`;
    writeFileSync(tmp, body, { encoding: 'utf-8' });
    renameSync(tmp, targetPath);
    return 'written';
  } catch (e) {
    console.error(
      `granola-collector: transcript write failed for ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 'failed';
  }
}
