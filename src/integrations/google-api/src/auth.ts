/**
 * gbrain-internal Google API OAuth.
 *
 * hendryman fork (2026-05-25): single-user, single-Mac. Loopback localhost
 * redirect flow. Refresh token stored at ~/.gbrain/secrets/google-api.json
 * chmod 600 (NOT macOS Keychain — Keychain breaks under LaunchAgent non-GUI
 * context per Anthropic claude-code issue #44028).
 *
 * Setup: gbrain google-api auth init → opens browser → user grants →
 * loopback captures code → exchanged for refresh_token → stored.
 *
 * Subsequent runs: getAuthedClient() reads refresh token, googleapis auto-
 * mints fresh access tokens on demand. 'tokens' event handler persists
 * rotated access_tokens back to disk so cron doesn't churn the refresh path.
 */
import { google } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import { createServer } from 'node:http';
import { readFile, writeFile, chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { GoogleApiError } from './types.js';

// hendryman fork (2026-05-25): Tasks scope intentionally OMITTED. The user
// runs tasks through iOS Reminders / Apple Calendar (Reminders are surfaced
// via EventKit alongside calendar events). Adding Tasks back later just
// means appending the scope here, enabling Google Tasks API in the GCP
// console, and re-running `gbrain google-api auth-init`. The tasks.ts
// helper functions stay in the package for future use.
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];

const SECRETS_DIR = join(homedir(), '.gbrain', 'secrets');
const CLIENT_PATH = join(SECRETS_DIR, 'google-api-client.json');
const TOKEN_PATH = join(SECRETS_DIR, 'google-api.json');

interface ClientSecrets {
  clientId: string;
  clientSecret: string;
  defaultRedirectUri: string;
}

async function loadClientSecrets(): Promise<ClientSecrets> {
  try {
    const raw = JSON.parse(await readFile(CLIENT_PATH, 'utf8'));
    const installed = raw.installed ?? raw.web;
    if (!installed) {
      throw new GoogleApiError(
        'invalid_request',
        `${CLIENT_PATH} doesn't have 'installed' or 'web' top-level key. Download a Desktop app OAuth client from console.cloud.google.com and save as google-api-client.json.`,
      );
    }
    const { client_id, client_secret, redirect_uris } = installed;
    return { clientId: client_id, clientSecret: client_secret, defaultRedirectUri: redirect_uris[0] };
  } catch (e) {
    if (e instanceof GoogleApiError) throw e;
    throw new GoogleApiError(
      'auth',
      `Couldn't load ${CLIENT_PATH}. Download a Desktop app OAuth client JSON from Google Cloud Console → APIs & Services → Credentials and save it there. Underlying: ${e instanceof Error ? e.message : String(e)}`,
      e,
    );
  }
}

// hendryman fork (2026-05-25): construct the OAuth2 client with the
// caller's preferred redirect URI. google-auth-library marked `redirectUri`
// as a private field so post-construction mutation no longer typechecks;
// always provide the right URI up front.
function makeClient(secrets: ClientSecrets, redirectUri?: string): OAuth2Client {
  return new google.auth.OAuth2(
    secrets.clientId,
    secrets.clientSecret,
    redirectUri ?? secrets.defaultRedirectUri,
  );
}

export async function initAuth(): Promise<void> {
  await mkdir(SECRETS_DIR, { recursive: true });
  const secrets = await loadClientSecrets();

  const server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;
  const oauth2 = makeClient(secrets, redirectUri);

  const url = oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
    redirect_uri: redirectUri,
  });

  console.log('Opening browser to authorize gbrain Google API access...');
  console.log(`If browser doesn't open, paste this URL manually:\n${url}\n`);
  // hendryman fork (2026-05-25): execFile (not exec) so the URL is a real
  // argv element, never interpolated into a shell command — defeats any
  // injection vector even though `url` comes from googleapis SDK.
  execFile('open', [url], () => { /* fire-and-forget; browser launch is best-effort */ });

  // hendryman fork (2026-05-25): 5-minute deadline on the browser callback
  // so the CLI doesn't hang forever if the user closes the tab or never
  // opens the URL. Plenty of time for a user to click through consent.
  const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
  const code = await new Promise<string>((resolve, reject) => {
    const deadline = setTimeout(() => {
      server.close();
      reject(new GoogleApiError(
        'auth',
        `Browser callback didn't arrive within ${OAUTH_TIMEOUT_MS / 1000}s. Re-run \`gbrain google-api auth-init\` and complete the browser consent flow.`,
      ));
    }, OAUTH_TIMEOUT_MS);
    deadline.unref(); // don't block process exit when fulfilled normally
    server.on('request', (req, res) => {
      clearTimeout(deadline);
      const u = new URL(req.url!, redirectUri);
      const c = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.end(c ? 'gbrain authorized. You can close this tab.' : `Error: ${err}`);
      server.close();
      c ? resolve(c) : reject(new Error(err ?? 'no code'));
    });
  });

  const { tokens } = await oauth2.getToken(code);
  if (!tokens.refresh_token) {
    throw new GoogleApiError(
      'auth',
      'No refresh_token in response. Revoke prior consent at https://myaccount.google.com/permissions and retry. (Also confirm Google Cloud Console → OAuth consent screen → Publishing status = "In production" — Testing mode issues 7-day-expiring tokens.)',
    );
  }
  await writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2));
  await chmod(TOKEN_PATH, 0o600);
  console.log(`Saved refresh token to ${TOKEN_PATH} (chmod 600). gbrain google-api is now ready.`);
}

let _cached: OAuth2Client | null = null;

export async function getAuthedClient(): Promise<OAuth2Client> {
  if (_cached) return _cached;
  const secrets = await loadClientSecrets();
  const oauth2 = makeClient(secrets);
  let tokens;
  try {
    tokens = JSON.parse(await readFile(TOKEN_PATH, 'utf8'));
  } catch (e) {
    throw new GoogleApiError(
      'auth',
      `No token at ${TOKEN_PATH}. Run \`gbrain google-api auth init\` first.`,
      e,
    );
  }
  oauth2.setCredentials(tokens);
  // hendryman fork (2026-05-25): the closure-captured `tokens` is
  // load-bearing. Google's OAuth2 NEVER includes refresh_token in the
  // rotation event (only on initial consent), so we need the closure's
  // original `tokens.refresh_token` to survive into the merged write.
  // newTokens always carries the fresh access_token + expiry_date, which
  // override the stale closure values via spread order.
  oauth2.on('tokens', async (newTokens) => {
    const merged = { ...tokens, ...newTokens };
    await writeFile(TOKEN_PATH, JSON.stringify(merged, null, 2));
    await chmod(TOKEN_PATH, 0o600);
  });
  _cached = oauth2;
  return oauth2;
}

export async function authStatus(): Promise<{ configured: boolean; scopes?: string[]; expiry?: string | null }> {
  try {
    const tokens = JSON.parse(await readFile(TOKEN_PATH, 'utf8'));
    return {
      configured: true,
      scopes: typeof tokens.scope === 'string' ? tokens.scope.split(' ') : undefined,
      expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
    };
  } catch {
    return { configured: false };
  }
}
