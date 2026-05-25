#!/usr/bin/env node
/**
 * ical-collector — CLI entrypoint.
 *
 * Spawns the Swift ical-helper, streams its NDJSON output, and writes per-day
 * markdown digests under `brain/daily/calendar/{YYYY}/{YYYY-MM-DD}.md` —
 * matching the layout described in `recipes/calendar-to-brain.md`.
 *
 * EXIT CODES
 *   0   success
 *   1   recoverable error (partial run; some days written)
 *   2   unrecoverable (TCC denied, helper missing, schema mismatch)
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

import { groupEventsByDate, renderDailyDigest } from './digest.js';
import { probeHelper, spawnHelper } from './helper.js';
import { readState, writeState } from './state.js';
import type { CollectorOpts, HeartbeatEntry, HelperEvent, State } from './types.js';

const DEFAULT_WINDOW_BEFORE = 7; // -7d
const DEFAULT_WINDOW_AFTER = 30; // +30d
const HELPER_TIMEOUT_MS = 60_000;

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name('ical-collector')
    .description('Render gbrain daily calendar digests from macOS Calendar.app via Swift ical-helper.')
    .option('--probe', 'run the helper --probe and exit 0 on access granted', false)
    .option('--helper-path <path>', 'path to the ical-helper binary (default: bundled location)')
    .option('--sandbox <dir>', 're-root all writes under <dir> (dev/test)')
    .option(
      '--output-dir <path>',
      'base dir for daily MD + .raw + INDEX (default: ~/brain/daily/calendar — canonical brain repo path per recipes/calendar-to-brain.md)',
    )
    .option('--dry-run', 'log what would be written; do not touch disk', false)
    .option('--from <iso>', 'window start ISO8601 (default: now - 7d)')
    .option('--to <iso>', 'window end ISO8601 (default: now + 30d)')
    .option(
      '--backfill <days>',
      'window = [-N days, +30 days]; sets fromIso to now-N (overrides --from)',
    )
    .option(
      '--lookahead <days>',
      'window = [-7 days, +N days]; sets toIso to now+N (overrides --to)',
    )
    .option('--self-email <email>', 'mark this email as "current user" (drops self from attendees); repeatable', collectRepeated, [])
    .option('-v, --verbose', 'log progress to stderr', false)
    .parse(argv);

  const flags = program.opts<{
    probe?: boolean;
    helperPath?: string;
    sandbox?: string;
    outputDir?: string;
    dryRun?: boolean;
    from?: string;
    to?: string;
    backfill?: string;
    lookahead?: string;
    selfEmail?: string[];
    verbose?: boolean;
  }>();

  const helperPath = flags.helperPath ?? defaultHelperPath();

  if (flags.probe) {
    const result = await probeHelper(helperPath);
    if (result.ok) {
      console.log(`OK helper=${helperPath} ${result.output}`);
      return 0;
    }
    console.error(`FAIL helper=${helperPath} ${result.output}`);
    return 2;
  }

  const now = new Date();
  const fromIso = flags.from
    ? flags.from
    : isoUtc(addDays(now, -(parsePositiveInt(flags.backfill, 'backfill') ?? DEFAULT_WINDOW_BEFORE)));
  const toIso = flags.to
    ? flags.to
    : isoUtc(addDays(now, parsePositiveInt(flags.lookahead, 'lookahead') ?? DEFAULT_WINDOW_AFTER));

  const opts: CollectorOpts = {
    rootDir: resolveRootDir(flags.sandbox),
    // hendryman fork patch (2026-05-25): output dir resolved separately
    // from rootDir. State (state.json, heartbeat.jsonl) stays under
    // rootDir = ~/.gbrain/integrations/...; daily calendar files go to
    // outputDir = ~/brain/daily/calendar (canonical brain repo path).
    outputDir: resolveOutputDir(flags.outputDir, flags.sandbox),
    helperPath,
    fromIso,
    toIso,
    windowDaysBefore: DEFAULT_WINDOW_BEFORE,
    windowDaysAfter: DEFAULT_WINDOW_AFTER,
    dryRun: Boolean(flags.dryRun),
    verbose: Boolean(flags.verbose),
  };

  log(opts, `starting (rootDir=${opts.rootDir} helper=${opts.helperPath} window=[${opts.fromIso} .. ${opts.toIso}] dryRun=${opts.dryRun})`);

  try {
    return await runCollect(opts, flags.selfEmail ?? []);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`ical-collector: fatal: ${msg}`);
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

async function runCollect(opts: CollectorOpts, selfEmails: string[]): Promise<number> {
  ensureDir(opts.rootDir);
  let state: State = readState(opts.rootDir);

  log(opts, `spawning helper: ${opts.helperPath}`);
  const helperResult = await spawnHelper({
    helperPath: opts.helperPath,
    fromIso: opts.fromIso!,
    toIso: opts.toIso!,
    timeoutMs: HELPER_TIMEOUT_MS,
  });

  if (helperResult.exitCode !== 0 && helperResult.exitCode !== null) {
    // exitCode 2 from helper = unrecoverable (TCC denied or schema mismatch).
    // exitCode 1 from helper = probe failure (we don't run --probe here).
    const isUnrecoverable = helperResult.exitCode === 2;
    console.error(
      `ical-collector: helper exited with code ${helperResult.exitCode}\nstderr:\n${helperResult.stderr}`,
    );
    writeHeartbeat(opts, {
      ts: new Date().toISOString(),
      event: 'run_failed',
      scanned: helperResult.events.length,
      emitted: 0,
      errors: 1,
      error: `helper exit ${helperResult.exitCode}`,
      details: { stderr: helperResult.stderr.slice(0, 500) },
    });
    return isUnrecoverable ? 2 : 1;
  }

  // Non-zero stderr text + zero exit code is fine — helper logs warnings.
  if (helperResult.stderr.trim() && opts.verbose) {
    process.stderr.write(`[helper stderr]\n${helperResult.stderr}\n`);
  }

  const events = helperResult.events;
  log(opts, `helper returned ${events.length} event${events.length === 1 ? '' : 's'}`);

  // Hash the helper output so future runs can short-circuit "no changes since last run".
  const outputHash = hashEvents(events);
  if (state.last_output_hash === outputHash) {
    log(opts, `output hash unchanged — skipping write`);
    state = { ...state, last_run_at: new Date().toISOString() };
    if (!opts.dryRun) writeState(opts.rootDir, state);
    writeHeartbeat(opts, {
      ts: new Date().toISOString(),
      event: 'run_completed',
      scanned: events.length,
      emitted: 0,
      errors: 0,
      details: { hash_match: true },
    });
    return 0;
  }

  const byDate = groupEventsByDate(events);
  log(opts, `writing ${byDate.size} day-bucket${byDate.size === 1 ? '' : 's'}`);

  let emitted = 0;
  let errors = 0;
  const runIso = new Date().toISOString();
  if (!opts.dryRun) {
    // hendryman fork patch (2026-05-25): writes go to opts.outputDir
    // (canonical ~/brain/daily/calendar) instead of rootDir.
    ensureDir(opts.outputDir);
    for (const [date, dayEvents] of byDate.entries()) {
      try {
        writeDailyDigest(opts.outputDir, date, dayEvents, selfEmails);
        emitted += dayEvents.length;
      } catch (e) {
        errors += 1;
        console.error(
          `ical-collector: failed to write ${date}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    // hendryman fork patch (2026-05-25): raw provenance archive +
    // INDEX.md — both are upstream calendar-to-brain artifacts (recipe
    // lines 65-66). Best-effort: failures here log + degrade gracefully
    // without affecting the daily-file emit count.
    try {
      writeRawArchive(opts.outputDir, events, runIso);
    } catch (e) {
      console.error(
        `ical-collector: failed to write .raw archive: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      writeIndexMd(opts.outputDir, runIso);
    } catch (e) {
      console.error(
        `ical-collector: failed to write INDEX.md: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  } else {
    for (const [date, dayEvents] of byDate.entries()) {
      log(opts, `[dry-run] would emit ${dayEvents.length} event${dayEvents.length === 1 ? '' : 's'} for ${date}`);
    }
    emitted = events.length;
  }

  state = {
    schema_version: 1,
    last_run_at: new Date().toISOString(),
    last_output_hash: outputHash,
  };
  if (!opts.dryRun) writeState(opts.rootDir, state);

  writeHeartbeat(opts, {
    ts: state.last_run_at!,
    event: 'run_completed',
    scanned: events.length,
    emitted,
    errors,
    details: {
      days_written: byDate.size,
      parse_errors: helperResult.parseErrors,
    },
  });

  log(opts, `done (scanned=${events.length} emitted=${emitted} errors=${errors})`);
  return errors === 0 ? 0 : 1;
}

/**
 * hendryman fork patch (2026-05-25): writes the daily file at
 * `<outputDir>/<year>/<date>.md` AND implements merge-preserve so
 * manual notes outside `## Calendar` survive re-sync (matches upstream
 * recipes/calendar-to-brain.md:327-349).
 */
