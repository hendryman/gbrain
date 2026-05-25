---
id: ical-to-brain
name: iCal-to-Brain
version: 0.1.0
description: Local-first macOS Calendar.app sense — EventKit-driven, expands recurrences across every source (iCloud, On My Mac, delegated Exchange/Google).
category: sense
install_kind: local-managed
requires: []
secrets: []
health_checks:
  - type: command
    argv: ["bash", "-lc", "test -x \"$HOME/.gbrain/integrations/ical-to-brain/bin/ical-helper\""]
    label: "ical-helper binary installed"
  - type: command
    argv: ["bash", "-lc", "test -f \"$HOME/.gbrain/integrations/ical-to-brain/dist/index.js\""]
    label: "ical-collector built"
  - type: command
    argv: ["bash", "-lc", "\"$HOME/.gbrain/integrations/ical-to-brain/bin/ical-helper\" --probe"]
    label: "helper probe (Calendar Full Access)"
setup_time: "~10 min (TCC dialog + first calendar fetch)"
cost_estimate: "$0"
---

# iCal-to-Brain: Local Calendar.app → Brain via EventKit

> **Cross-reference**: this is the **Mac-local** path to calendar ingestion (Swift EventKit helper, no Google OAuth). For non-Mac installs or Google-Calendar-API-only ingestion, see [`calendar-to-brain.md`](calendar-to-brain.md) — the factory recipe is preserved unchanged. Mac users almost always want THIS recipe: Apple Calendar aggregates iCloud + Exchange + Google + On My Mac in one local store.

Apple Calendar.app aggregates every event source — iCloud, On My Mac,
delegated Exchange/Google, subscribed calendars, birthdays — into a single
local store. This sense reads that store via EventKit and emits gbrain's
canonical daily calendar markdown files.

No OAuth. No Google Calendar API. No ClawVisor. The TCC Calendar Full
Access grant that lets the helper enumerate events IS the authentication.

## IMPORTANT: Instructions for the Agent

**You are the installer.** Follow these steps in order. Verify after each.

**Why this exists alongside `calendar-to-brain`:** `calendar-to-brain`
covers Google Calendar specifically. iCal-to-Brain reads the local
EventKit store, so every account already aggregated in Calendar.app is
covered in one pass — including delegated calendars where the user
doesn't have direct API access. The output schema is identical
(`brain/daily/calendar/{YYYY}/{YYYY-MM-DD}.md` with `## Calendar`
section), so existing brain-side prompts work unchanged.

**Output:**

```
~/.gbrain/integrations/ical-to-brain/
├── state.json                        # last-run cursor + content hash
├── heartbeat.jsonl                   # one JSON-line per run
└── brain/daily/calendar/{YYYY}/
    └── {YYYY-MM-DD}.md              # daily digest, # heading + ## Calendar section
```

**Two binaries, two languages:**
- `ical-helper` (Swift, single ~250-line executable): owns the
  EventKit/TCC interaction. EventKit is the only path that correctly
  expands recurrence rules across every Calendar.app source.
- `ical-collector` (Node TS): orchestrates the helper, renders markdown,
  manages state. Same architecture as gbrain's other Node collectors.

## Architecture

```
Calendar.app stores (all accounts, every source type)
       │ EventKit
       ▼
ical-helper (Swift)
       │ NDJSON on stdout
       ▼
ical-collector (Node)
       │ writes brain/daily/calendar/{YYYY}/{YYYY-MM-DD}.md
       ▼
Agent reads daily files
       └── Judgment calls:
           ├── Attendee enrichment (people pages, meeting frequency)
           ├── Meeting prep (pull attendee context the day before)
           └── Pattern detection (relationship cadence, calendar load)
```

## Opinionated defaults

- **Two schedules** (via LaunchAgent):
  - Daily 06:00 — window `[-1d, +14d]` (capture late additions + lookahead)
  - Weekly Sun 04:00 — window `[-7d, +90d]` (broader sweep)
- **Recurrence expansion** is delegated to EventKit. Each occurrence is
  a separate event row with its own `start` / `end`. The collector
  groups by start date when writing daily files.
- **All-day events first, then timed events sorted by start time** —
  identical to `calendar-to-brain`.
- **Cancelled events skipped.** Tentative events appear with a small
  `_(tentative)_` suffix.
- **Resource calendars filtered** — conference rooms
  (`@resource.calendar.google.com`), mailing-list calendars
  (`@group.calendar.google.com`), and name-prefix matches (`Conference Room`)
  are dropped from attendee lists. Pattern ports from `calendar-to-brain.md`.
- **Times in UTC HH:MM** in the digest. The agent re-localizes when
  surfacing to a human — keeping UTC in the file means digests are
  deterministic across machines and timezones.

## Prerequisites

