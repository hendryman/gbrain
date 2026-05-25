/**
 * Daily calendar digest renderer.
 *
 * Output format mirrors recipes/calendar-to-brain.md:
 *   - All-day events first, then timed events sorted by start time.
 *   - Cancelled events skipped (status === 'canceled').
 *   - Attendee filtering: conference rooms / mailing lists removed (see
 *     `recipes/calendar-to-brain.md` line ~314 for the documented pattern).
 *   - Calendar label in parens, location with 📍 emoji.
 *
 * Sample output:
 *
 *   # 2026-05-22 (Friday)
 *
 *   - All-day **My birthday** (Family)
 *   - 09:00-09:30 **Team standup** (Work) — with Alice, Bob, Carol
 *   - 10:00-11:00 **Board meeting** (Work) 📍 Office — with Diana, Eduardo
 */

import type { HelperEvent, HelperParticipant } from './types.js';

const RESOURCE_EMAIL_PATTERNS: readonly RegExp[] = [
  /@resource\.calendar\.google\.com$/i, // GSuite conference rooms
  /@group\.calendar\.google\.com$/i, // mailing-list-shaped calendars
];

const RESOURCE_NAME_PATTERNS: readonly RegExp[] = [
  /^conference room\b/i,
  /^room\b/i,
];

const DAY_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface DigestOptions {
  /** Caller's "current user" emails — used to drop self from the attendee list. */
  selfEmails?: readonly string[];
  /** Show empty-day placeholder if the bucket has zero non-cancelled events. */
  showEmptyDay?: boolean;
}

/**
 * Group helper events into per-day buckets keyed by `YYYY-MM-DD`. All-day
 * events use `start` (date string); timed events use the UTC date portion
 * of `start`. Multi-day events bind to their start date (the
 * calendar-to-brain reference does the same).
 */
export function groupEventsByDate(events: HelperEvent[]): Map<string, HelperEvent[]> {
  const out = new Map<string, HelperEvent[]>();
  for (const ev of events) {
    if (ev.status === 'canceled') continue;
    const date = dateBucket(ev);
    if (!out.has(date)) out.set(date, []);
    out.get(date)!.push(ev);
  }
  // Sort each day: all-day first, then timed by start.
  for (const list of out.values()) {
    list.sort(compareEventsForDay);
  }
  return out;
}

function dateBucket(ev: HelperEvent): string {
  // All-day: start is "YYYY-MM-DD".
  // Timed:   start is full ISO; date portion is first 10 chars.
  return ev.start.slice(0, 10);
}

function compareEventsForDay(a: HelperEvent, b: HelperEvent): number {
  if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
  return a.start.localeCompare(b.start);
}

export function renderDailyDigest(date: string, events: HelperEvent[], opts: DigestOptions = {}): string {
  const lines: string[] = [];
  const weekday = weekdayFor(date);
  lines.push(`# ${date}${weekday ? ` (${weekday})` : ''}`);
  lines.push('');
  // The "## Calendar" sub-heading is the marker the existing calendar-to-brain
  // recipe uses so merge-aware writers can replace just this section without
  // clobbering user-added "## Notes" / "## Tasks" sections.
  lines.push('## Calendar');
  lines.push('');

  if (events.length === 0) {
    if (opts.showEmptyDay) {
      lines.push('_No calendar events for this day._');
      lines.push('');
    }
    return lines.join('\n');
  }

  for (const ev of events) {
    lines.push(renderEventLine(ev, opts));
  }
  lines.push('');
  return lines.join('\n');
}

function renderEventLine(ev: HelperEvent, opts: DigestOptions): string {
  const timeChunk = ev.all_day ? 'All-day' : timeRange(ev);
  const title = escapeMd(ev.title || '(no title)');
  const cal = escapeMd(ev.calendar_title || ev.source_title || '');
  const calLabel = cal ? ` (${cal})` : '';
  const loc = ev.location?.trim();
  const locLabel = loc ? ` 📍 ${escapeMd(truncate(loc, 80))}` : '';
  const attendees = renderAttendees(ev.attendees, opts.selfEmails ?? []);
  const attendeeLabel = attendees ? ` — with ${attendees}` : '';
  const status = ev.status === 'tentative' ? ' _(tentative)_' : '';
  return `- ${timeChunk} **${title}**${calLabel}${locLabel}${attendeeLabel}${status}`;
}

function timeRange(ev: HelperEvent): string {
  // Times in the helper output are UTC; we render HH:MM in UTC. The agent
  // re-localizes downstream when surfacing the digest to a human. The
  // "UTC" suffix is intentionally omitted to match calendar-to-brain's
  // shape — preserving the suffix would break agent prompts that expect
  // "09:00-09:30" / "All-day" as the only two time-chunk formats.
  const startHm = ev.start.slice(11, 16);
  const endHm = ev.end.slice(11, 16);
  return `${startHm}-${endHm}`;
}

function renderAttendees(
  attendees: HelperParticipant[],
  selfEmails: readonly string[],
): string {
  const selfSet = new Set(selfEmails.map((e) => e.toLowerCase()));
  const names: string[] = [];
  for (const a of attendees) {
    if (a.is_current_user) continue;
    if (a.email && selfSet.has(a.email.toLowerCase())) continue;
    if (isResource(a)) continue;
    const label = preferredName(a);
    if (label) names.push(escapeMd(label));
  }
  if (names.length === 0) return '';
  // Truncate long lists — 6 names + "and N more".
  const CAP = 6;
  if (names.length <= CAP) return names.join(', ');
  const head = names.slice(0, CAP).join(', ');
  return `${head} and ${names.length - CAP} more`;
}

function isResource(p: HelperParticipant): boolean {
  if (p.email && RESOURCE_EMAIL_PATTERNS.some((re) => re.test(p.email!))) return true;
  if (p.name && RESOURCE_NAME_PATTERNS.some((re) => re.test(p.name!))) return true;
  return false;
}

function preferredName(p: HelperParticipant): string | null {
  if (p.name && p.name.trim()) return p.name.trim();
  if (p.email && p.email.trim()) return p.email.split('@')[0] ?? p.email;
  return null;
}

function weekdayFor(date: string): string | null {
  // date is YYYY-MM-DD. Date.parse interprets that as UTC midnight; we use
  // that as the day boundary so the weekday is deterministic across TZ.
  const d = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return null;
  return DAY_OF_WEEK[d.getUTCDay()] ?? null;
}

function escapeMd(s: string): string {
  return s.replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'));
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}