function writeDailyDigest(
  outputDir: string,
  date: string,
  events: HelperEvent[],
  selfEmails: readonly string[],
): void {
  const year = date.slice(0, 4);
  const dir = join(outputDir, year);
  ensureDir(dir);
  const path = join(dir, `${date}.md`);
  const newCalendarMd = renderDailyDigest(date, events, { selfEmails });
  writeFileSync(path, mergePreserve(path, newCalendarMd), 'utf-8');
}

/**
 * hendryman fork patch (2026-05-25): merge-preserve algorithm from
 * recipes/calendar-to-brain.md:327-349.
 *
 * - File doesn't exist: write the new content verbatim.
 * - File has '## Calendar': replace ONLY that section's body, preserving
 *   everything before '## Calendar' and everything from the next H2
 *   heading onward.
 * - File exists but no '## Calendar': prepend the new content + '---' + existing.
 */
function mergePreserve(path: string, newCalendarMd: string): string {
  if (!existsSync(path)) return newCalendarMd;
  const existing = readFileSync(path, 'utf-8');
  const calendarMarker = '## Calendar';
  const idx = existing.indexOf(calendarMarker);
  if (idx === -1) {
    // No existing calendar section — prepend new content, keep existing as a separator block below.
    return `${newCalendarMd.trimEnd()}\n\n---\n\n${existing}`;
  }
  // Find next H2 heading AFTER '## Calendar' (one that isn't '## Calendar' itself).
  const afterCalendar = existing.slice(idx + calendarMarker.length);
  const nextHeadingMatch = /\n## [^\n]/.exec(afterCalendar);
  const before = existing.slice(0, idx);
  if (nextHeadingMatch && nextHeadingMatch.index !== undefined) {
    const after = afterCalendar.slice(nextHeadingMatch.index);
    return `${before}${newCalendarMd.trimEnd()}\n${after}`;
  }
  // No following H2: just keep `before` and replace the whole tail with the new calendar section.
  return `${before}${newCalendarMd.trimEnd()}\n`;
}

