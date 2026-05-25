/**
 * Shared types for the apple-mail-collector.
 *
 * The collector reads Apple Mail.app's local Envelope Index (SQLite) and
 * emits two artifacts per run:
 *   - data/messages/{YYYY-MM-DD}.json — array of NormalizedMessage
 *   - digests/{YYYY-MM-DD}.md         — markdown digest for the gbrain agent
 *
 * State is persisted to state.json. ROWID-based checkpoint defeats re-scan
 * cost on the 1M+ message corpora that build up in long-lived Mail installs.
 */

export interface NormalizedMessage {
  /** messages.ROWID — stable per-DB, used as the high-watermark for incremental runs. */
  rowid: number;
  /**
   * messages.message_id — int64 hash, useful for cross-DB dedup. May be negative.
   * Stored as a string to preserve precision past JS Number's 2^53 ceiling.
   */
  message_id: string;
  /**
   * Stable hash we treat as the canonical Message-ID for dedup purposes.
   * Computed as `mail:${message_id}` when message_id is non-zero,
   * else `mail:rowid:${rowid}`. Stored in state.seen_ids.
   */
  dedup_key: string;
  /** ISO 8601, UTC. messages.date_received is unix epoch seconds. */
  date_received: string;
  /** ISO 8601, UTC. messages.date_sent is unix epoch seconds. */
  date_sent: string | null;
  /** Account UUID — parsed from the mailbox URL when present. */
  account: string | null;
  /** Display label for the mailbox: full URL string from mailboxes.url. */
  mailbox_url: string;
  /** Trailing path segment of the mailbox URL (e.g. "Inbox", "Sent Items"). */
  mailbox_name: string;
  /** Subject from the subjects table; "" when missing. */
  subject: string;
  /** Snippet from the summaries table; "" when missing. */
  snippet: string;
  /** From address. NULL when messages.sender did not resolve to addresses row. */
  from: EmailAddress | null;
  /** To/Cc/Bcc addresses joined from the recipients table. */
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  /** True if Mail flagged this message as read. */
  read: boolean;
  /** True if Mail flagged this message as starred / flagged. */
  flagged: boolean;
  /** Total message size in bytes per Envelope Index. */
  size: number;
  /** EWS or IMAP server-side identifier; helpful for "open in Mail" deep links. */
  document_id: string | null;
  /**
   * True when a noise-filter heuristic matched (noreply / notifications etc).
   * The collector still emits these to data/messages/, but the digest segregates
   * them into a "noise" section so the agent can ignore them.
   */
  is_noise: boolean;
  /** True when subject/sender matched a signature-request pattern. */
  is_signature_request: boolean;
  /**
   * hendryman fork patch (2026-05-25): mailbox role bucket derived from the
   * URL path's last segment. Used to route Drafts into the digest's
   * "Unsent drafts" section and to keep the digest scoped to actionable
   * mail (no Spam/Junk/All-Mail noise in the triage bucket).
   */
  mailbox_kind: 'inbox' | 'outbox' | 'drafts' | 'sent' | 'other';
}

export interface EmailAddress {
  /** Email address, lowercased. */
  address: string;
  /** Display name as stored in addresses.comment; "" when missing. */
  name: string;
}

export type RecipientType = 'to' | 'cc' | 'bcc' | 'unknown';

/**
 * Persisted per-install. Updated atomically (.tmp → fsync → rename).
 */
export interface State {
  schema_version: 1;
  last_rowid: number;
  last_run_at: string | null;
  /** Map of dedup_key → ISO timestamp last seen. Pruned to 30 days on every write. */
  seen_ids: Record<string, string>;
  /**
   * Discovered column names on first run; kept around so we don't re-run
   * PRAGMA queries every cycle. Empty {} means "not yet discovered".
   */
  envelope_columns: Record<string, string[]>;
  /**
   * hendryman fork patch (2026-05-25): persistent date floor in Unix epoch
   * seconds. When set, the collector skips messages with
   * `date_received < date_floor_unix`, even in normal (cursor-based) mode.
   *
   * Why: Apple Mail's Envelope Index rowids are NOT chronologically
   * ordered (rebuilt on macOS 15.4.1 in IMAP-fetch order). A rowid-only
   * cursor will eventually scan back through arbitrarily-old mail. The
   * date floor caps the window without changing the cursor mechanics.
   *
   * To EXTEND the window later (pull older mail), either:
   *   - Lower this value AND reset last_rowid to a smaller number, or
   *   - Run a one-shot with --backfill <days> (ignores last_rowid).
   */
  date_floor_unix?: number | null;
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
  /** Re-root all writes under this dir. Used by --sandbox=/tmp/gbrain-test. */
  rootDir: string;
  /** Envelope Index path. Auto-detected from $HOME/Library/Mail/V10 by default. */
  envelopePath: string;
  /** Don't write anything to disk. Log what would be written. */
  dryRun: boolean;
  /** Ignore state.last_rowid; pull last N days worth of messages instead. */
  backfillDays: number | null;
  /** Cap on rows fetched per run. Defaults to 1000. */
  maxRows: number;
  /** Verbose logging to stderr. */
  verbose: boolean;
}
