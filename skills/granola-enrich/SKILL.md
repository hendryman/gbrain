---
name: granola-enrich
version: 1.0.0
description: |
  Consume Granola meeting digests at
  ~/.gbrain/integrations/granola/digests/<folder>/<date>-<slug>.md and
  enrich brain pages. Mirrors the apple-mail-enrich pattern: read digest,
  detect entities, update people/companies/projects/meetings pages,
  flag action items, sync.

  Special behavior: digests in the user's draft-target folder (currently
  "Write Email", slug `write-email/`) get handed off to the OpenClaw
  granola-mail-drafter skill (Phase 4) for email-draft synthesis. This
  skill PROCESSES them as meetings (entity enrichment) but leaves draft
  creation to the action skill.
triggers:
  - "process today's granola meetings"
  - "any new granola meetings"
  - "process granola digests"
  - "process the granola digests"
  - "granola digests from today"
  - "granola catch-up"
tools: [search, query, get_page, put_page, add_link, add_timeline_entry]
mutating: true
writes_pages: true
writes_to: [people/, companies/, meetings/, projects/]
---

# Granola Enrich

> **Filing rule:** Read `skills/_brain-filing-rules.md` before creating any new page.
> **Convention:** See `skills/conventions/brain-first.md` for the lookup chain.

## Inputs

`~/.gbrain/integrations/granola/digests/<folder>/YYYY-MM-DD-<slug>.md`

Each digest is a Granola meeting with: frontmatter (folders, attendees, calendar_event, granola_id, web_url), summary (Granola's AI summary), and transcript (full verbatim).

## Workflow

### Phase 1: Read recent digests

```bash
find ~/.gbrain/integrations/granola/digests/ -name "*.md" -mtime -7
```

### Phase 2: Per digest — entity enrichment

1. Read frontmatter — note attendees (name + email), folders, granola_id.
2. For each attendee: `gbrain search "name"` → existing person page?
3. Update existing pages: append timeline entry `- YYYY-MM-DD | Meeting: {title} [Source: Granola, {web_url}]`.
4. Create new people pages for notable attendees (3+ meetings).
5. Create a meeting page at `meetings/YYYY-MM-DD-<slug>.md` with: attendees, summary, action items extracted from transcript.
6. Cross-link: meeting page → people pages.

### Phase 3: Project routing

If frontmatter `folders` contains a project name (e.g. "After The Algorithm", "cineMINDS"):
1. Search for the project page: `gbrain search "after the algorithm"`.
2. If exists, append timeline entry on project page.
3. If not, create at `projects/<slug>.md` from template.

### Phase 4: Draft-target folder special case

If `folders: ["Write Email"]` (the user's draft-target folder; slug
`write-email/`):
- Do entity enrichment as above.
- LEAVE the digest for the OpenClaw granola-mail-drafter skill to consume separately.
- DON'T attempt draft creation here.

If the user renames the Granola source folder, update BOTH this skill AND
~/.openclaw/plugin-skills/granola-mail-drafter/SKILL.md to match the new
folder name. The slug (lowercased + non-alphanum-to-dash) is what lands
on disk under ~/.gbrain/integrations/granola/digests/.

### Phase 5: Sync

```bash
gbrain sync --no-pull --no-embed
```

## What this skill does NOT do

- Doesn't create Gmail drafts (granola-mail-drafter OpenClaw skill does).
- Doesn't auto-trigger; agent-driven (user asks).