/**
 * hendryman fork patch (2026-05-25): provenance archive at
 * `<outputDir>/.raw/events-<ISO>.json` (matches
 * recipes/calendar-to-brain.md:65). One file per RUN; old archives
 * accumulate. Optionally GC older than N days later (deferred).
 */
function writeRawArchive(outputDir: string, events: HelperEvent[], runIso: string): void {
  const dir = join(outputDir, '.raw');
  ensureDir(dir);
  // Sanitize ISO for filesystem use (no colons on FAT/SMB).
  const safeIso = runIso.replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z');
  const path = join(dir, `events-${safeIso}.json`);
  writeFileSync(path, JSON.stringify({ runIso, count: events.length, events }, null, 2) + '\n', 'utf-8');
}

/**
 * hendryman fork patch (2026-05-25): writes `<outputDir>/INDEX.md`
 * summarizing what years are present and the date range per year.
 * Matches recipes/calendar-to-brain.md:66.
 */
function writeIndexMd(outputDir: string, runIso: string): void {
  const lines: string[] = [];
  lines.push(`# Calendar Index`);
  lines.push('');
  lines.push(`_Last sync: ${runIso}_`);
  lines.push('');
  if (!existsSync(outputDir)) {
    writeFileSync(join(outputDir, 'INDEX.md'), lines.join('\n'), 'utf-8');
    return;
  }
  const yearDirs = readdirSyncSafe(outputDir)
    .filter((name) => /^\d{4}$/.test(name))
    .sort();
  if (yearDirs.length === 0) {
    lines.push('_(no daily files yet)_');
  } else {
    for (const year of yearDirs) {
      const yearPath = join(outputDir, year);
      const days = readdirSyncSafe(yearPath)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
        .map((name) => name.replace(/\.md$/, ''))
        .sort();
      if (days.length === 0) continue;
      const first = days[0];
      const last = days[days.length - 1];
      const span = first === last ? first : `${first} → ${last}`;
      lines.push(`- **${year}** — ${days.length} day${days.length === 1 ? '' : 's'} (${span})`);
    }
  }
  lines.push('');
  writeFileSync(join(outputDir, 'INDEX.md'), lines.join('\n'), 'utf-8');
}

