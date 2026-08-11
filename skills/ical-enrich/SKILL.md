---
name: ical-enrich
version: 1.0.0
description: |
  Consume ical-collector daily calendar files at ~/brain/daily/calendar/YYYY/X.md
  and enrich people pages with meeting history. Mirrors apple-mail-enrich:
  read file, detect attendees, update people/companies/projects timelines.
triggers:
  - "process today's calendar"
  - "enrich attendees"
  - "enrich the attendees"
  - "calendar catch-up"
  - "any new meetings"
  - "meetings I need to enrich"
tools: [search, query, get_page, put_page, add_link, add_timeline_entry]
mutating: true
writes_pages: true
writes_to: [people/, companies/, projects/]
---

# iCal Enrich

> **Filing rule:** see `skills/_brain-filing-rules.md`.

Reads `~/brain/daily/calendar/YYYY/YYYY-MM-DD.md` files and creates/updates
people pages for attendees, project pages for recognized project keywords,
timeline entries everywhere.

## Contract

This skill guarantees:
- Every event in the processed files is either enriched onto a page or explicitly
  reported as unrouted — no silent drops.
- Attendee lookup is brain-first (search → query → get_page) before any page is created.
- New people pages are created ONLY for recurring attendees (3+ events) or on explicit
  user instruction. One-off external attendees get a timeline entry on the existing
  project/meeting page instead of their own stub.
- Every timeline entry cites its origin: `[Source: iCal, YYYY-MM-DD]`.
- Project routing is additive — an event never overwrites a project's existing timeline.

## Workflow

1. List recent calendar files: `find ~/brain/daily/calendar/ -name "*.md" -mtime -14`
2. For each event: detect attendees, run brain-first lookup
3. Update people pages with `- YYYY-MM-DD | Meeting: {title} [Source: iCal]`
4. Project routing: if event title or location matches a project name, append to project's timeline
5. `gbrain sync --no-pull --no-embed`

## Output Format

Report: "Calendar enriched: {N} event(s) across {N} day(s) — {N} people updated,
{N} project(s) updated, {N} stub(s) created."

List any event that could not be routed to a page, so the user can file it manually.

## Anti-Patterns

- Creating a person page for every one-off external attendee — invites are full of
  them, and each one becomes a dead stub that dilutes search
- Writing an event onto a page without its `[Source: iCal, date]` citation
- Overwriting a project's timeline instead of appending to it
- Re-enriching a calendar file already processed — check for an existing entry with
  the same date + title first, or every re-run duplicates the history
- Treating a declined or cancelled event as attendance
- Skipping the closing `gbrain sync`, which leaves every edit invisible to search
