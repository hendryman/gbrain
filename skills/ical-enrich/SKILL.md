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

## Workflow

1. List recent calendar files: `find ~/brain/daily/calendar/ -name "*.md" -mtime -14`
2. For each event: detect attendees, run brain-first lookup
3. Update people pages with `- YYYY-MM-DD | Meeting: {title} [Source: iCal]`
4. Project routing: if event title or location matches a project name, append to project's timeline
5. `gbrain sync --no-pull --no-embed`
