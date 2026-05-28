#!/usr/bin/env node
import { Command } from 'commander';
import { mkdirSync, existsSync, writeFileSync, renameSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { listNotes, getNote, listFolders } from './api.js';
import { readState, writeState } from './state.js';
import { renderDigest } from './digest.js';
import type { Folder } from './types.js';
import { GranolaApiError, NoteNotReadyError } from './types.js';
import { loadPreferences, GranolaPreferencesError } from './preferences.js';
import { slugify, writeProjectScaffoldIfMissing } from './scaffold.js';
import {
  extractTranscriptFile,
  transcriptCompanionPath,
  writeTranscriptAtomic,
} from './transcript.js';
import { migrateStagingDigests } from './migrate.js';

const DEFAULT_ROOT = join(homedir(), '.gbrain', 'integrations', 'granola');
const DEFAULT_BRAIN_DIR = join(homedir(), 'brain');

/**
 * Folder names + slugs that the collector NEVER scaffolds a project page
 * for. Distinct from user preferences (which are user-facing exclusions
 * for real granola folders). These are internal sentinels — `_unfiled`
 * is what the collector substitutes when `note.folder_membership` is
 * empty; it's not a real folder the user named.
 *
 * Both the folder NAME and its slugified form are listed so the guard
 * fires regardless of whether the collector saw the raw name or the
 * slug.
 */
const SENTINEL_NEVER_SCAFFOLD = new Set(['_unfiled', 'unfiled']);

async function probe(apiKey: string): Promise<number> {
  try {
    const folders = await listFolders(apiKey);
    console.log(`OK folders=${folders.length}`);
    return 0;
  } catch (e) {
    console.error(`FAIL ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

async function poll(
  apiKey: string,
  rootDir: string,
  brainDir: string,
  since?: string,
): Promise<number> {
  mkdirSync(rootDir, { recursive: true });
  const state = readState(rootDir);

  // ── v0.41.5+ load preferences ────────────────────────────────────
  // Writes the default preferences.yaml on first run + parses. Throws
  // GranolaPreferencesError on malformed input; that's fatal — fix the
  // file or remove it.
  let prefs;
  try {
    prefs = loadPreferences(rootDir);
  } catch (e) {
    if (e instanceof GranolaPreferencesError) {
      console.error(
        `FAIL: preferences.yaml invalid (${e.code}): ${e.message}\n` +
          `Fix or remove ${join(rootDir, 'preferences.yaml')} and re-run.`,
      );
      return 2;
    }
    throw e;
  }
  console.error(
    `granola-collector: preferences loaded (${prefs.exclude_from_project_scaffold.size} folder(s) excluded from project scaffolding)`,
  );

  // ── v0.41.5+ one-shot staging migration ──────────────────────────
  // First-run migration of pre-v0.41.5 digests from
  // ~/.gbrain/integrations/granola/digests/ to ~/brain/meetings/, including
  // transcript extraction to .raw/ sidecars and auto-scaffolding project
  // pages for non-excluded folders. Idempotent via state.migrated_to_brain_at.
  if (!state.migrated_to_brain_at) {
    console.error('granola-collector: running one-shot staging migration to ~/brain/meetings/...');
    const migrationResult = migrateStagingDigests({
      stagingDir: rootDir,
      brainDir,
      excludeFolders: prefs.exclude_from_project_scaffold,
      state,
    });
    if (migrationResult.skipped) {
      console.error(`granola-collector: migration ${migrationResult.reason}`);
    } else {
      console.error(
        `granola-collector: migration done — walked=${migrationResult.walked} migrated=${migrationResult.migrated} scaffolds=${migrationResult.scaffolds_created} skipped_excluded=${migrationResult.skipped_excluded} skipped_existing=${migrationResult.skipped_existing} failed=${migrationResult.failed.length}`,
      );
      for (const f of migrationResult.failed.slice(0, 5)) {
        console.error(`  ✗ ${f.path}: ${f.reason}`);
      }
    }
    // Persist state immediately so partial-completion crashes don't re-run
    // already-migrated files.
    writeState(rootDir, state);
  }

  const effectiveSince =
    since ?? state.last_created_at_iso ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  console.error(`granola-collector: polling since ${effectiveSince}`);

  // Refresh folders
  const folders = await listFolders(apiKey);
  const folderMap: Record<string, Folder> = {};
  for (const f of folders) folderMap[f.id] = f;
  state.folders = folderMap;
  state.folders_refreshed_at = new Date().toISOString();

  // List new notes
  const summaries = await listNotes(apiKey, effectiveSince);
  console.error(`granola-collector: ${summaries.length} note(s) since cursor`);

  let newest: string | null = state.last_created_at_iso;
  let processed = 0;
  let skipped = 0;
  let scaffoldsCreated = 0;
  let transcriptsWritten = 0;

  // Track scaffolded folders so a single poll run never writes the same
  // scaffold twice (idempotency at the in-memory level too — the
  // existsSync check inside writeProjectScaffoldIfMissing is the real
  // safety; this avoids redundant filesystem hits).
  const scaffoldedThisRun = new Set<string>();

  for (const sum of summaries) {
    if (state.seen_ids[sum.id]) {
      skipped++;
      continue;
    }
    try {
      const note = await getNote(apiKey, sum.id);
      // Determine folder bucket (raw + slug).
      const folder = note.folder_membership[0]?.name ?? '_unfiled';
      const folderSlug = slugify(folder);
      const date = (note.calendar_event?.scheduled_start_time ?? note.created_at).slice(0, 10);
      const slug = slugify(note.title ?? 'untitled');
      const meetingSlug = `${date}-${slug}`;
      const excluded = prefs.exclude_from_project_scaffold.has(folder);

      // ── Write the meeting note directly to ~/brain/meetings/ ──
      const meetingPath = join(brainDir, 'meetings', `${meetingSlug}.md`);
      if (existsSync(meetingPath)) {
        // User-edited copy already exists — never overwrite. Mark seen and skip.
        state.seen_ids[note.id] = new Date().toISOString();
        if (!newest || note.created_at > newest) newest = note.created_at;
        skipped++;
        continue;
      }
      mkdirSync(join(brainDir, 'meetings'), { recursive: true });
      const noteBody = renderDigest(note, folder, meetingSlug, { excluded });
      const tmpPath = `${meetingPath}.tmp`;
      writeFileSync(tmpPath, noteBody, 'utf8');
      renameSync(tmpPath, meetingPath);

      // ── Write transcript companion to .raw/ if present ──
      const transcriptBody = extractTranscriptFile(note.transcript);
      if (transcriptBody.length > 0) {
        const outcome = writeTranscriptAtomic(
          transcriptCompanionPath(brainDir, meetingSlug),
          transcriptBody,
        );
        if (outcome === 'written') transcriptsWritten += 1;
      }

      // ── Auto-scaffold project page (once per folder, when not excluded
      // AND not a sentinel like `_unfiled`) ──
      const isSentinel =
        SENTINEL_NEVER_SCAFFOLD.has(folder) || SENTINEL_NEVER_SCAFFOLD.has(folderSlug);
      if (!excluded && !isSentinel && !scaffoldedThisRun.has(folderSlug)) {
        const outcome = writeProjectScaffoldIfMissing(brainDir, folderSlug, folder);
        if (outcome === 'created') scaffoldsCreated += 1;
        scaffoldedThisRun.add(folderSlug);
      }

      state.seen_ids[note.id] = new Date().toISOString();
      if (!newest || note.created_at > newest) newest = note.created_at;
      processed++;
    } catch (e) {
      if (e instanceof NoteNotReadyError) {
        console.error(`note ${sum.id} not ready yet; retry next poll`);
      } else if (e instanceof GranolaApiError && e.status === 401) {
        console.error('FAIL: 401 — API key invalid or revoked. Update GRANOLA_API_KEY in ~/.zshenv.');
        return 2;
      } else {
        console.error(`note ${sum.id} error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Rate-limit pacing
    if (summaries.length > 20) await new Promise((r) => setTimeout(r, 250));
  }

  state.last_created_at_iso = newest;
  state.last_run_at = new Date().toISOString();
  writeState(rootDir, state);

  // Heartbeat
  const hb = {
    ts: new Date().toISOString(),
    event: 'run_completed',
    scanned: summaries.length,
    processed,
    skipped,
    transcripts_written: transcriptsWritten,
    scaffolds_created: scaffoldsCreated,
  };
  appendFileSync(join(rootDir, 'heartbeat.jsonl'), JSON.stringify(hb) + '\n', 'utf8');

  console.error(
    `granola-collector: done processed=${processed} skipped=${skipped} transcripts=${transcriptsWritten} scaffolds=${scaffoldsCreated}`,
  );
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program.name('granola-collector').description('Poll Granola API and emit per-folder digests');
  program.option('--probe', 'verify API connectivity and exit', false);
  program.option('--since <iso>', 'override last_created_at_iso for this run');
  program.option('--root-dir <path>', 'state output dir', DEFAULT_ROOT);
  program.option('--brain-dir <path>', 'brain repo root (writes meetings/ + projects/)', DEFAULT_BRAIN_DIR);
  program.parse(argv);
  const opts = program.opts<{ probe?: boolean; since?: string; rootDir: string; brainDir: string }>();

  const apiKey = process.env.GRANOLA_API_KEY;
  if (!apiKey) {
    console.error('FAIL: GRANOLA_API_KEY env var not set. Add to ~/.zshenv: export GRANOLA_API_KEY=grn_...');
    return 2;
  }

  if (opts.probe) return probe(apiKey);
  return poll(apiKey, opts.rootDir, opts.brainDir, opts.since);
}

const code = await main(process.argv);
process.exit(code);
