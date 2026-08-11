---
name: apple-mail-enrich
version: 1.0.0
description: |
  Consume the apple-mail-collector's daily digest at
  ~/.gbrain/integrations/apple-mail-to-brain/digests/YYYY-MM-DD.md and
  enrich brain pages opportunistically. Mirrors upstream email-to-brain
  Step 4 (recipes/email-to-brain.md:210-221).

  Critical user-requested behavior: ALWAYS surface the "Unsent drafts
  (older than 14 days)" section as a reminder. The user often forgets to
  send important mail; this skill is the agent-side hook that makes the
  drafts inventory visible at every interaction.
triggers:
  - "process today's mail"
  - "process today's apple mail"
  - "read today's mail digest"
  - "what did I miss in mail"
  - "any unsent drafts"
  - "mail catch-up"
  - "apple mail digest"
tools:
  - search
  - query
  - get_page
  - put_page
  - add_link
  - add_timeline_entry
mutating: true
writes_pages: true
writes_to:
  - people/
  - companies/
---

# Apple Mail Enrich

> **Filing rule:** Read `skills/_brain-filing-rules.md` before creating any new page.

> **Convention:** see [conventions/brain-first.md](../conventions/brain-first.md) for the lookup chain (search → query → get_page → external).

## Contract

This skill guarantees:
- The "Unsent drafts" section of today's digest is ALWAYS surfaced to
  the user (the explicit reminder the user wants).
- For each "Messages to triage" entry: lookup the sender in the brain;
  update existing people/companies pages with a timeline entry; create
  new pages ONLY for notable senders (3+ messages or explicit notability).
- Brain pages cite the source: `[Source: Apple Mail (account), date]`.
- Signature requests are flagged as action items if present.

## Inputs

