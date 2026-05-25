import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { State } from './types.js';

const DEFAULT_STATE_DIR = join(homedir(), '.gbrain', 'integrations', 'dropbox-llm');

export function defaultState(): State {
  return {
    schema_version: 1,
    last_run_at: null,
    folder_cursors: {},
    file_fingerprints: {},
    discovered_paths: [],
    discovered_at: null,
  };
}

export function statePath(rootDir: string = DEFAULT_STATE_DIR): string {
  return join(rootDir, 'state.json');
}

export function readState(rootDir: string = DEFAULT_STATE_DIR): State {
  const p = statePath(rootDir);
  if (!existsSync(p)) return defaultState();
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return { ...defaultState(), ...raw };
  } catch (e) {
    throw new Error(
      `dropbox-llm-collector: corrupt state at ${p}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export function writeState(rootDir: string = DEFAULT_STATE_DIR, state: State): void {
  const p = statePath(rootDir);
  const dir = dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${p}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  // fsync before rename for crash-safe atomic write
  const fd = openSync(tmp, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, p);
}
