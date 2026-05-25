---
id: apple-mail-to-brain
name: Apple-Mail-to-Brain
version: 0.1.0
description: Local-first Apple Mail.app sense — reads the Envelope Index directly (no Gmail API). Covers every account Mail has aggregated (iCloud, Exchange, delegated Google, On My Mac).
category: sense
install_kind: local-managed
requires: []
secrets: []
health_checks:
  - type: command
    argv: ["bash", "-lc", "test -r \"$HOME/Library/Mail/V10/MailData/Envelope Index\""]
    label: "Envelope Index readable (Full Disk Access)"
  - type: command
    argv: ["bash", "-lc", "test -f \"$HOME/.gbrain/integrations/apple-mail-to-brain/dist/index.js\""]
    label: "collector built"
  - type: command
    argv: ["bash", "-lc", "node \"$HOME/.gbrain/integrations/apple-mail-to-brain/dist/index.js\" --probe"]
    label: "collector probe (DB open + count)"
setup_time: "~5 min (Full Disk Access grant + first scan)"
cost_estimate: "$0"
---

# Apple-Mail-to-Brain: Local Mail.app → Brain, No Cloud API

> **Cross-reference**: this is the **Mac-local** path to mail ingestion (reads `~/Library/Mail/V10/MailData/Envelope Index` directly via better-sqlite3, no Google OAuth). For non-Mac installs or Gmail-API-only ingestion, see [`email-to-brain.md`](email-to-brain.md) — the factory Google-OAuth recipe is preserved unchanged for those installs. Mac users almost always want THIS recipe: Apple Mail aggregates iCloud + Exchange + Gmail-via-IMAP + On My Mac, so this single integration covers every account configured in Mail.app.

Apple Mail aggregates every email account you have — iCloud, Exchange,
delegated Google, On My Mac — into a single local SQLite store at
`~/Library/Mail/V10/MailData/Envelope Index`. This sense reads that store
directly and emits gbrain-shaped daily JSON + markdown digests.

No OAuth tokens. No Gmail API. No ClawVisor. The TCC Full Disk Access grant
that lets the collector read `~/Library/Mail/V10/` IS the authentication.

## IMPORTANT: Instructions for the Agent

**You are the installer.** Follow these steps in order. Verify after each.

**Why this exists in addition to `email-to-brain`:** `email-to-brain` covers
Gmail specifically. Many users have multiple email accounts already
consolidated inside Apple Mail (typically including a Gmail account that
shows up via IMAP). Reading the local store gives the agent a single signal
surface for every account at once, without managing per-account credentials.

**Output (under `~/.gbrain/integrations/apple-mail-to-brain/`):**

```
state.json                          # incremental checkpoint (last_rowid, seen_ids)
heartbeat.jsonl                     # one JSON-line per run
data/messages/{YYYY-MM-DD}.json     # raw NormalizedMessage[] per date
digests/{YYYY-MM-DD}.md             # agent-readable digest (signatures / triage / noise)
```

The digest format mirrors `email-to-brain`'s shape: three buckets
(signatures pending, messages to triage, noise), grouped by sender within
each bucket. Same prompts the agent already runs against Gmail digests work
here unchanged.

**Do not skip steps. Verify after each step.**

## Architecture

```
Mail.app stores (all accounts)
  └── ~/Library/Mail/V10/
       ├── MailData/Envelope Index         (SQLite — opened read-only)
       └── <account-uuid>/<mailbox>.mbox/  (.emlx bodies, optional)
                  ↓
       apple-mail-collector (deterministic Node script)
                  ↓ Outputs:
                  ├── data/messages/{date}.json
                  ├── digests/{date}.md
                  └── state.json
                  ↓
       Agent reads digest
                  ↓ Judgment calls:
                  ├── Entity detection (people, companies mentioned)
                  ├── Brain page updates (timeline entries, compiled truth)
                  ├── Priority classification (urgent / normal / noise)
                  └── Action item extraction
```

## Opinionated defaults