- `~/.gbrain/integrations/apple-mail-to-brain/digests/YYYY-MM-DD.md`
  (today's digest by default; user can specify a date).
- The digest is produced by the apple-mail-collector LaunchAgent every
  30 minutes. It contains three named sections:
  1. `## Unsent drafts (older than 14 days)` — INVENTORY, not events.
     Reminders for the user about mail they composed but never sent.
  2. `## Recent drafts (< 14 days)` — collapsed details element with
     younger drafts. Informational; skip unless user asks.
  3. `## Messages to triage` — incoming mail from Inbox / Outbox /
     Drafts mailboxes only (Spam/Junk/All-Mail are pre-filtered out
     by the collector's SQL).
  4. `## Signatures pending` — DocuSign / Dropbox Sign etc. that need
     user action.
  5. `## Noise (filtered)` — collapsed details; usually ignore.

## Workflow

### Phase 1: Read the digest

```bash
DIGEST="$HOME/.gbrain/integrations/apple-mail-to-brain/digests/$(date +%Y-%m-%d).md"
cat "$DIGEST"
```

If the file doesn't exist for today's date (the collector may not have
run yet, or there's no mail today), look for the most recent one:

```bash
ls -t $HOME/.gbrain/integrations/apple-mail-to-brain/digests/ | head -1
```

### Phase 2: ALWAYS surface the drafts reminder

If the digest contains a `## Unsent drafts (older than 14 days)`
section, surface it to the user IMMEDIATELY, BEFORE moving on to any
other work. Phrasing template:

> You have **N drafts** that have been sitting unsent for 14+ days.
> Some look important — should I help you finish or close any of these?
> Top ones:
> - **{Subject}** — {N} days old (to: {recipient})
> - **{Subject}** — {N} days old (to: {recipient})
> ...

DO NOT auto-act on drafts (no "I'll send these for you"). Drafts
exist in the user's Mail.app and must be sent manually from there.
The skill's role is the REMINDER.

If there are NO drafts ≥14 days, skip this phase silently — no
zero-state spam.

### Phase 3: Triage enrichment (mirrors email-to-brain Step 4)

For each sender in the `## Messages to triage` section:

1. **Detect entities**: who sent it? Who is mentioned in the snippet?
   What companies are referenced?
2. **Brain lookup**: `gbrain search "sender name"` to check existing
   pages. Disambiguate by domain / context if multiple matches.
3. **Update existing pages**: if sender has a brain page, append a
   timeline entry:
   `- YYYY-MM-DD | Email: {subject} [Source: Apple Mail ({account}), {date}]`
4. **Create new pages**: ONLY for notable senders (rule of thumb:
   3+ messages in the digest, OR explicit notability flagged by the
   user). Create at `people/{slug}.md` or `companies/{slug}.md` per
   filing rules.
5. **Extract action items**: if the email requires a response, log it
   to the user's task list (separate workflow). Do NOT auto-reply.
6. **Sync**: `gbrain sync --no-pull --no-embed` to index changes.

### Phase 4: Signature requests

For each entry in `## Signatures pending`:
- Flag it to the user as needing action.
- Do NOT auto-sign anything.

### Phase 5: Noise

Skip the `## Noise (filtered)` section unless the user explicitly asks
to review it. The collector's substring-noise filter (noreply,
notifications, mailer-daemon, etc.) is high-precision; reviewing it is
rarely valuable.

## Architecture

```
~/.gbrain/integrations/apple-mail-to-brain/digests/
  └── YYYY-MM-DD.md      ← daily digest (collector writes every 30 min)
       │
       │  This skill reads it
       ▼
   Drafts reminder        — surfaced FIRST, always
   Triage enrichment      — people/companies brain pages updated
   Signature flags        — surfaced as action items
   Noise                  — skipped
       │
       ▼
   gbrain sync --no-pull --no-embed
       │
       ▼
   Brain DB indexed (autopilot's 150s sync cycle also picks up changes)
```

## Output Format

The unsent-drafts reminder (Phase 2) comes FIRST, always — before any summary line.

Then report: "Mail enriched: {N} message(s) triaged — {N} people updated,
{N} companies updated, {N} stub(s) created, {N} signature request(s) flagged."

Name any sender that could not be resolved to a page, so the user can file them
manually. Never fold the drafts reminder into this summary; it is a separate,
leading message.

## Anti-Patterns

- Burying or skipping the unsent-drafts reminder — it is the single behavior the
  user asked this skill to guarantee, and a summary that mentions drafts in passing
  does not satisfy it
- Offering to send, or actually sending, a draft. The reminder is the boundary;
  drafts are sent by hand from Mail.app
- Creating a person page for every sender — newsletters and `noreply@` addresses
  dominate any real inbox, and each stub dilutes search
- Enriching from the noise bucket instead of the triage bucket
- Writing a timeline entry without its `[Source: Apple Mail (account), date]` citation
- Treating the drafts inventory as triage material — the user wrote those; they
  need no entity enrichment
- Re-processing a digest already enriched, which duplicates every timeline entry
- Skipping the closing `gbrain sync`, which leaves every edit invisible to search

## What this skill does NOT do

- Does NOT push raw email digests into `~/brain`. Per upstream
  email-to-brain convention (transient, agent-driven), digests stay
  outside the brain repo, and only synthesized pages (people/,
  companies/) land there. Digests ARE indexed, but in their own
  `apple-mail` source, which is `federated: false` — so they never
  surface in ordinary brain search, only under an explicit
  `--source apple-mail`.
- Does NOT auto-reply to mail. Drafts and replies are the user's job.
- Does NOT auto-send any drafts. The reminder is the boundary.
- Does NOT process the Drafts inventory for triage. Drafts are
  inventory; the user composed them, they don't need entity
  enrichment.

## Backfill extension procedure

If the user wants to ingest mail OLDER than the 4-year date floor
(hendryman fork's default):

1. Edit `~/.gbrain/integrations/apple-mail-to-brain/state.json`:
   - Lower `date_floor_unix` to a smaller value (e.g., 0 for full
     history).
   - Optionally reset `last_rowid` to 0 to force a fresh scan.
2. OR run one-shot: `apple-mail-collector --backfill <days>` to ignore
   the cursor and the floor for that one run.
3. Reload `com.gbrain.apple-mail` LaunchAgent.
4. Be aware: with `--max-rows=1000` default, full backfill of ~800K
   messages takes ~58 hours of cron iterations.
