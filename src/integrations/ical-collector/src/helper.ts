/**
 * Spawn the Swift ical-helper, stream its NDJSON output, and surface
 * parse + access errors to the caller.
 *
 * The helper writes one event per line on stdout. Errors and diagnostic
 * lines go to stderr. We collect both, return the parsed events plus
 * accumulated stderr text so the collector can log it.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { HelperEvent } from './types.js';

export interface SpawnResult {
  events: HelperEvent[];
  stderr: string;
  exitCode: number | null;
  parseErrors: number;
}

export interface SpawnOpts {
  helperPath: string;
  fromIso: string;
  toIso: string;
  /** Hard timeout in ms; the helper SIGTERM'd if it exceeds. */
  timeoutMs?: number;
}

export async function spawnHelper(opts: SpawnOpts): Promise<SpawnResult> {
  if (!existsSync(opts.helperPath)) {
    throw new Error(
      `ical-helper binary not found at ${opts.helperPath}. Build it with \`./build.sh\` in the ical-helper directory.`,
    );
  }

  return new Promise<SpawnResult>((resolve, reject) => {
    const args = ['--from', opts.fromIso, '--to', opts.toIso];
    const child = spawn(opts.helperPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const events: HelperEvent[] = [];
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let parseErrors = 0;
    let timedOut = false;

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
        }, opts.timeoutMs)
      : null;

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      // Drain complete lines.
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line.length > 0) {
          try {
            events.push(JSON.parse(line) as HelperEvent);
          } catch {
            parseErrors += 1;
            stderrBuffer += `[ical-collector] failed to parse line: ${line.slice(0, 120)}...\n`;
          }
        }
        idx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      // Drain any trailing line.
      const trailing = stdoutBuffer.trim();
      if (trailing.length > 0) {
        try {
          events.push(JSON.parse(trailing) as HelperEvent);
        } catch {
          parseErrors += 1;
        }
      }
      if (timedOut) {
        stderrBuffer += `[ical-collector] helper timed out after ${opts.timeoutMs}ms and was killed\n`;
      }
      resolve({
        events,
        stderr: stderrBuffer,
        exitCode: code,
        parseErrors,
      });
    });
  });
}

export async function probeHelper(helperPath: string): Promise<{ ok: boolean; output: string }> {
  if (!existsSync(helperPath)) {
    return { ok: false, output: `helper binary missing at ${helperPath}` };
  }
  return new Promise<{ ok: boolean; output: string }>((resolve) => {
    const child = spawn(helperPath, ['--probe'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (c: string) => (stdout += c));
    child.stderr.on('data', (c: string) => (stderr += c));
    child.on('error', (err) => resolve({ ok: false, output: err.message }));
    child.on('close', (code) =>
      resolve({ ok: code === 0, output: (stdout + stderr).trim() }),
    );
  });
}
