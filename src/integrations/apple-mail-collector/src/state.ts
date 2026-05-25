/**
 * Atomic state file I/O.
 *
 * Writes go through .tmp → fsync → rename so a crash mid-write never leaves
 * a partial JSON. seen_ids is pruned to 30-day window on every write to
 * keep the file from growing unbounded on long-lived installs.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, fsyncSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { State } from './types.js';

const SEEN_ID_TTL_DAYS = 30;

export function defaultState(): State {
  return {
    schema_version: 1,
    last_rowid: 0,
    last_run_at: null,
    seen_ids: {},
    envelope_columns: {},
  };
}

export function statePath(rootDir: string): string {
  return join(rootDir, 'state.json');
}

export function readState(rootDir: string): State {
  const path = statePath(rootDir);
  if (!existsSync(path)) return defaultState();
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return migrateState(parsed);
  } catch (e) {
    // Corrupt state — fail loud rather than silently re-scan from rowid 0.
    throw new Error(
      `apple-mail-collector: refusing to start with corrupt state at ${path}. ` +
        `Fix or remove the file. Underlying error: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Migrate older state shapes forward. Currently a no-op since we're at v1,
 * but the indirection means we don't have to special-case the first version
 * bump when it arrives.
 */
function migrateState(raw: unknown): State {
  if (typeof raw !== 'object' || raw === null) {
    return defaultState();
  }
  const r = raw as Record<string, unknown>;
  const base = defaultState();
  return {
    schema_version: 1,
    last_rowid: typeof r.last_rowid === 'number' ? r.last_rowid : base.last_rowid,
    last_run_at: typeof r.last_run_at === 'string' ? r.last_run_at : null,
    seen_ids:
      typeof r.seen_ids === 'object' && r.seen_ids !== null
        ? (r.seen_ids as Record<string, string>)
        : {},
    envelope_columns:
      typeof r.envelope_columns === 'object' && r.envelope_columns !== null
        ? (r.envelope_columns as Record<string, string[]>)
        : {},
    // hendryman fork patch (2026-05-25): preserve date_floor_unix across
    // reads. Treats absent/null/non-number as null (no floor).
    date_floor_unix:
      typeof r.date_floor_unix === 'number' && Number.isFinite(r.date_floor_unix)
        ? r.date_floor_unix
        : null,
  };
}

export function writeState(rootDir: string, state: State): void {
  const pruned = pruneSeenIds(state);
  const path = statePath(rootDir);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  const payload = JSON.stringify(pruned, null, 2) + '\n';
  writeFileSync(tmp, payload, 'utf-8');
  // fsync the file contents before rename so the rename is durable.
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function pruneSeenIds(state: State): State {
  const cutoffMs = Date.now() - SEEN_ID_TTL_DAYS * 24 * 60 * 60 * 1000;
  const pruned: Record<string, string> = {};
  for (const [key, isoTs] of Object.entries(state.seen_ids)) {
    const t = Date.parse(isoTs);
    if (Number.isFinite(t) && t >= cutoffMs) {
      pruned[key] = isoTs;
    }
  }
  return { ...state, seen_ids: pruned };
}
