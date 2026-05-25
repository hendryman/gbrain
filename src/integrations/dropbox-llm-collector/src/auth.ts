import { readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Dropbox } from 'dropbox';
import type { Secrets } from './types.js';

const SECRETS_PATH = join(homedir(), '.gbrain', 'secrets', 'dropbox.json');

/**
 * Load Dropbox OAuth credentials from ~/.gbrain/secrets/dropbox.json (chmod 600).
 * Throws a clear error if the file is missing or malformed.
 */
export function loadSecrets(): Secrets {
  let raw: string;
  try {
    raw = readFileSync(SECRETS_PATH, 'utf8');
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      `dropbox-llm-collector: cannot read ${SECRETS_PATH}: ${msg}\n` +
      `Run with --auth-init for setup instructions.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`dropbox-llm-collector: ${SECRETS_PATH} is not valid JSON`);
  }
  const s = parsed as Record<string, unknown>;
  if (!s.app_key || !s.app_secret || !s.refresh_token) {
    throw new Error(
      `dropbox-llm-collector: ${SECRETS_PATH} must have app_key, app_secret, refresh_token fields`,
    );
  }
  // Enforce chmod 600 so secrets are not world-readable
  try { chmodSync(SECRETS_PATH, 0o600); } catch { /* best-effort */ }
  return {
    app_key: String(s.app_key),
    app_secret: String(s.app_secret),
    refresh_token: String(s.refresh_token),
  };
}

/**
 * Create a Dropbox SDK client configured with the offline refresh token.
 * The SDK will auto-refresh the access token on the first API call.
 * Pass node's built-in fetch explicitly so the SDK doesn't need to polyfill.
 */
export function makeClient(secrets: Secrets): Dropbox {
  return new Dropbox({
    clientId: secrets.app_key,
    clientSecret: secrets.app_secret,
    refreshToken: secrets.refresh_token,
    fetch: fetch as unknown as (url: RequestInfo, init?: RequestInit) => Promise<Response>,
  });
}
