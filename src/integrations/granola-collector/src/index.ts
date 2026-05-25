#!/usr/bin/env node
import { Command } from 'commander';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { listNotes, getNote, listFolders } from './api.js';
import { readState, writeState } from './state.js';
import { renderDigest } from './digest.js';
import type { Folder } from './types.js';
import { GranolaApiError, NoteNotReadyError } from './types.js';

const DEFAULT_ROOT = join(homedir(), '.gbrain', 'integrations', 'granola');

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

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

async function poll(apiKey: string, rootDir: string, since?: string): Promise<number> {
  mkdirSync(rootDir, { recursive: true });
  const state = readState(rootDir);
  const effectiveSince = since ?? state.last_created_at_iso ?? new Date(Date.now() - 7 * 86400_000).toISOString();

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
  for (const sum of summaries) {
    if (state.seen_ids[sum.id]) { skipped++; continue; }
    try {
      const note = await getNote(apiKey, sum.id);
      // Determine folder bucket
      const folder = note.folder_membership[0]?.name ?? '_unfiled';
      const folderSlug = slugify(folder);
      const date = (note.calendar_event?.scheduled_start_time ?? note.created_at).slice(0, 10);
      const slug = slugify(note.title ?? 'untitled');
      const digestDir = join(rootDir, 'digests', folderSlug);
      mkdirSync(digestDir, { recursive: true });
      const digestPath = join(digestDir, `${date}-${slug}.md`);
      writeFileSync(digestPath, renderDigest(note, folder), 'utf8');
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
    if (summaries.length > 20) await new Promise(r => setTimeout(r, 250));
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
  };
  appendFileSync(join(rootDir, 'heartbeat.jsonl'), JSON.stringify(hb) + '\n', 'utf8');

  console.error(`granola-collector: done processed=${processed} skipped=${skipped}`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program.name('granola-collector').description('Poll Granola API and emit per-folder digests');
  program.option('--probe', 'verify API connectivity and exit', false);
  program.option('--since <iso>', 'override last_created_at_iso for this run');
  program.option('--root-dir <path>', 'state + digest output dir', DEFAULT_ROOT);
  program.parse(argv);
  const opts = program.opts<{ probe?: boolean; since?: string; rootDir: string }>();

  const apiKey = process.env.GRANOLA_API_KEY;
  if (!apiKey) {
    console.error('FAIL: GRANOLA_API_KEY env var not set. Add to ~/.zshenv: export GRANOLA_API_KEY=grn_...');
    return 2;
  }

  if (opts.probe) return probe(apiKey);
  return poll(apiKey, opts.rootDir, opts.since);
}

const code = await main(process.argv);
process.exit(code);