- **Cadence:** every 30 minutes via LaunchAgent (matches `email-to-brain`).
- **Per-run cap:** 1000 messages. The collector tracks `messages.ROWID` as
  a high-watermark so multiple runs catch up incrementally without
  re-scanning the full corpus (which can be 1M+ messages on long-lived
  installs).
- **Dedup window:** 30 days, keyed on a stable hash of
  `messages.message_id` — survives Mail re-indexing.
- **Multi-account by construction:** there's no per-account configuration.
  Every mailbox Mail.app knows about is included. The mailbox URL in the
  output JSON tells you which account each message came from.
- **No body extraction in v1:** the Envelope Index has subject, sender,
  recipients, and a snippet — plenty for the digest. Full `.emlx` body
  retrieval is deferred to v2.

## Prerequisites

1. **gbrain installed and configured** (`gbrain doctor` passes).
2. **macOS 14+** with Apple Mail.app set up and at least one account.
3. **Node.js 20+** on the system (any version manager works).
4. **Mail.app has run at least once** — Apple builds the Envelope Index on
   first launch. Empty Mail = empty index = empty digest.

## Setup Flow

### Step 1: Confirm the Envelope Index exists

```bash
ls -la "$HOME/Library/Mail/V10/MailData/Envelope Index"
```

**STOP** if this file doesn't exist. Open Mail.app, let it sync at least
one account, quit, then retry. Mail's first launch is where the index gets
populated.

### Step 2: Pin a dedicated Node binary for the FDA grant

macOS Full Disk Access grants are **per-binary**. If you grant FDA to
`/opt/homebrew/bin/node`, every Node script the user runs from that
interpreter has FDA. That's a sharp edge.

The recommended scoping pattern:

```bash
mkdir -p "$HOME/.gbrain/bin"
ln -sf "$(which node)" "$HOME/.gbrain/bin/node"
```

This gives you a stable path that you can FDA-grant once. Everything
inside gbrain will route through `~/.gbrain/bin/node` so the FDA blast
radius stays scoped to gbrain.

Tell the user: "I'm going to use `~/.gbrain/bin/node` so the Full Disk
Access grant only applies to gbrain, not to every Node script you run."

### Step 3: Scaffold the collector into ~/.gbrain/integrations/

The collector source lives in the gbrain repo at
`src/integrations/apple-mail-collector/`. Copy it into the install
location and build:

```bash
INSTALL_DIR="$HOME/.gbrain/integrations/apple-mail-to-brain"
mkdir -p "$INSTALL_DIR"

# Locate the gbrain source. Two reliable paths:
#   - source install: <repo>/src/integrations/apple-mail-collector
#   - global install: $HOME/.bun/install/global/node_modules/gbrain/src/integrations/apple-mail-collector
GBRAIN_SRC=""
for candidate in \
  "$(dirname "$(which gbrain)")/../src/integrations/apple-mail-collector" \
  "$HOME/.bun/install/global/node_modules/gbrain/src/integrations/apple-mail-collector"; do
  if [ -d "$candidate" ]; then GBRAIN_SRC="$candidate"; break; fi
done
[ -n "$GBRAIN_SRC" ] || { echo "gbrain source not found"; exit 1; }

cp -R "$GBRAIN_SRC/" "$INSTALL_DIR/"
cd "$INSTALL_DIR"
npm install
npm run build
```

Verify:

```bash
ls "$INSTALL_DIR/dist/index.js"
```

### Step 4: Grant Full Disk Access

Tell the user:

"I need Full Disk Access on the Node binary at `~/.gbrain/bin/node` so the
collector can read your Mail database. Walk through this:

1. Open **System Settings → Privacy & Security → Full Disk Access**.
2. Click the lock to unlock, then click **+**.
3. Press **Cmd+Shift+G** to type a path. Paste:
   `~/.gbrain/bin/node`
4. Click **Open**, then enable the toggle next to the entry.
5. Tell me 'done' when the toggle is on."

