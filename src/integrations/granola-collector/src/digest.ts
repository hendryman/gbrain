import type { Note } from './types.js';
import { slugify } from './scaffold.js';
import { transcriptCompanionRelPath } from './transcript.js';

/**
 * v0.41.5+ digest renderer.
 *
 * What changed from pre-v0.41.5:
 *   - The `## Transcript` section is GONE. Transcripts land in a `.raw/`
 *     sidecar file (see transcript.ts); they're no longer ingested into
 *     the brain DB as searchable content. Polluted-search bug closed.
 *   - New frontmatter fields:
 *       granola_folder   — raw folder name (case-sensitive, never normalized)
 *       project          — slugified folder name (omitted when folder is excluded)
 *       transcript_path  — repo-relative path to the .raw/ sidecar
 *       has_raw_transcript — boolean, true when transcript was captured
 *   - Meeting writes go DIRECTLY to ~/brain/meetings/<date>-<slug>.md
 *     (the index.ts caller resolves the path; this module just produces
 *     the markdown body).
 *
 * The `excluded` argument controls whether the `project:` frontmatter
 * field is emitted. When the granola folder is in the preferences
 * exclusion list, the meeting still lands in ~/brain/meetings/ but does
 * NOT carry a project link (and the collector doesn't auto-scaffold a
 * project page either).
 */
export function renderDigest(
  note: Note,
  folderName: string,
  meetingSlug: string,
  opts: { excluded: boolean },
): string {
  const lines: string[] = [];
  const folders = note.folder_membership.map((f) => f.name);
  const projectSlug = slugify(folderName);
  const hasTranscript = !!(note.transcript && note.transcript.length > 0);

  lines.push('---');
  lines.push('type: meeting');
  lines.push('schema_version: 1');
  lines.push('source: granola');
  lines.push(`granola_id: ${note.id}`);
  lines.push(`granola_web_url: ${note.web_url}`);
  lines.push(`title: ${JSON.stringify(note.title ?? '(untitled)')}`);
  lines.push(`created_at: ${note.created_at}`);
  lines.push(`folders: ${JSON.stringify(folders)}`);
  lines.push(`granola_folder: ${JSON.stringify(folderName)}`);
  if (!opts.excluded) {
    lines.push(`project: ${projectSlug}`);
  }
  if (hasTranscript) {
    lines.push(`transcript_path: ${transcriptCompanionRelPath(meetingSlug)}`);
    lines.push(`has_raw_transcript: true`);
  } else {
    lines.push(`has_raw_transcript: false`);
  }
  lines.push('attendees:');
  for (const a of note.attendees) {
    lines.push(`  - { name: ${JSON.stringify(a.name ?? '')}, email: ${JSON.stringify(a.email)} }`);
  }
  if (note.calendar_event) {
    lines.push(`calendar_event_id: ${note.calendar_event.calendar_event_id ?? 'null'}`);
    lines.push(`scheduled_start: ${note.calendar_event.scheduled_start_time ?? 'null'}`);
    lines.push(`scheduled_end: ${note.calendar_event.scheduled_end_time ?? 'null'}`);
  }
  lines.push('---');
  lines.push('');
  lines.push(`# ${note.title ?? '(untitled)'}`);
  lines.push('');
  lines.push('## Granola Summary');
  lines.push('');
  lines.push(note.summary_markdown ?? note.summary_text ?? '_(no summary)_');
  lines.push('');
  // NOTE: `## Transcript` section deliberately omitted. Transcript lives at
  // the `.raw/transcript.txt` sidecar referenced via `transcript_path`.
  return lines.join('\n');
}
