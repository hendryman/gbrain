/**
 * Envelope Index access layer.
 *
 * Apple's Envelope Index schema drifts across macOS versions — we discover
 * column names with PRAGMA at startup and degrade gracefully when expected
 * columns are missing. The reference shape we lock to is macOS 14+ (Mail V10).
 *
 * SECURITY POSTURE
 * ----------------
 * The Envelope Index is opened read-only with fileMustExist=true. We never
 * touch it as a writable handle. WAL + SHM sibling files are read by SQLite
 * as needed but not modified.
 */

import Database, { type Database as DB } from 'better-sqlite3';

import type { EmailAddress, NormalizedMessage } from './types.js';

const RECIPIENT_TYPE_TO = 0;
const RECIPIENT_TYPE_CC = 1;
const RECIPIENT_TYPE_BCC = 2;

/** Required columns. If any is missing we abort with a descriptive error. */
const REQUIRED_MESSAGE_COLS = [
  'ROWID',
  'message_id',
  'sender',
  'subject',
  'summary',
  'date_received',
  'date_sent',
  'mailbox',
  'flags',
  'read',
  'flagged',
  'deleted',
  'size',
];

/** Optional columns — projected when present, NULL'd when missing. */
const OPTIONAL_MESSAGE_COLS = ['document_id'];

export interface EnvelopeConn {
  db: DB;
  columns: {
    messages: string[];
    has_document_id: boolean;
  };
}

export function openEnvelope(path: string): EnvelopeConn {
  // readonly: true + fileMustExist: true rejects accidental writes AND
  // refuses to create an empty new index if FDA isn't actually granted
  // (without FDA, fs lookup of the file silently fails).
  const db = new Database(path, { readonly: true, fileMustExist: true });
  // Defensive: enforce read-only at the SQLite layer too.
  db.pragma('query_only = 1');

  const messageCols = db
    .prepare<[], { name: string }>(`PRAGMA table_info(messages)`)
    .all()
    .map((r) => r.name);

  for (const required of REQUIRED_MESSAGE_COLS) {
    if (!messageCols.includes(required)) {
      throw new Error(
        `apple-mail-collector: Envelope Index 'messages' table is missing required column '${required}'. ` +
          `This usually means macOS upgraded the schema. File a bug with your macOS version.`,
      );
    }
  }

  return {
    db,
    columns: {
      messages: messageCols,
      has_document_id: messageCols.includes('document_id'),
    },
  };
}

export function closeEnvelope(conn: EnvelopeConn): void {
  try {
    conn.db.close();
  } catch {
    // ignore — best-effort cleanup
  }
}

/**
 * Probe: open the database and verify we can SELECT from messages.
 * Returns true on success; throws on any failure.
 */
export function probeEnvelope(path: string): { rows: number; max_rowid: number } {
  const conn = openEnvelope(path);
  try {
    const row = conn.db
      .prepare<[], { rows: number; max_rowid: number | null }>(
        `SELECT COUNT(*) AS rows, MAX(ROWID) AS max_rowid FROM messages WHERE deleted = 0`,
      )
      .get();
    if (!row) throw new Error('messages table returned no row from COUNT(*)');
    return { rows: row.rows, max_rowid: row.max_rowid ?? 0 };
  } finally {
    closeEnvelope(conn);
  }
}

interface RawMessageRow {
  rowid: number;
  /**
   * Stringified int64 — Apple computes `message_id` as a 64-bit hash and the
   * top bit IS used (negative values appear). We CAST to TEXT in SQL so JS
   * Number precision rounding (2^53 ceiling) doesn't collapse distinct ids
   * into the same dedup key.
   */
  message_id: string;
  sender: number | null;
  subject_id: number | null;
  summary_id: number | null;
  date_received: number | null;
  date_sent: number | null;
  mailbox_url: string;
  flags: number;
  read: number;
  flagged: number;
  size: number;
  subject_text: string | null;
  summary_text: string | null;
  from_address: string | null;
  from_comment: string | null;
  document_id: string | null;
}