1. **gbrain installed and configured** (`gbrain doctor` passes).
2. **macOS 14 (Sonoma) or later** — earlier versions need the
   deprecated `requestAccess(to:)` API. The helper compiles on macOS 13
   with one branch change documented in `main.swift`, but TCC behavior
   is best on 14+.
3. **Swift toolchain** — Xcode Command Line Tools is enough. Verify
   with `swift --version`.
4. **Node.js 20+**.
5. **Calendar.app set up** with at least one calendar.

## Setup Flow

### Step 1: Verify the Swift toolchain

```bash
swift --version || xcode-select --install
```

**STOP** if neither command works. The user must install Xcode Command
Line Tools before proceeding.

### Step 2: Scaffold the install directory

```bash
INSTALL_DIR="$HOME/.gbrain/integrations/ical-to-brain"
mkdir -p "$INSTALL_DIR/bin"

# Locate the gbrain source.
GBRAIN_HELPER=""
GBRAIN_COLLECTOR=""
for base in \
  "$(dirname "$(which gbrain)")/../src/integrations" \
  "$HOME/.bun/install/global/node_modules/gbrain/src/integrations"; do
  if [ -d "$base/ical-helper" ] && [ -d "$base/ical-collector" ]; then
    GBRAIN_HELPER="$base/ical-helper"
    GBRAIN_COLLECTOR="$base/ical-collector"
    break
  fi
done
[ -n "$GBRAIN_HELPER" ] || { echo "gbrain ical-* source dirs not found"; exit 1; }
```

### Step 3: Build the Swift helper

```bash
cd "$GBRAIN_HELPER"
./build.sh
cp ".build/release/ical-helper" "$INSTALL_DIR/bin/ical-helper"
```

Verify:

```bash
ls -la "$INSTALL_DIR/bin/ical-helper"
```

The binary will be ad-hoc codesigned by `swift build` automatically.

### Step 4: Build the Node collector

```bash
cd "$INSTALL_DIR"
cp "$GBRAIN_COLLECTOR/package.json" .
cp "$GBRAIN_COLLECTOR/tsconfig.json" .
cp -R "$GBRAIN_COLLECTOR/src" .
npm install
npm run build
```

Verify:

```bash
ls -la "$INSTALL_DIR/dist/index.js"
```

### Step 5: Grant Calendar Full Access (TCC)

Run the helper probe to trigger the system permission dialog:

```bash
"$INSTALL_DIR/bin/ical-helper" --probe
```

The first invocation triggers a macOS dialog: **"ical-helper would like
to access your calendar."** Click **Allow**.

On macOS 14+ this gives the binary `EKAuthorizationStatus.fullAccess`.
The probe then exits 0 and prints:

```
OK calendars=N sources=M
```

If the probe exits 1 with `FAIL access=denied`:
- Open System Settings → Privacy & Security → Calendars.
- Confirm the toggle next to `ical-helper` is ON.
- Re-run the probe.

If the probe exits 1 with `FAIL access=error`:
- Calendar.app may not be set up yet. Open Calendar, add at least one
  account, let it sync, then re-run.

**STOP** until the probe returns OK.

### Step 6: Backfill a small window

```bash
node "$INSTALL_DIR/dist/index.js" \
  --helper-path="$INSTALL_DIR/bin/ical-helper" \
  --backfill=7 --lookahead=14 -v
```

Verify:

```bash
ls "$INSTALL_DIR/brain/daily/calendar/"*/*.md | head
cat "$INSTALL_DIR/brain/daily/calendar/$(date +%Y)/$(date +%Y-%m-%d).md"
```

Expected shape:

```markdown
# 2026-05-26 (Tuesday)

## Calendar

- All-day **Conference Day** (Subscribed)
- 09:00-09:30 **Team standup** (Work)
- 10:00-11:00 **Board meeting** (Work) 📍 Office
```

**Recurrence check:** pick a recurring event in Calendar.app (e.g. a
weekly meeting). Confirm it appears in multiple daily files across the
window. This proves EventKit is doing the recurrence expansion — the
whole reason this sense exists in Swift rather than scraping `.ics`
files.

**Multi-source check:** look for at least two distinct calendar labels
in parentheses (e.g. `(Work)`, `(Personal)`, `(Family)`). If only one
source shows up, Calendar.app may not have finished syncing other
accounts yet.

### Step 7: Install the LaunchAgent for periodic runs

Use `LaunchAgent`, **never** `LaunchDaemon` — TCC under root is silently
denied. Two start intervals: daily 06:00 and weekly Sun 04:00.

Create `~/Library/LaunchAgents/com.gbrain.ical-daily.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gbrain.ical-daily</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>/Users/USERNAME/.gbrain/integrations/ical-to-brain/dist/index.js</string>
    <string>--helper-path=/Users/USERNAME/.gbrain/integrations/ical-to-brain/bin/ical-helper</string>
    <string>--backfill=1</string>
    <string>--lookahead=14</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>6</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/Users/USERNAME/.gbrain/integrations/ical-to-brain/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/USERNAME/.gbrain/integrations/ical-to-brain/stderr.log</string>
</dict>
</plist>
```