function readdirSyncSafe(path: string): string[] {
  try {
    return existsSync(path) ? readdirSync(path) : [];
  } catch {
    return [];
  }
}

/**
 * hendryman fork patch (2026-05-25): resolve the canonical output dir.
 *
 *   1. --output-dir <path>        — explicit override
 *   2. --sandbox <dir>            — dev/test re-root
 *   3. default                    — ~/brain/daily/calendar (upstream canonical path)
 */
function resolveOutputDir(outputDirFlag: string | undefined, sandbox: string | undefined): string {
  if (outputDirFlag) return outputDirFlag;
  if (sandbox) return join(sandbox, 'brain', 'daily', 'calendar');
  return join(homedir(), 'brain', 'daily', 'calendar');
}

function resolveRootDir(sandbox: string | undefined): string {
  if (sandbox) {
    return join(sandbox, 'integrations', 'ical-to-brain');
  }
  return join(homedir(), '.gbrain', 'integrations', 'ical-to-brain');
}

function defaultHelperPath(): string {
  // Default: alongside the installed collector. The recipe install step
  // copies the built Swift binary into `<install>/bin/ical-helper`.
  return join(homedir(), '.gbrain', 'integrations', 'ical-to-brain', 'bin', 'ical-helper');
}

function writeHeartbeat(opts: CollectorOpts, entry: HeartbeatEntry): void {
  if (opts.dryRun) return;
  try {
    ensureDir(opts.rootDir);
    appendFileSync(join(opts.rootDir, 'heartbeat.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
  } catch (e) {
    console.error(
      `ical-collector: failed to write heartbeat: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function isoUtc(d: Date): string {
  // Trim millisecond precision — the helper's input parser accepts both
  // forms; deterministic second-precision strings are easier to log.
  return new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

function parsePositiveInt(s: string | undefined, name: string): number | null {
  if (s === undefined) return null;
  const n = Number.parseInt(s, 10);
  if (!Number.isFinite(n) || n < 0 || String(n) !== s.trim()) {
    throw new Error(`--${name} must be a non-negative integer, got '${s}'`);
  }
  return n;
}

function collectRepeated(value: string, prev: string[]): string[] {
  return [...prev, value];
}

function log(opts: CollectorOpts, msg: string): void {
  if (opts.verbose) {
    process.stderr.write(`[ical-collector] ${msg}\n`);
  }
}

function hashEvents(events: HelperEvent[]): string {
  // Stable hash over (uid, start, end, status, title, last_modified). Resists
  // false-positive "no change" decisions caused by re-ordering.
  const h = createHash('sha256');
  const sorted = [...events].sort((a, b) => a.uid.localeCompare(b.uid));
  for (const ev of sorted) {
    h.update(
      [
        ev.uid,
        ev.start,
        ev.end,
        ev.status,
        ev.title,
        ev.last_modified ?? '',
      ].join('\x00'),
    );
    h.update('\n');
  }
  return h.digest('hex');
}

const exitCode = await main(process.argv);
process.exit(exitCode);