**STOP** until the user confirms.

### Step 5: Probe — verify the grant worked

```bash
"$HOME/.gbrain/bin/node" "$INSTALL_DIR/dist/index.js" --probe
```

Expected output:

```
OK envelope=/Users/.../Library/Mail/V10/MailData/Envelope Index rows=NNNN max_rowid=NNNN
```

If it fails with `FAIL ... error=SQLITE_CANTOPEN`, FDA isn't actually
granted. Re-check Step 4. The most common mistake is granting FDA to a
different Node binary than the one in `~/.gbrain/bin/node`.

### Step 6: Backfill the last few days

```bash
"$HOME/.gbrain/bin/node" "$INSTALL_DIR/dist/index.js" --backfill=7 -v
```

This pulls up to 1000 messages received in the last 7 days. Tail the
output to confirm:

```
[apple-mail-collector] fetched N candidate rows
[apple-mail-collector] writing M day-buckets
```

Verify the files exist:

```bash
ls "$INSTALL_DIR/data/messages/" "$INSTALL_DIR/digests/"
```

Open one digest and confirm it has plausible content (real subjects,
multiple senders, no parse-error noise):

```bash
cat "$INSTALL_DIR/digests/$(date +%Y-%m-%d).md" | head -40
```

**Multi-account check:** look for at least two distinct mailbox names in
brackets (e.g. `[Inbox]`, `[[Gmail]/All Mail]`, `[Sent Items]`). If you
only see one account, Mail hasn't synced your other accounts yet.

### Step 7: Install the LaunchAgent for periodic runs

Use `LaunchAgent`, **never** `LaunchDaemon` — TCC under root is silently
denied. Create `~/Library/LaunchAgents/com.gbrain.apple-mail.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gbrain.apple-mail</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/USERNAME/.gbrain/bin/node</string>
    <string>/Users/USERNAME/.gbrain/integrations/apple-mail-to-brain/dist/index.js</string>
  </array>
  <key>StartInterval</key>
  <integer>1800</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/USERNAME/.gbrain/integrations/apple-mail-to-brain/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/USERNAME/.gbrain/integrations/apple-mail-to-brain/stderr.log</string>
</dict>
</plist>
```

Substitute `USERNAME` with the user's actual short name (`whoami`).
LaunchAgents do not expand `$HOME` or `~`; absolute paths only.

Load it:

```bash
launchctl load "$HOME/Library/LaunchAgents/com.gbrain.apple-mail.plist"
launchctl list | grep com.gbrain.apple-mail
```

Verify it ran at least once after a 2-minute wait:

```bash
tail "$INSTALL_DIR/heartbeat.jsonl"
```

You should see at least one `run_completed` event.

### Step 8: Enrich brain pages

This is the agent's job, identical to `email-to-brain`. Read
`digests/{today}.md`, run entity detection on the "Messages to triage"
bucket, update brain pages with timeline entries citing the message,
extract action items.

Follow `recipes/email-to-brain.md` Step 4 from the same point — the
digest shape is intentionally identical so the prompt is reusable.

### Step 9: Log setup completion

```bash
mkdir -p "$HOME/.gbrain/integrations/apple-mail-to-brain"
echo '{"ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","event":"setup_complete","source_version":"0.1.0","status":"ok"}' \
  >> "$HOME/.gbrain/integrations/apple-mail-to-brain/heartbeat.jsonl"
```

Tell the user: "Apple-mail-to-brain is set up. The collector runs every
30 minutes. Digests land in
`~/.gbrain/integrations/apple-mail-to-brain/digests/`. I'll read them on
the same schedule I read Gmail digests."

## Implementation Notes

These are the invariants the reference collector enforces. If you ever
rewrite this from scratch instead of using the reference, follow them.

### Envelope Index access is read-only

```
better-sqlite3 with { readonly: true, fileMustExist: true }
PRAGMA query_only = 1
```

