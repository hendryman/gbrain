#!/usr/bin/env node
/**
 * apple-mail-collector — CLI entry point.
 *
 * Reads the macOS Mail.app Envelope Index (SQLite) and emits gbrain-shaped
 * daily JSON arrays + markdown digests for the agent to read.
 *
 * The TCC (Full Disk Access) grant is per-binary on macOS. This collector
 * is designed to be run by a Node binary the user has explicitly added to
 * System Settings → Privacy → Full Disk Access. See the docs at
 * `docs/integrations/apple-mail-to-brain.md` for the per-binary FDA grant
 * workflow.
 *
 * EXIT CODES
 *   0   success (or --dry-run)
 *   1   recoverable error (e.g. partial run; state advanced as far as possible)
 *   2   unrecoverable (TCC denied, schema mismatch, corrupt state)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

import {
  closeEnvelope,
  fetchAllOpenDrafts,
  fetchMessages,
  fetchRecipients,
  normalizeMessage,
  openEnvelope,
  probeEnvelope,
  type EnvelopeConn,
} from './envelope.js';
import { annotateWithHeuristics } from './noise-filter.js';
import { renderDigest } from './digest.js';
import { readState, writeState, statePath } from './state.js';
import type { CollectorOpts, HeartbeatEntry, NormalizedMessage, State } from './types.js';

const DEFAULT_ENVELOPE_PATH = join(homedir(), 'Library', 'Mail', 'V10', 'MailData', 'Envelope Index');
const DEFAULT_MAX_ROWS = 1000;

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name('apple-mail-collector')
    .description(
      'Read macOS Mail.app Envelope Index and emit gbrain daily JSON + markdown digests.',
    )
    .option('--probe', 'open the Envelope Index, verify access, then exit 0', false)
    .option(
      '--sandbox <dir>',
      're-root all writes under <dir> (used for dev/test); default writes under ~/.gbrain/integrations/apple-mail-to-brain',
    )
    .option('--dry-run', 'log what would be written; do not touch disk under brain/data/digests', false)
    .option(
      '--backfill <days>',
      'ignore state.last_rowid; pull messages received in the last N days',
    )
    .option('--max-rows <n>', `cap on rows fetched per run (default ${DEFAULT_MAX_ROWS})`)
    .option(
      '--envelope-path <path>',
      `path to Envelope Index (default ${DEFAULT_ENVELOPE_PATH})`,
    )
    .option('-v, --verbose', 'log progress to stderr', false)
    .parse(argv);

  const flags = program.opts<{
    probe?: boolean;
    sandbox?: string;
    dryRun?: boolean;
    backfill?: string;
    maxRows?: string;
    envelopePath?: string;
    verbose?: boolean;
  }>();

  const envelopePath = flags.envelopePath ?? DEFAULT_ENVELOPE_PATH;

  // --probe is the fast-exit health-check surface used by the recipe's
  // gbrain integrations doctor flow. Just open the DB and exit.
  if (flags.probe) {
    try {
      const result = probeEnvelope(envelopePath);
      // Single line of structured output so doctor can parse without a JSON spike.
      console.log(`OK envelope=${envelopePath} rows=${result.rows} max_rowid=${result.max_rowid}`);
      return 0;
    } catch (e) {
      console.error(`FAIL envelope=${envelopePath} error=${e instanceof Error ? e.message : String(e)}`);
      // Probe failure is unrecoverable from the daemon's perspective — exit 2
      // so the LaunchAgent + integrations doctor flag the install as broken.
      return 2;
    }
  }

  const opts: CollectorOpts = {
    rootDir: resolveRootDir(flags.sandbox),
    envelopePath,
    dryRun: Boolean(flags.dryRun),
    backfillDays: flags.backfill !== undefined ? parsePositiveInt(flags.backfill, 'backfill') : null,
    maxRows: flags.maxRows !== undefined ? parsePositiveInt(flags.maxRows, 'max-rows') : DEFAULT_MAX_ROWS,
    verbose: Boolean(flags.verbose),
  };

  log(opts, `apple-mail-collector starting (rootDir=${opts.rootDir} dryRun=${opts.dryRun} backfill=${opts.backfillDays ?? 'none'})`);

  try {
    return await runCollect(opts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`apple-mail-collector: fatal: ${msg}`);
    writeHeartbeat(opts, {
      ts: new Date().toISOString(),
      event: 'run_failed',
      scanned: 0,
      emitted: 0,
      errors: 1,
      error: msg,
    });
    return 2;
  }
}

async function runCollect(opts: CollectorOpts): Promise<number> {
  ensureDir(opts.rootDir);

  let state: State = readState(opts.rootDir);

  let conn: EnvelopeConn | null = null;
  let scanned = 0;
  let emitted = 0;
  let errors = 0;
  try {
    conn = openEnvelope(opts.envelopePath);

    const { sinceRowid, sinceUnixSeconds } = resolveSinceCursor(state, opts);
    log(opts, `query: ROWID > ${sinceRowid}${sinceUnixSeconds !== null ? ` AND date_received >= ${sinceUnixSeconds}` : ''} LIMIT ${opts.maxRows}`);

    const rawRows = fetchMessages(conn, sinceRowid, opts.maxRows, sinceUnixSeconds);
    scanned = rawRows.length;
    log(opts, `fetched ${scanned} candidate row${scanned === 1 ? '' : 's'}`);

    if (scanned === 0) {
      // Nothing new — still update last_run_at + heartbeat so doctor can see liveness.
      state = { ...state, last_run_at: new Date().toISOString() };
      if (!opts.dryRun) writeState(opts.rootDir, state);
      writeHeartbeat(opts, {
        ts: new Date().toISOString(),
        event: 'run_completed',
        scanned: 0,
        emitted: 0,
        errors: 0,
      });
      log(opts, `done (no new messages)`);
      return 0;
    }

    const recipientsByMsg = fetchRecipients(conn, rawRows.map((r) => r.rowid));

    const normalized = rawRows.map((r) => normalizeMessage(r, recipientsByMsg.get(r.rowid)));
    const annotated = annotateWithHeuristics(normalized);

    // Dedup against state.seen_ids — a Mail re-index can shuffle ROWID and we
    // don't want to double-emit. dedup_key persists across Apple's re-indexing.
    const newSeenIds: Record<string, string> = {};
    const nowIso = new Date().toISOString();
    const fresh: NormalizedMessage[] = [];
    let dupCount = 0;
    for (const m of annotated) {
      if (state.seen_ids[m.dedup_key]) {
        dupCount++;
        // Refresh the timestamp so it doesn't age out of the 30-day window.
        newSeenIds[m.dedup_key] = nowIso;
        continue;
      }
      newSeenIds[m.dedup_key] = nowIso;
      fresh.push(m);
    }
    log(opts, `${fresh.length} new, ${dupCount} already seen`);

    // Group by UTC date.
    const byDate = groupByDate(fresh);
    log(opts, `writing ${byDate.size} day-bucket${byDate.size === 1 ? '' : 's'}`);

    // hendryman fork patch (2026-05-25): snapshot all open drafts
    // (regardless of cursor). Drafts are an inventory signal — the
    // collector reads the full current set on every run so the daily
    // digest can remind the user about stale drafts created weeks ago.
    // Drafts snapshot failure is non-fatal; we still emit the regular
    // digest and just skip the drafts section.
    let openDrafts: NormalizedMessage[] = [];
    try {
      const draftRaws = fetchAllOpenDrafts(conn);
      if (draftRaws.length > 0) {
        const draftRecips = fetchRecipients(conn, draftRaws.map((r) => r.rowid));
        openDrafts = draftRaws.map((r) => normalizeMessage(r, draftRecips.get(r.rowid)));
      }
      log(opts, `drafts snapshot: ${openDrafts.length} open draft${openDrafts.length === 1 ? '' : 's'}`);
    } catch (e) {
      console.error(
        `apple-mail-collector: drafts snapshot failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const todayUtc = new Date().toISOString().slice(0, 10);

    if (!opts.dryRun) {
      for (const [date, messagesForDate] of byDate.entries()) {
        try {
          mergeAndWriteDailyJson(opts.rootDir, date, messagesForDate);
          // Only today's digest gets the drafts inventory; historical
          // days are stable, no reason to surface today's drafts there.
          const draftsForThisDay = date === todayUtc ? openDrafts : [];
          regenerateDailyDigest(opts.rootDir, date, draftsForThisDay);
          emitted += messagesForDate.length;
        } catch (e) {
          errors++;
          console.error(
            `apple-mail-collector: failed to write date=${date}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      // If today had no new mail but there are open drafts, still
      // write today's digest with just the drafts inventory so the
      // agent can surface the reminder.
      if (!byDate.has(todayUtc) && openDrafts.length > 0) {
        try {
          regenerateDailyDigest(opts.rootDir, todayUtc, openDrafts);
        } catch (e) {
          errors++;
          console.error(
            `apple-mail-collector: failed to write drafts-only digest for today: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    } else {
      for (const [date, messagesForDate] of byDate.entries()) {
        log(opts, `[dry-run] would emit ${messagesForDate.length} message${messagesForDate.length === 1 ? '' : 's'} for ${date}`);
      }
      emitted = fresh.length;
    }

    // Advance the high-watermark to the max ROWID we observed, EVEN if some
    // writes failed for individual days — those messages stay in seen_ids
    // and will be re-emitted on the next run via the merge path.
    const maxRowid = rawRows.reduce((acc, r) => (r.rowid > acc ? r.rowid : acc), state.last_rowid);

    state = {
      ...state,
      last_rowid: maxRowid,
      last_run_at: nowIso,
      seen_ids: { ...state.seen_ids, ...newSeenIds },
    };
    if (!opts.dryRun) writeState(opts.rootDir, state);

    writeHeartbeat(opts, {
      ts: nowIso,
      event: 'run_completed',
      scanned,
      emitted,
      errors,
      details: { duplicates: dupCount, max_rowid: maxRowid },
    });

    log(opts, `done (scanned=${scanned} emitted=${emitted} errors=${errors} max_rowid=${maxRowid})`);
    return errors === 0 ? 0 : 1;
  } finally {
    if (conn) closeEnvelope(conn);
  }
}

function resolveRootDir(sandbox: string | undefined): string {
  if (sandbox) {
    return join(sandbox, 'integrations', 'apple-mail-to-brain');
  }
  return join(homedir(), '.gbrain', 'integrations', 'apple-mail-to-brain');
}

function resolveSinceCursor(
  state: State,
  opts: CollectorOpts,
): { sinceRowid: number; sinceUnixSeconds: number | null } {
  if (opts.backfillDays !== null) {
    // Backfill: ignore last_rowid, instead window by date_received.
    // The persistent date_floor_unix is also ignored — --backfill is the
    // explicit "go deeper than the floor" escape hatch.
    const sinceUnix = Math.floor(Date.now() / 1000) - opts.backfillDays * 24 * 60 * 60;
    return { sinceRowid: 0, sinceUnixSeconds: sinceUnix };
  }
  // hendryman fork patch (2026-05-25): honor state.date_floor_unix in
  // normal cursor mode. Apple Mail's rowid ordering is NOT chronological
  // (rebuilt by macOS 15.4.1 in IMAP-fetch order), so a pure rowid cursor
  // would eventually surface 2007-era mail. The persistent floor caps
  // the window without changing cursor mechanics.
  const dateFloor =
    state.date_floor_unix !== null && state.date_floor_unix !== undefined
      ? state.date_floor_unix
      : null;
  return { sinceRowid: state.last_rowid, sinceUnixSeconds: dateFloor };
}

function groupByDate(messages: NormalizedMessage[]): Map<string, NormalizedMessage[]> {
  const out = new Map<string, NormalizedMessage[]>();
  for (const m of messages) {
    const date = m.date_received.slice(0, 10); // YYYY-MM-DD
    if (!out.has(date)) out.set(date, []);
    out.get(date)!.push(m);
  }
  return out;
}

function mergeAndWriteDailyJson(rootDir: string, date: string, fresh: NormalizedMessage[]): void {
  const path = join(rootDir, 'data', 'messages', `${date}.json`);
  ensureDir(join(rootDir, 'data', 'messages'));
  let existing: NormalizedMessage[] = [];
  if (existsSync(path)) {
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        existing = parsed as NormalizedMessage[];
      }
    } catch {
      // Existing file unparseable — back it up and start fresh rather than dropping data silently.
      const backup = `${path}.broken.${Date.now()}`;
      try {
        writeFileSync(backup, readFileSync(path));
      } catch {
        // best-effort backup; carry on
      }
    }
  }

  const seen = new Set(existing.map((m) => m.dedup_key));
  const merged = existing.slice();
  for (const m of fresh) {
    if (!seen.has(m.dedup_key)) {
      merged.push(m);
      seen.add(m.dedup_key);
    }
  }
  merged.sort((a, b) => a.date_received.localeCompare(b.date_received));
  writeFileSync(path, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
}

/**
 * hendryman fork patch (2026-05-25): added `drafts` parameter so the
 * digest renderer can include an "Unsent drafts" section. Drafts are an
 * INVENTORY signal (passed in fresh on each run), not events stored in
 * the per-day messages.json. So they live OUTSIDE the json round-trip.
 *
 * When called with no `drafts` arg (back-compat for historical-day
 * regeneration), the renderer omits the drafts section entirely.
 */
