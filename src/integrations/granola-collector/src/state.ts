import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { State } from './types.js';

const SEEN_TTL_DAYS = 30;

export function defaultState(): State {
  return { schema_version: 1, last_created_at_iso: null, last_run_at: null, seen_ids: {}, folders: {}, folders_refreshed_at: null };
}

export function statePath(rootDir: string): string { return join(rootDir, 'state.json'); }

export function readState(rootDir: string): State {
  const p = statePath(rootDir);
  if (!existsSync(p)) return defaultState();
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return { ...defaultState(), ...raw };
  } catch (e) {
    throw new Error(`granola-collector: corrupt state at ${p}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function writeState(rootDir: string, state: State): void {
  const pruned = pruneSeen(state);
  const p = statePath(rootDir);
  if (!existsSync(dirname(p))) mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(pruned, null, 2) + '\n', 'utf8');
  const fd = openSync(tmp, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, p);
}

function pruneSeen(state: State): State {
  const cutoff = Date.now() - SEEN_TTL_DAYS * 86400_000;
  const pruned: Record<string, string> = {};
  for (const [k, ts] of Object.entries(state.seen_ids)) {
    const t = Date.parse(ts);
    if (Number.isFinite(t) && t >= cutoff) pruned[k] = ts;
  }
  return { ...state, seen_ids: pruned };
}