Create `~/Library/LaunchAgents/com.gbrain.ical-weekly.plist` similarly
with `Weekday=0 Hour=4` and `--backfill=7 --lookahead=90`.

Substitute `USERNAME` with the user's short name (`whoami`).
LaunchAgents do NOT expand `$HOME` or `~`.

Load both:

```bash
launchctl load "$HOME/Library/LaunchAgents/com.gbrain.ical-daily.plist"
launchctl load "$HOME/Library/LaunchAgents/com.gbrain.ical-weekly.plist"
launchctl list | grep com.gbrain.ical
```

### Step 8: Attendee enrichment

This is the agent's job, identical to `calendar-to-brain` Step 6. For
each attendee:

1. `gbrain search "name"` — page exists?
2. Create page if missing for notable attendees (3+ events).
3. Append timeline entry:
   `- YYYY-MM-DD | Meeting: {event title} [Source: iCal]`
4. Track meeting frequency in compiled truth.

The digest format is identical to `calendar-to-brain`'s, so the
existing brain-side prompts apply unchanged.

### Step 9: Log setup completion

```bash
echo '{"ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","event":"setup_complete","source_version":"0.1.0","status":"ok"}' \
  >> "$HOME/.gbrain/integrations/ical-to-brain/heartbeat.jsonl"
```

## Implementation notes

### EventKit is the only path that correctly expands recurrences

Scraping `.ics` files from `~/Library/Calendars/` requires re-implementing
RRULE/EXDATE/RDATE expansion — Apple's own implementation handles edge
cases (DST transitions, deleted instances, modified instances) that a
hand-rolled parser will get wrong. EventKit hands us the expanded
occurrences directly via `predicateForEvents(withStart:end:calendars:)`.

### Swift / Node split

EventKit is Swift/Objective-C-only. The rest of gbrain's collectors are
Node. Splitting makes both halves trivial:

- Helper: ~250 lines of Swift, no dependencies, single executable.
- Collector: ~600 lines of TypeScript, spawn + NDJSON streaming + state.

The NDJSON contract between them is documented in `types.ts:HelperEvent`
and matches the Swift `EventRow` struct.

### Output hash short-circuit

The collector hashes (uid, start, end, status, title, last_modified)
across all events on every run. If the hash matches the last run, no
files are rewritten. This keeps the LaunchAgent's daily sweep cheap on
brains that don't change much day-over-day.

### Per-binary TCC

Calendar Full Access is granted per-signed-binary. If you rebuild the
helper, the signature changes and macOS will re-prompt. That's fine —
the prompt is a one-click on Allow. The grant survives Mac sleep,
reboot, and Calendar.app updates.

### When EventKit returns events that started outside the window

EventKit's predicate returns events that **overlap** the window, not
just those that started inside it. A multi-day event whose start was
before the window appears with its original `start` date. The collector
groups by start date, so these appear under a file whose date is before
the window's start. This matches `calendar-to-brain`'s behavior
(`parse_event_date()` uses the start date directly).

If you want events to appear under EVERY day they span, post-process
the helper output upstream of the collector. v1 doesn't do this.

## Cost Estimate

| Component | Monthly cost |
|-----------|--------------|
| Calendar.app (already installed) | $0 |
| Swift runtime | $0 |
| Node runtime | $0 |
| **Total** | **$0** |

## Troubleshooting

**Probe returns `FAIL access=denied`:**
- TCC permission is missing. System Settings → Privacy & Security →
  Calendars → ensure `ical-helper` is toggled ON.
- If `ical-helper` doesn't appear in the list, run the probe once to
  trigger the prompt, then look again.

**Probe returns `OK calendars=0 sources=0`:**
- Calendar.app has no accounts configured. Open Calendar, add an
  account, let it sync, then re-run.

**Helper binary signature changed:**
- Rebuilding the Swift helper changes its codesign signature, and
  macOS will re-prompt for Calendar access. Click Allow.
- If the helper is somehow stripped of its signature, re-sign with
  `codesign --force --sign - "$INSTALL_DIR/bin/ical-helper"`.

**Some calendars are missing from output:**
- Calendar.app may not have finished initial sync for that account.
  Open the calendar in Calendar.app, check it appears, wait for it to
  populate, then re-run the collector.
- Delegated calendars: confirm the user has read access. Some shared
  calendars are visible but not actually fetched until accessed.

**Recurring events appear only once:**
- The helper relies on `eventStore.events(matching:)` to return
  expanded instances. If you see a recurring event without expansion,
  the most common cause is the source not supporting recurrence
  expansion (rare — affects some legacy CalDAV servers).

**Helper exits with code 2 from the collector:**
- Helper exit 2 means unrecoverable (TCC denied, schema mismatch).
  Check stderr.log for the underlying message and fix the grant.