Both gates matter:
- `readonly: true` rejects accidental writes at the connection level.
- `fileMustExist: true` is the canary for an FDA misconfiguration. Without
  it, an FDA-denied open creates a phantom empty DB and you silently emit
  zero messages forever.
- `PRAGMA query_only = 1` is a defense-in-depth layer if a future bug
  ever tries to issue DDL.

### Schema introspection at startup

Apple's schema drifts — they add columns across macOS versions (Apple
Intelligence added `model_category`, `generated_summary`, `automated_conversation`,
`urgent`). On startup we run `PRAGMA table_info(messages)` and:

- Verify required columns are present. Abort loudly if any is missing
  (means macOS bumped the schema in a way we don't yet handle).
- Project optional columns (`document_id`) conditionally — `NULL AS
  document_id` when absent.

### int64 → string for dedup keys

`messages.message_id` is a 64-bit hash. JavaScript Numbers lose precision
past 2^53. To preserve full precision in the dedup key, we cast it to
TEXT in the SQL projection:

```sql
SELECT ROWID, CAST(message_id AS TEXT) AS message_id, ...
```

A 19-digit `message_id` like `7870048996873433830` round-trips correctly
this way; without the cast it would collapse to `7870048996873434000`
and silently collide with neighbors.

### Multi-account via mailbox URL parsing

```
ews://739C11D4-F743-4189-917E-65354409EB51/Inbox
imap://user@imap.example.com/INBOX
```

We parse the URL to extract `account_uuid` (the host segment) and
`mailbox_name` (the path segment, URL-decoded). Account-UUID matches
the on-disk directory under `~/Library/Mail/V10/`. The mailbox name
shows up in the digest as a label so the user can tell which account
each message came from.

### Noise filter is deterministic and conservative

Substring match against a short list (`noreply`, `notifications@`,
`mailer-daemon`, `bounces@`, `newsletter@`, ...). Resist the urge to
make this clever — it exists to keep automated traffic out of the
triage bucket, not to be a universal spam classifier.

### Atomic state writes

State updates go through `.tmp` → `fsync` → `rename` so a crash
mid-write never leaves a partial JSON. `seen_ids` is pruned to a 30-day
window on every write to keep the file from growing unbounded on
long-lived installs.

## Cost Estimate

| Component | Monthly cost |
|-----------|--------------|
| Apple Mail (already installed) | $0 |
| Node runtime | $0 |
| **Total** | **$0** |

The agent's downstream brain operations cost per its normal model
routing; this collector adds no LLM calls of its own.

## Troubleshooting

**Probe returns `SQLITE_CANTOPEN`:**
- Full Disk Access isn't actually granted. Open System Settings →
  Privacy & Security → Full Disk Access and verify the toggle is ON
  for the specific Node binary path used in the LaunchAgent.
- Apple resets FDA after some upgrades; re-grant if it was working
  before a macOS update.

**Probe succeeds but `rows=0`:**
- Mail.app hasn't synced any messages. Open Mail, wait for at least
  one account to populate the inbox, then retry.

**Digest is empty after several runs:**
- Check the date in `heartbeat.jsonl` — is the collector actually
  running? `launchctl list | grep com.gbrain.apple-mail` should show
  a non-zero last-exit value if it ran.
- Check `stderr.log` for errors.

**Same messages keep appearing in fresh digests:**
- `state.json` may be corrupt or missing. Inspect:
  `cat ~/.gbrain/integrations/apple-mail-to-brain/state.json`.
  Should show `last_rowid` advancing and `seen_ids` populated.

**Mail.app changes don't show up:**
- The Envelope Index updates when Mail.app processes new messages.
  If Mail isn't running, no new messages arrive. The collector
  doesn't bypass Mail — it reads what Mail has already cached.

**One account is missing from digests:**
- Mail.app probably hasn't finished initial sync for that account.
  Look in Mail for the account's mailbox; if it shows "Downloading
  messages", wait.
- For Exchange accounts on first install: Apple's EWS adapter takes
  several minutes to populate the local index.
