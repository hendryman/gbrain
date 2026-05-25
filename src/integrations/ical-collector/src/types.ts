/**
 * Types shared with the Swift ical-helper. Match the field names in
 * `src/integrations/ical-helper/Sources/ICalHelper/main.swift::EventRow`.
 *
 * Optional fields may be present-and-null OR absent depending on how the
 * Swift JSONEncoder serialized them; the consumer normalizes both shapes.
 */

export interface HelperEvent {
  /** Stable per-event identifier (calendarItemExternalIdentifier preferred). */
  uid: string;
  /** Source title — "iCloud", "On My Mac", "Google", "Exchange" etc. */
  source_title: string;
  /** Calendar display name within the source (e.g. "Work", "Family"). */
  calendar_title: string;
  /** Source type: local | exchange | caldav | mobileme | subscribed | birthdays | unknown. */
  calendar_type: string;
  title: string;
  location?: string | null;
  notes?: string | null;
  url?: string | null;
  /** ISO8601 UTC for timed events; YYYY-MM-DD for all-day. */
  start: string;
  end: string;
  all_day: boolean;
  status: 'none' | 'confirmed' | 'tentative' | 'canceled' | 'unknown';
  availability: 'not_supported' | 'busy' | 'free' | 'tentative' | 'unavailable' | 'unknown';
  organizer?: HelperParticipant | null;
  attendees: HelperParticipant[];
  timezone?: string | null;
  recurrence_id?: string | null;
  last_modified?: string | null;
  creation_date?: string | null;
}

export interface HelperParticipant {
  name?: string | null;
  email?: string | null;
  status: string;
  role: string;
  is_current_user: boolean;
}

export interface State {
  schema_version: 1;
  last_run_at: string | null;
  /**
   * Hash of the most recent helper output so we can detect "no changes
   * since last run" cheaply. Not load-bearing for correctness.
   */
  last_output_hash: string | null;
}

export interface HeartbeatEntry {
  ts: string;
  event: 'run_started' | 'run_completed' | 'run_failed' | 'probe';
  scanned: number;
  emitted: number;
  errors: number;
  details?: Record<string, unknown>;
  error?: string;
}

export interface CollectorOpts {
  /**
   * Collector state dir — stores state.json + heartbeat.jsonl. Always
   * lives under ~/.gbrain/integrations/ical-to-brain/ (gbrain state
   * plane), regardless of where the calendar daily files land.
   */
  rootDir: string;
  /**
   * hendryman fork patch (2026-05-25): output base dir for daily calendar
   * files + .raw/ archive + INDEX.md. Matches upstream calendar-to-brain
   * shape (recipes/calendar-to-brain.md:64-67).
   *
   * Default: ~/brain/daily/calendar (the canonical brain repo location
   * indexed by `gbrain sync`).
   *
   * Override precedence:
   *   1. --output-dir <path> flag → use literally
   *   2. --sandbox <dir> → <sandbox>/brain/daily/calendar (dev/test)
   *   3. default → ~/brain/daily/calendar
   *
   * The pre-v2026-05-25 default was the same path but ROOTED UNDER
   * rootDir (~/.gbrain/integrations/...) which was outside the brain
   * repo. That deviation is the bug this field fixes.
   */
  outputDir: string;
  /** Path to the built ical-helper binary. */
  helperPath: string;
  /** Window start as ISO8601 (UTC) OR null for now()-windowDaysBefore. */
  fromIso: string | null;
  toIso: string | null;
  /** Convenience when from/to not given: ±days around now. */
  windowDaysBefore: number;
  windowDaysAfter: number;
  /** Don't write anything to disk. */
  dryRun: boolean;
  /** Verbose stderr logging. */
  verbose: boolean;
}