/**
 * Fetch new messages above `sinceRowid`, ordered by ROWID ascending so
 * callers can incrementally advance their checkpoint.
 *
 * The JOIN to subjects/summaries/addresses is LEFT OUTER because Apple
 * occasionally has dangling FK references (especially after a partial
 * sync) and we don't want to silently drop those rows.
 */
export function fetchMessages(
  conn: EnvelopeConn,
  sinceRowid: number,
  limit: number,
  sinceUnixSeconds: number | null,
): RawMessageRow[] {
  const docIdSelect = conn.columns.has_document_id ? `m.document_id` : `NULL AS document_id`;
  const dateFilter =
    sinceUnixSeconds !== null
      ? `AND m.date_received >= @since_unix`
      : '';

  // hendryman fork patch (2026-05-25): mailbox-URL scope filter.
  //
  // Restricts the SQL fetch to mailboxes Apple users actually triage:
  // Inbox, Outbox, Drafts. Drops Spam/Junk/All-Mail/Archive/Sent/Tasks/
  // Notes/etc. The collector currently scans EVERY mailbox in the
  // Envelope Index; the digest's "Messages to triage" section then
  // showed items from `[Gmail]/Spam`, `[Junk Email]`, `[Gmail]/All Mail]`
  // — pure noise.
  //
  // URL-shape examples (from probe of user's actual index):
  //   ews://UUID/Inbox  ews://UUID/Drafts  ews://UUID/Outbox
  //   ews://UUID/Sent%20Items  (Exchange — EXCLUDED from triage; future
  //                              sent-mail dedup feature will scope to it)
  //   imap://UUID/[Gmail]/Inbox  (Gmail-via-IMAP path shape)
  //
  // The `mailboxes` table has no role/flags column on macOS 15.4.1
  // (verified via `.schema mailboxes`), so URL-pattern match is the
  // only available discriminator.
  const mailboxFilter = `
    AND (
      LOWER(mb.url) LIKE '%/inbox'
      OR LOWER(mb.url) LIKE '%/drafts'
      OR LOWER(mb.url) LIKE '%/outbox'
    )
  `;

  const sql = `
    SELECT
      m.ROWID                          AS rowid,
      CAST(m.message_id AS TEXT)       AS message_id,
      m.sender                         AS sender,
      m.subject                   AS subject_id,
      m.summary                   AS summary_id,
      m.date_received             AS date_received,
      m.date_sent                 AS date_sent,
      mb.url                      AS mailbox_url,
      m.flags                     AS flags,
      m.read                      AS read,
      m.flagged                   AS flagged,
      m.size                      AS size,
      s.subject                   AS subject_text,
      su.summary                  AS summary_text,
      a.address                   AS from_address,
      a.comment                   AS from_comment,
      ${docIdSelect}
    FROM messages m
    JOIN mailboxes mb     ON mb.ROWID = m.mailbox
    LEFT JOIN subjects s  ON s.ROWID  = m.subject
    LEFT JOIN summaries su ON su.ROWID = m.summary
    LEFT JOIN addresses a ON a.ROWID  = m.sender
    WHERE m.ROWID > @since_rowid
      AND m.deleted = 0
      ${mailboxFilter}
      ${dateFilter}
    ORDER BY m.ROWID ASC
    LIMIT @limit
  `;

  const stmt = conn.db.prepare<
    { since_rowid: number; limit: number; since_unix?: number },
    RawMessageRow
  >(sql);

  const params: { since_rowid: number; limit: number; since_unix?: number } = {
    since_rowid: sinceRowid,
    limit,
  };
  if (sinceUnixSeconds !== null) params.since_unix = sinceUnixSeconds;
  return stmt.all(params);
}

/**
 * Pull recipients for a batch of message ROWIDs. Returns a map keyed
 * by message ROWID for O(1) lookup at projection time.
 */
