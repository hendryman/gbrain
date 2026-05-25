/**
 * State for ical-collector.
 *
 * Calendar data is fully re-derivable from EventKit on every run, so we don't
 * need a rowid checkpoint like apple-mail-collector does. State here is just
 * liveness metadata + a content hash so future "no changes since last run"
 * optimizations can short-circuit cheaply.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, fsyncSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { State } from './types.js';

export function defaultState(): State {
  return {
    schema_version: 1,
    last_run_at: null,
    last_output_hash: null,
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
    if (typeof parsed !== 'object' || parsed === null) return defaultState();
    const r = parsed as Record<string, unknown>;
    return {
      schema_version: 1,
      last_run_at: typeof r.last_run_at === 'string' ? r.last_run_at : null,
      last_output_hash: typeof r.last_output_hash === 'string' ? r.last_output_hash : null,
    };
  } catch (e) {
    throw new Error(
      `ical-collector: corrupt state at ${path}. Fix or remove it. Underlying: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

export function writeState(rootDir: string, state: State): void {
  const path = statePath(rootDir);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
