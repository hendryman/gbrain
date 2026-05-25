/**
 * ical-collector — digest renderer + grouping tests.
 *
 * The output format must stay aligned with `recipes/calendar-to-brain.md`
 * (H1 date heading + `## Calendar` sub-section + bullet list) so brain-side
 * agent prompts can read both senses' output with the same parser.
 */

import { describe, test, expect } from 'bun:test';

import {
  groupEventsByDate,
  renderDailyDigest,
} from '../../src/integrations/ical-collector/src/digest.ts';
import type {
  HelperEvent,
  HelperParticipant,
} from '../../src/integrations/ical-collector/src/types.ts';

// --- fixture helpers ---

function mkEvent(over: Partial<HelperEvent> = {}): HelperEvent {
  return {
    uid: 'uid-default',
    source_title: 'Work',
    calendar_title: 'Work',
    calendar_type: 'exchange',
    title: 'Standup',
    start: '2026-05-22T09:00:00.000Z',
    end: '2026-05-22T09:30:00.000Z',
    all_day: false,
    status: 'confirmed',
    availability: 'busy',
    attendees: [],
    ...over,
  };
}

function mkAllDay(over: Partial<HelperEvent> = {}): HelperEvent {
  return mkEvent({
    start: '2026-05-22',
    end: '2026-05-23',
    all_day: true,
    title: 'Vacation',
    ...over,
  });
}

function mkAttendee(over: Partial<HelperParticipant> = {}): HelperParticipant {
  return {
    name: 'Alice Example',
    email: 'alice-example@example.com',
    status: 'accepted',
    role: 'required',
    is_current_user: false,
    ...over,
  };
}

// --- groupEventsByDate ---

describe('groupEventsByDate', () => {
  test('buckets events by date prefix', () => {
    const events = [
      mkEvent({ uid: '1', start: '2026-05-22T09:00:00.000Z', end: '2026-05-22T09:30:00.000Z' }),
      mkEvent({ uid: '2', start: '2026-05-23T14:00:00.000Z', end: '2026-05-23T15:00:00.000Z' }),
      mkEvent({ uid: '3', start: '2026-05-22T15:00:00.000Z', end: '2026-05-22T16:00:00.000Z' }),
    ];
    const buckets = groupEventsByDate(events);
    expect(buckets.size).toBe(2);
    expect(buckets.get('2026-05-22')!.length).toBe(2);
    expect(buckets.get('2026-05-23')!.length).toBe(1);
  });

  test('skips cancelled events', () => {
    const events = [
      mkEvent({ uid: '1', status: 'confirmed' }),
      mkEvent({ uid: '2', status: 'canceled' }),
      mkEvent({ uid: '3', status: 'tentative' }),
    ];
    const buckets = groupEventsByDate(events);
    const day = buckets.get('2026-05-22')!;
    expect(day.length).toBe(2);
    expect(day.find((e) => e.uid === '2')).toBeUndefined();
  });

  test('all-day events sort before timed events within a day', () => {
    const events = [
      mkEvent({ uid: 'timed', start: '2026-05-22T09:00:00.000Z' }),
      mkAllDay({ uid: 'allday' }),
    ];
    const day = groupEventsByDate(events).get('2026-05-22')!;
    expect(day[0]!.uid).toBe('allday');
    expect(day[1]!.uid).toBe('timed');
  });

  test('timed events within a day sort by start time ascending', () => {
    const events = [
      mkEvent({ uid: 'late', start: '2026-05-22T15:00:00.000Z' }),
      mkEvent({ uid: 'early', start: '2026-05-22T09:00:00.000Z' }),
      mkEvent({ uid: 'mid', start: '2026-05-22T12:00:00.000Z' }),
    ];
    const day = groupEventsByDate(events).get('2026-05-22')!;
    expect(day.map((e) => e.uid)).toEqual(['early', 'mid', 'late']);
  });

  test('multiple all-day events on the same day preserve relative order by start', () => {
    const events = [
      mkAllDay({ uid: 'b', start: '2026-05-22', title: 'B' }),
      mkAllDay({ uid: 'a', start: '2026-05-22', title: 'A' }),
    ];
    const day = groupEventsByDate(events).get('2026-05-22')!;
    expect(day.length).toBe(2);
    // Both have identical start; sort is stable on equal keys (no ordering claim).
    expect(day.every((e) => e.all_day)).toBe(true);
  });

  test('empty input returns empty map', () => {
    expect(groupEventsByDate([]).size).toBe(0);
  });

  test('only-cancelled input returns empty map', () => {
    const buckets = groupEventsByDate([mkEvent({ status: 'canceled' })]);
    expect(buckets.size).toBe(0);
  });
});