export function fetchRecipients(
  conn: EnvelopeConn,
  messageRowids: readonly number[],
): Map<number, { to: EmailAddress[]; cc: EmailAddress[]; bcc: EmailAddress[] }> {
  const out = new Map<number, { to: EmailAddress[]; cc: EmailAddress[]; bcc: EmailAddress[] }>();
  if (messageRowids.length === 0) return out;

  // SQLite parameter cap is ~999; chunk the input to stay well under it.
  const CHUNK = 500;
  for (let i = 0; i < messageRowids.length; i += CHUNK) {
    const chunk = messageRowids.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const sql = `
      SELECT r.message AS message, r.type AS type, a.address AS address, a.comment AS comment
      FROM recipients r
      JOIN addresses a ON a.ROWID = r.address
      WHERE r.message IN (${placeholders})
      ORDER BY r.position ASC
    `;
    const stmt = conn.db.prepare<unknown[], {
      message: number;
      type: number;
      address: string;
      comment: string;
    }>(sql);
    const rows = stmt.all(...chunk);
    for (const r of rows) {
      if (!out.has(r.message)) {
        out.set(r.message, { to: [], cc: [], bcc: [] });
      }
      const bucket = out.get(r.message)!;
      const addr: EmailAddress = { address: r.address.toLowerCase(), name: r.comment };
      if (r.type === RECIPIENT_TYPE_TO) bucket.to.push(addr);
      else if (r.type === RECIPIENT_TYPE_CC) bucket.cc.push(addr);
      else if (r.type === RECIPIENT_TYPE_BCC) bucket.bcc.push(addr);
      // Unknown recipient types (e.g. resent-to) are intentionally dropped
      // from the digest. They appear in the raw JSON if you need them.
    }
  }
  return out;
}

export function normalizeMessage(
  raw: RawMessageRow,
  recipients: { to: EmailAddress[]; cc: EmailAddress[]; bcc: EmailAddress[] } | undefined,
): NormalizedMessage {
  const dateRecvIso = unixToIso(raw.date_received);
  const dateSentIso = raw.date_sent ? unixToIso(raw.date_sent) : null;

  const from: EmailAddress | null = raw.from_address
    ? { address: raw.from_address.toLowerCase(), name: raw.from_comment ?? '' }
    : null;

  // Build a stable dedup key. message_id is an int64 hash Apple computes;
  // when present (non-zero) it survives across DB rebuilds. Fallback to ROWID
  // when message_id is 0 (rare; happens during the initial sync window).
  // message_id is a string here on purpose — see RawMessageRow.message_id.
  const dedupKey =
    raw.message_id && raw.message_id !== '0'
      ? `mail:mid:${raw.message_id}`
      : `mail:rowid:${raw.rowid}`;

  const { account, name: mailboxName } = parseMailboxUrl(raw.mailbox_url);

  return {
    rowid: raw.rowid,
    message_id: raw.message_id,
    dedup_key: dedupKey,
    date_received: dateRecvIso,
    date_sent: dateSentIso,
    account,
    mailbox_url: raw.mailbox_url,
    mailbox_name: mailboxName,
    subject: raw.subject_text ?? '',
    snippet: raw.summary_text ?? '',
    from,
    to: recipients?.to ?? [],
    cc: recipients?.cc ?? [],
    bcc: recipients?.bcc ?? [],
    read: raw.read !== 0,
    flagged: raw.flagged !== 0,
    size: raw.size,
    document_id: raw.document_id,
    // is_noise / is_signature_request are populated later by noise-filter.ts.
    is_noise: false,
    is_signature_request: false,
    // hendryman fork patch (2026-05-25): mailbox_kind from URL pattern.
    mailbox_kind: classifyMailbox(raw.mailbox_url),
  };
}

/**
 * hendryman fork patch (2026-05-25): derive a mailbox-role bucket from
 * the Apple Mail URL. Apple's mailboxes table has no role/flags column,
 * so the URL is the only discriminator.
 *
 * Used downstream to route Drafts into the digest's "Unsent drafts"
 * section and to keep the triage flow scoped to actionable mail.
 */