function regenerateDailyDigest(
  rootDir: string,
  date: string,
  drafts: NormalizedMessage[] = [],
): void {
  const jsonPath = join(rootDir, 'data', 'messages', `${date}.json`);
  let messages: NormalizedMessage[] = [];
  if (existsSync(jsonPath)) {
    messages = JSON.parse(readFileSync(jsonPath, 'utf-8')) as NormalizedMessage[];
  }
  // Nothing to render: no new messages AND no drafts.
  if (messages.length === 0 && drafts.length === 0) return;
  const md = renderDigest(date, messages, drafts);
  const digestPath = join(rootDir, 'digests', `${date}.md`);
  ensureDir(join(rootDir, 'digests'));
  writeFileSync(digestPath, md, 'utf-8');
}

function writeHeartbeat(opts: CollectorOpts, entry: HeartbeatEntry): void {
  if (opts.dryRun) return;
  try {
    ensureDir(opts.rootDir);
    const path = join(opts.rootDir, 'heartbeat.jsonl');
    appendFileSync(path, JSON.stringify(entry) + '\n', 'utf-8');
  } catch (e) {
    console.error(
      `apple-mail-collector: failed to write heartbeat: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function parsePositiveInt(s: string, name: string): number {
  const n = Number.parseInt(s, 10);
  if (!Number.isFinite(n) || n < 0 || String(n) !== s.trim()) {
    throw new Error(`--${name} must be a non-negative integer, got '${s}'`);
  }
  return n;
}

function log(opts: CollectorOpts, msg: string): void {
  if (opts.verbose) {
    process.stderr.write(`[apple-mail-collector] ${msg}\n`);
  }
}

// Entry — bare `node ./dist/index.js` invocation.
const exitCode = await main(process.argv);
process.exit(exitCode);