// --- renderDailyDigest ---

describe('renderDailyDigest', () => {
  test('renders H1 + weekday + ## Calendar sub-heading', () => {
    const md = renderDailyDigest('2026-05-22', [mkEvent()]);
    expect(md).toContain('# 2026-05-22 (Friday)');
    expect(md).toContain('## Calendar');
  });

  test('weekday is computed from UTC date', () => {
    // 2026-05-26 is a Tuesday (UTC)
    const md = renderDailyDigest('2026-05-26', [mkEvent({ start: '2026-05-26T09:00:00.000Z' })]);
    expect(md).toContain('# 2026-05-26 (Tuesday)');
  });

  test('all-day events render as "All-day" without HH:MM', () => {
    const md = renderDailyDigest('2026-05-22', [mkAllDay({ title: 'Conference Day' })]);
    expect(md).toContain('- All-day **Conference Day**');
    expect(md).not.toContain('00:00-00:00');
  });

  test('timed events render HH:MM-HH:MM with no UTC suffix', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({ start: '2026-05-22T09:00:00.000Z', end: '2026-05-22T10:30:00.000Z' }),
    ]);
    expect(md).toMatch(/^- 09:00-10:30 \*\*/m);
    expect(md).not.toContain('UTC');
  });

  test('tentative events get _(tentative)_ suffix', () => {
    const md = renderDailyDigest('2026-05-22', [mkEvent({ status: 'tentative' })]);
    expect(md).toContain('_(tentative)_');
  });

  test('confirmed events do NOT get the tentative suffix', () => {
    const md = renderDailyDigest('2026-05-22', [mkEvent({ status: 'confirmed' })]);
    expect(md).not.toContain('_(tentative)_');
  });

  test('calendar name appears in parens after title', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({ title: 'Hi', calendar_title: 'Work', source_title: 'Office 365' }),
    ]);
    expect(md).toContain('**Hi** (Work)');
  });

  test('location surfaces with 📍 emoji', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({ title: 'Lunch', location: 'Acme Cafe' }),
    ]);
    expect(md).toContain('📍 Acme Cafe');
  });

  test('location truncates at 80 chars with ellipsis', () => {
    const longLoc = 'x'.repeat(120);
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({ title: 'Hi', location: longLoc }),
    ]);
    // Match the ellipsis after ~80 chars; not the full 120
    expect(md).toContain('…');
    expect(md).not.toContain('x'.repeat(100));
  });

  test('attendees join with commas after "— with"', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({
        title: 'Standup',
        attendees: [
          mkAttendee({ name: 'Alice Example' }),
          mkAttendee({ name: 'Bob Example', email: 'bob-example@example.com' }),
        ],
      }),
    ]);
    expect(md).toContain('— with Alice Example, Bob Example');
  });

  test('attendees fall back to email prefix when name missing', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({
        title: 'Standup',
        attendees: [
          mkAttendee({ name: null, email: 'charlie-example@example.com' }),
        ],
      }),
    ]);
    expect(md).toContain('— with charlie-example');
  });

  test('current_user attendees are dropped', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({
        title: 'Standup',
        attendees: [
          mkAttendee({ name: 'Me Myself', is_current_user: true }),
          mkAttendee({ name: 'Alice Example' }),
        ],
      }),
    ]);
    expect(md).toContain('— with Alice Example');
    expect(md).not.toContain('Me Myself');
  });

  test('selfEmails option drops matching addresses (case-insensitive)', () => {
    const md = renderDailyDigest(
      '2026-05-22',
      [
        mkEvent({
          title: 'Standup',
          attendees: [
            mkAttendee({ name: 'Me', email: 'me@Example.com' }),
            mkAttendee({ name: 'Alice Example' }),
          ],
        }),
      ],
      { selfEmails: ['me@example.com'] },
    );
    expect(md).toContain('— with Alice Example');
    expect(md).not.toContain('Me');
  });

  test('resource calendars (conference rooms) filtered from attendee list', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({
        title: 'Board mtg',
        attendees: [
          mkAttendee({ name: null, email: 'room-123@resource.calendar.google.com' }),
          mkAttendee({ name: 'Conference Room A', email: null }),
          mkAttendee({ name: 'Alice Example' }),
        ],
      }),
    ]);
    expect(md).toContain('— with Alice Example');
    expect(md).not.toContain('room-123');
    expect(md).not.toContain('Conference Room A');
  });

  test('group.calendar.google.com (mailing-list cals) filtered', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkEvent({
        title: 'Town hall',
        attendees: [
          mkAttendee({ name: null, email: 'engineering@group.calendar.google.com' }),
          mkAttendee({ name: 'Alice Example' }),
        ],
      }),
    ]);
    expect(md).toContain('— with Alice Example');
    expect(md).not.toContain('engineering@');
  });

  test('>6 attendees truncate to "head, ..., and N more"', () => {
    const attendees = [
      mkAttendee({ name: 'A', email: 'a@x' }),
      mkAttendee({ name: 'B', email: 'b@x' }),
      mkAttendee({ name: 'C', email: 'c@x' }),
      mkAttendee({ name: 'D', email: 'd@x' }),
      mkAttendee({ name: 'E', email: 'e@x' }),
      mkAttendee({ name: 'F', email: 'f@x' }),
      mkAttendee({ name: 'G', email: 'g@x' }),
      mkAttendee({ name: 'H', email: 'h@x' }),
      mkAttendee({ name: 'I', email: 'i@x' }),
    ];
    const md = renderDailyDigest('2026-05-22', [mkEvent({ title: 'Big meeting', attendees })]);
    expect(md).toContain('A, B, C, D, E, F and 3 more');
  });

  test('events without attendees: no "— with" suffix', () => {
    const md = renderDailyDigest('2026-05-22', [mkEvent({ title: 'Solo block', attendees: [] })]);
    expect(md).not.toContain('— with');
  });

  test('empty event list renders header only (no placeholder by default)', () => {
    const md = renderDailyDigest('2026-05-22', []);
    expect(md).toContain('# 2026-05-22');
    expect(md).toContain('## Calendar');
    expect(md).not.toContain('No calendar events');
  });

  test('empty event list with showEmptyDay: true renders placeholder', () => {
    const md = renderDailyDigest('2026-05-22', [], { showEmptyDay: true });
    expect(md).toContain('_No calendar events for this day._');
  });

  test('title XSS-safe via &lt; / &gt; escape', () => {
    const md = renderDailyDigest('2026-05-22', [mkEvent({ title: '<script>alert(1)</script>' })]);
    expect(md).toContain('&lt;script&gt;');
    expect(md).not.toMatch(/<script>/);
  });

  test('multiple events under the same H1 + ## Calendar (single section)', () => {
    const md = renderDailyDigest('2026-05-22', [
      mkAllDay({ uid: 'allday', title: 'Holiday' }),
      mkEvent({ uid: 'standup', start: '2026-05-22T09:00:00.000Z', title: 'Standup' }),
      mkEvent({ uid: 'review', start: '2026-05-22T15:00:00.000Z', title: 'Design review' }),
    ]);
    // Single H1 + single ## Calendar
    expect((md.match(/^# /gm) ?? []).length).toBe(1);
    expect((md.match(/^## /gm) ?? []).length).toBe(1);
    // Bullets in the order passed to renderDailyDigest (caller already sorted).
    const idxHoliday = md.indexOf('Holiday');
    const idxStandup = md.indexOf('Standup');
    const idxReview = md.indexOf('Design review');
    expect(idxHoliday).toBeLessThan(idxStandup);
    expect(idxStandup).toBeLessThan(idxReview);
  });
});

// --- end-to-end: group + render ---

describe('group + render pipeline', () => {
  test('renders one daily file per bucket with correct bullet count', () => {
    const events = [
      mkAllDay({ uid: 'a', start: '2026-05-22', title: 'Conference' }),
      mkEvent({ uid: 'b', start: '2026-05-22T09:00:00.000Z', title: 'Standup' }),
      mkEvent({ uid: 'c', start: '2026-05-23T14:00:00.000Z', title: '1:1' }),
      mkEvent({ uid: 'd', start: '2026-05-23T15:00:00.000Z', status: 'canceled', title: 'Canceled' }),
    ];
    const buckets = groupEventsByDate(events);
    const md22 = renderDailyDigest('2026-05-22', buckets.get('2026-05-22') ?? []);
    const md23 = renderDailyDigest('2026-05-23', buckets.get('2026-05-23') ?? []);
    expect((md22.match(/^- /gm) ?? []).length).toBe(2);
    expect((md23.match(/^- /gm) ?? []).length).toBe(1);
    expect(md23).not.toContain('Canceled');
  });
});