export function classifyMailbox(url: string): 'inbox' | 'outbox' | 'drafts' | 'sent' | 'other' {
  const lower = url.toLowerCase();
  if (lower.endsWith('/inbox')) return 'inbox';
  if (lower.endsWith('/drafts')) return 'drafts';
  if (lower.endsWith('/outbox')) return 'outbox';
  if (lower.endsWith('/sent') || /\/sent%20items$/.test(lower) || /\/sent%20mail$/.test(lower)) {
    return 'sent';
  }
  return 'other';
}

/**
 * hendryman fork patch (2026-05-25): snapshot all currently-open drafts
 * (across every account) regardless of the last_rowid cursor. Drafts
 * are an INVENTORY signal, not an event stream — each LaunchAgent run
 * should re-read the full set so the daily digest can remind the user
 * about stale drafts created weeks ago.
 *
 * Excludes deleted rows and drafts within the past hour (those are
 * actively being composed; surfacing them as "forgotten" is too noisy).
 */
export function fetchAllOpenDrafts(conn: EnvelopeConn): RawMessageRow[] {
  const docIdSelect = conn.columns.has_document_id ? `m.document_id` : `NULL AS document_id`;
  const oneHourAgo = Math.floor(Date.now() / 1000) - 3600;

  const sql = `
    SELECT
      m.ROWID                          AS rowid,
      CAST(m.message_id AS TEXT)       AS message_id,
      m.sender                         AS sender,
      m.subject                   AS subject_id,
      m.summary                   AS summary_id,
      m.date_received             AS date_received,
      m.date_sent                 AS date_sent,
      mb.url                      AS mailbox_url,
      m.flags                     AS flags,
      m.read                      AS read,
      m.flagged                   AS flagged,
      m.size                      AS size,
      s.subject                   AS subject_text,
      su.summary                  AS summary_text,
      a.address                   AS from_address,
      a.comment                   AS from_comment,
      ${docIdSelect}
    FROM messages m
    JOIN mailboxes mb     ON mb.ROWID = m.mailbox
    LEFT JOIN subjects s  ON s.ROWID  = m.subject
    LEFT JOIN summaries su ON su.ROWID = m.summary
    LEFT JOIN addresses a ON a.ROWID  = m.sender
    WHERE m.deleted = 0
      AND LOWER(mb.url) LIKE '%/drafts'
      AND m.date_received < @one_hour_ago
    ORDER BY m.date_received DESC
  `;

  const stmt = conn.db.prepare<{ one_hour_ago: number }, RawMessageRow>(sql);
  return stmt.all({ one_hour_ago: oneHourAgo });
}

function unixToIso(unixSeconds: number | null): string {
  if (unixSeconds === null || !Number.isFinite(unixSeconds)) {
    return new Date(0).toISOString();
  }
  return new Date(unixSeconds * 1000).toISOString();
}

/**
 * Extract the account UUID and mailbox name from a mailbox URL like
 * `ews://739C11D4-F743-4189-917E-65354409EB51/Inbox`. Falls back to
 * sensible defaults for unknown URL shapes (Maildir, exotic accounts).
 */
function parseMailboxUrl(url: string): { account: string | null; name: string } {
  try {
    const u = new URL(url);
    // The URL host is the account UUID for ews:// and imap:// from Apple Mail.
    const account = u.hostname ? u.hostname.toUpperCase() : null;
    // The pathname is /Inbox, /Sent Items, etc. Strip leading slash.
    const decoded = decodeURIComponent(u.pathname.replace(/^\//, ''));
    return { account, name: decoded || 'unknown' };
  } catch {
    // URL parse failed — best-effort split.
    const m = /^[a-z]+:\/\/([^/]+)\/(.+)$/i.exec(url);
    if (m && m[1] && m[2]) {
      return { account: m[1].toUpperCase(), name: decodeURIComponent(m[2]) };
    }
    return { account: null, name: url };
  }
}
