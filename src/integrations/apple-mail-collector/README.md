# apple-mail-collector

Deterministic Node collector that reads Apple Mail.app's local Envelope Index
(SQLite) and emits gbrain-shaped daily JSON + markdown digests. Backs the
`apple-mail-to-brain` recipe.

## Why this exists

`recipes/email-to-brain.md` ships a Gmail-based sense. This is the Apple-side
equivalent: instead of going through Google's API, we read the local
`~/Library/Mail/V10/MailData/Envelope Index` SQLite directly. That covers every
account Apple Mail has aggregated — iCloud, Exchange, delegated Google,
On My Mac — without per-account OAuth tokens.

## Output layout

Per `--sandbox <dir>` (dev) or `~/.gbrain/integrations/apple-mail-to-brain/` (prod):

```
state.json
heartbeat.jsonl
data/messages/{YYYY-MM-DD}.json   # raw NormalizedMessage[] array
digests/{YYYY-MM-DD}.md           # agent-readable digest (signatures / triage / noise)
```

Re-running on the same day merges new messages into the existing JSON and
regenerates the digest, so partial-day runs don't lose data.

## Permissions (macOS)

The Envelope Index lives under `~/Library/Mail/V10/`, which is protected by
TCC (Full Disk Access). Grant FDA to the **Node binary** that runs the
collector (not a wrapper script — TCC is per-binary).

```bash
# Find which Node will run the collector:
which node    # e.g. /opt/homebrew/bin/node or /usr/local/bin/node
```

Then: System Settings → Privacy & Security → Full Disk Access → `+` → that path.

For long-lived installs the recipe recommends pinning a dedicated
`~/.gbrain/bin/node` symlink so the FDA grant is scoped to gbrain usage
instead of every Node script the user happens to run.

## CLI

```
apple-mail-collector [options]

  --probe                    open the Envelope Index, verify access, exit 0
  --sandbox <dir>            re-root writes under <dir> (dev)
  --dry-run                  log only; no disk writes
  --backfill <days>          ignore state; pull last N days by date_received
  --max-rows <n>             cap per run (default 1000)
  --envelope-path <path>     override default (~/Library/Mail/V10/.../Envelope Index)
  -v, --verbose              progress to stderr
```

## Development

```bash
npm install
npm run build
node dist/index.js --probe
node dist/index.js --sandbox=/tmp/gbrain-test --backfill=2 -v
```

The `--sandbox` flag is the canonical dev surface — it re-roots every write
under the named directory so the local install at `~/.gbrain/` is never
touched during testing. Recommended for any change to query shape or schema
parsing.

## Schema introspection

Apple's Envelope Index schema drifts across macOS versions. On startup we
run `PRAGMA table_info(messages)` and verify the required columns are
present. Optional columns (currently `document_id`) are projected when
available and NULL'd otherwise. If a required column ever disappears, the
collector aborts loudly rather than emit silently wrong data.

## Body retrieval

v1 emits the metadata available in the Envelope Index (subject, sender,
recipients, snippet, date, mailbox). Full message bodies live in `.emlx`
files under `~/Library/Mail/V10/<account>/<mailbox>.mbox/<container>/Data/`,
sharded into `Data/<0-9>/Messages/` directories on large mailboxes. The
`.emlx`-based body retrieval path is deferred to v2 — the metadata-only
digest already covers the agent's signal-detection needs.
