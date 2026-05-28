export interface NoteSummary { id: string; object: 'note'; title: string | null; owner: { name: string | null; email: string }; created_at: string; updated_at: string; }
export interface TranscriptSeg { speaker: { source: 'microphone' | 'speaker'; diarization_label?: string }; text: string; start_time: string; end_time: string; }
export interface Folder { id: string; object: 'folder'; name: string; parent_folder_id: string | null; }
export interface Note {
  id: string; object: 'note'; title: string | null;
  owner: { name: string | null; email: string };
  created_at: string; updated_at: string; web_url: string;
  calendar_event: { event_title: string | null; invitees: { email: string }[]; organiser: string | null; calendar_event_id: string | null; scheduled_start_time: string | null; scheduled_end_time: string | null } | null;
  attendees: { name: string | null; email: string }[];
  folder_membership: Folder[];
  summary_text: string;
  summary_markdown: string | null;
  transcript: TranscriptSeg[] | null;
}
export interface State {
  schema_version: 1;
  last_created_at_iso: string | null;
  last_run_at: string | null;
  seen_ids: Record<string, string>;
  folders: Record<string, Folder>;
  folders_refreshed_at: string | null;
  /**
   * v0.41.5+ one-shot migration timestamp. When null/undefined, the
   * collector's next run will migrate any existing staging digests under
   * `~/.gbrain/integrations/granola/digests/` to `~/brain/meetings/`,
   * extracting transcripts to `.raw/` sidecars and auto-scaffolding
   * project pages for non-excluded folders. Once stamped, the migration
   * never re-runs.
   *
   * Old (pre-v0.41.5) state.json files don't have this field; the
   * collector treats `undefined` and `null` identically as "run the
   * migration on next invocation." This is intentionally back-compat —
   * no migration of state.json itself needed.
   */
  migrated_to_brain_at?: string | null;
}
export class GranolaApiError extends Error {
  constructor(public status: number, public body: string) { super(`Granola API HTTP ${status}: ${body.slice(0, 200)}`); }
}
export class NoteNotReadyError extends Error {
  constructor(public id: string) { super(`Note ${id} not ready (404)`); }
}
