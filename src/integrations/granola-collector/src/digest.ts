import type { Note } from './types.js';

export function renderDigest(note: Note, folderName: string): string {
  const lines: string[] = [];
  const folders = note.folder_membership.map(f => f.name);
  lines.push('---');
  lines.push('schema_version: 1');
  lines.push('source: granola');
  lines.push(`granola_id: ${note.id}`);
  lines.push(`granola_web_url: ${note.web_url}`);
  lines.push(`title: ${JSON.stringify(note.title ?? '(untitled)')}`);
  lines.push(`created_at: ${note.created_at}`);
  lines.push(`folders: ${JSON.stringify(folders)}`);
  lines.push('attendees:');
  for (const a of note.attendees) lines.push(`  - { name: ${JSON.stringify(a.name ?? '')}, email: ${JSON.stringify(a.email)} }`);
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
  if (note.transcript && note.transcript.length > 0) {
    lines.push('## Transcript');
    lines.push('');
    for (const seg of note.transcript) {
      const speaker = seg.speaker.diarization_label ?? seg.speaker.source;
      const time = seg.start_time.slice(11, 19);
      lines.push(`**${speaker}** [${time}] ${seg.text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
