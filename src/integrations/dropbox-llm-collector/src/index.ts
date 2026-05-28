#!/usr/bin/env node
import { Command } from 'commander';
import { mkdirSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import type { files } from 'dropbox';
import { loadSecrets, makeClient } from './auth.js';
import { syncFolder } from './enumerate.js';
import { downloadFile } from './download.js';
import { discoverProjectPaths, discoverLlmFoldersRecursive } from './discover.js';
import { readState, writeState } from './state.js';
import { DropboxApiError, DropboxResetError } from './types.js';
import type { FileFingerprint } from './types.js';
import {
  projectSlugFromLlmPath,
  projectDisplayFromLlmPath,
  writeProjectScaffoldIfMissing,
} from './scaffold.js';

const DEFAULT_STATE_DIR = join(homedir(), '.gbrain', 'integrations', 'dropbox-llm');
// Default brain sources output directory where gbrain sync picks up files
const DEFAULT_BRAIN_SOURCES_DIR = join(homedir(), 'brain', 'sources');
// Default brain dir for discovering project paths
const DEFAULT_BRAIN_DIR = join(homedir(), 'brain');
// Default Dropbox root to scan when no project paths are declared
const DEFAULT_DROPBOX_ROOT = '/Projects';

// Pure helpers (slugify, projectSlugFromLlmPath, projectDisplayFromLlmPath,
// writeProjectScaffoldIfMissing) live in `./scaffold.ts` so they can be
// unit-tested from gbrain's main bun:test infra without pulling in the
// dropbox runtime dependency.

// ──────────────────────────────────────────────────────────
// --probe mode
// ──────────────────────────────────────────────────────────

async function runProbe(): Promise<number> {
  try {
    const secrets = loadSecrets();
    const dbx = makeClient(secrets);
    const res = await dbx.usersGetCurrentAccount();
    console.log(`OK account=${res.result.email}`);
    return 0;
  } catch (e) {
    console.error(`FAIL ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

// ──────────────────────────────────────────────────────────
// --auth-init mode (instructions only, no network calls)
// ──────────────────────────────────────────────────────────

function runAuthInit(): number {
  const instructions = `
dropbox-llm-collector — Dropbox OAuth setup
============================================

You need a Dropbox "Full Dropbox" app (NOT "App folder") with these scopes:
  • account_info.read
  • files.metadata.read
  • files.content.read

Step 1 — Create the app
  → https://www.dropbox.com/developers/apps/create
  Choose: Scoped access → Full Dropbox → give it a name (e.g. "gbrain-llm").
  Under the Permissions tab, enable the three scopes above and click Save.

Step 2 — Get your App Key and App Secret
  They appear on the app's Settings page.

Step 3 — Generate an authorization code (offline / refresh-token mode)
  Open this URL in your browser (replace APP_KEY with your actual key):

  https://www.dropbox.com/oauth2/authorize?client_id=APP_KEY&token_access_type=offline&response_type=code

  Log in and click "Allow". Copy the authorization code shown on screen.

Step 4 — Exchange the code for a refresh token
  Run this curl command (replace APP_KEY, APP_SECRET, and CODE):

  curl -u 'APP_KEY:APP_SECRET' \\
       https://api.dropboxapi.com/oauth2/token \\
       -d code=CODE \\
       -d grant_type=authorization_code

  From the JSON response, copy the "refresh_token" value.

Step 5 — Store credentials
  Create the secrets directory and write the JSON file:

  mkdir -p ~/.gbrain/secrets
  cat > ~/.gbrain/secrets/dropbox.json <<'EOF'
  {
    "app_key": "YOUR_APP_KEY",
    "app_secret": "YOUR_APP_SECRET",
    "refresh_token": "YOUR_REFRESH_TOKEN"
  }
  EOF
  chmod 600 ~/.gbrain/secrets/dropbox.json

Step 6 — Verify
  Run: dropbox-llm-collector --probe
  Expected output: OK account=you@example.com
`;
  process.stdout.write(instructions);
  return 0;
}

// ──────────────────────────────────────────────────────────
// Default poll mode
// ──────────────────────────────────────────────────────────

async function runPoll(opts: {
  stateDir: string;
  brainDir: string;
  sourcesDir: string;
  dropboxRoot: string;
}): Promise<number> {
  const { stateDir, brainDir, sourcesDir, dropboxRoot } = opts;

  // 1. Auth check
  let secrets;
  let dbx;
  try {
    secrets = loadSecrets();
    dbx = makeClient(secrets);
    await dbx.usersGetCurrentAccount();
  } catch (e) {
    if (e instanceof DropboxApiError && e.status === 401) {
      console.error('FAIL: 401 — credentials invalid or revoked. Re-run --auth-init to set up fresh credentials.');
      return 2;
    }
    console.error(`FAIL: auth error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  mkdirSync(stateDir, { recursive: true });
  const state = readState(stateDir);

  // 2. Discover _llm/ paths
  console.error('dropbox-llm-collector: discovering project paths...');
  let discovered = await discoverProjectPaths(brainDir);
  if (discovered.length === 0) {
    console.error(`dropbox-llm-collector: no project paths declared; scanning ${dropboxRoot}/_llm/ folders...`);
    discovered = await discoverLlmFoldersRecursive(dbx, dropboxRoot);
  }
  if (discovered.length === 0) {
    console.error('dropbox-llm-collector: no _llm/ folders found. Nothing to sync.');
  }
  state.discovered_paths = discovered;
  state.discovered_at = new Date().toISOString();

  console.error(`dropbox-llm-collector: ${discovered.length} folder(s) to poll`);

  let totalProcessed = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  let totalDeleted = 0;
  let totalScaffoldsCreated = 0;

  // 3. Sync each _llm/ folder
  for (const folderPath of discovered) {
    const priorCursor = state.folder_cursors[folderPath] ?? null;
    console.error(`dropbox-llm-collector: syncing ${folderPath} (cursor=${priorCursor ? 'yes' : 'none'})`);

    let syncResult: { entries: files.MetadataReference[]; cursor: string } | null = null;

    // On DropboxResetError, retry once with null cursor
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        syncResult = await syncFolder(dbx, folderPath, attempt === 0 ? priorCursor : null);
        break;
      } catch (e) {
        if (e instanceof DropboxResetError && attempt === 0) {
          console.error(`dropbox-llm-collector: cursor invalid for ${folderPath}; retrying from scratch`);
          delete state.folder_cursors[folderPath];
          continue;
        }
        console.error(`dropbox-llm-collector: error syncing ${folderPath}: ${e instanceof Error ? e.message : String(e)}`);
        totalErrors++;
        break;
      }
    }

    if (!syncResult) continue;

    // Update cursor immediately so partial runs are safe
    state.folder_cursors[folderPath] = syncResult.cursor;

    const projectSlug = projectSlugFromLlmPath(folderPath);
    const destDir = join(sourcesDir, projectSlug);

    // Track the file set so we can scaffold the project page with a
    // starter source list. Seeded from state.file_fingerprints for files
    // that pre-date this run (the scaffold link list is "what's on disk
    // right now," not "what we just changed").
    const presentFiles = new Set<string>();
    const expectedPrefix = folderPath.toLowerCase() + '/';
    for (const fp of Object.values(state.file_fingerprints)) {
      // Restrict to files belonging to THIS folder.
      if (fp.path_lower.startsWith(expectedPrefix)) {
        presentFiles.add(basename(fp.path_lower));
      }
    }

    // 4. Process changed/new/deleted entries.
    // Dropbox's delta cursor returns three tag types: 'file' (add/modify),
    // 'folder' (ignore), and 'deleted' (file or folder gone). For a fresh
    // listing (no prior cursor), only 'file' + 'folder' arrive — deletions
    // there would require a state-vs-listing diff, but that's an edge case
    // (first run after collector reset) and out of scope for v1.
    for (const entry of syncResult.entries) {
      const tag = entry['.tag'];
      const pathLower = entry.path_lower ?? entry.path_display?.toLowerCase() ?? '';
      if (!pathLower) continue;

      // ── Deletion mirroring (v0.41+) ──
      if (tag === 'deleted') {
        // Only act on entries that fall inside this folder (cursor scope).
        const expectedPrefix = folderPath.toLowerCase() + '/';
        if (!pathLower.startsWith(expectedPrefix)) continue;
        // Only act on files we actually downloaded (state fingerprint
        // exists). Deletions for folders or untracked files are no-ops.
        if (!state.file_fingerprints[pathLower]) continue;

        const filename = basename(pathLower);
        const destPath = join(destDir, filename);

        try {
          if (existsSync(destPath)) {
            unlinkSync(destPath);
          }
          delete state.file_fingerprints[pathLower];
          presentFiles.delete(filename);
          totalDeleted++;
          console.error(`dropbox-llm-collector: deleted local cache for ${pathLower}`);
        } catch (e) {
          console.error(`dropbox-llm-collector: unlink error for ${destPath}: ${e instanceof Error ? e.message : String(e)}`);
          totalErrors++;
        }
        continue;
      }

      if (tag !== 'file') continue;
      const fileEntry = entry as files.FileMetadataReference;
      const contentHash = fileEntry.content_hash ?? '';
      const serverModified = fileEntry.server_modified ?? '';
      const size = fileEntry.size ?? 0;

      // Change detection via content_hash
      const prior = state.file_fingerprints[pathLower];
      if (prior && prior.content_hash === contentHash && prior.server_modified === serverModified) {
        totalSkipped++;
        presentFiles.add(fileEntry.name);
        continue;
      }

      const filename = fileEntry.name;
      // hendryman fork (2026-05-25): Dropbox returns the filename verbatim
      // from its server-side metadata. The Dropbox UI rejects `/`, `\`, NUL,
      // and a few others, but a path-traversal attempt via `..` is technically
      // possible if a malicious folder hand-crafts entries with `..\foo` or
      // similar through the API. Reject anything that could escape destDir.
      if (filename.includes('/') || filename.includes('\\') || filename === '..' || filename === '.' || filename.includes('\0')) {
        console.error(`dropbox-llm-collector: skipping suspicious filename ${JSON.stringify(filename)} for ${pathLower}`);
        totalErrors++;
        continue;
      }
      const destPath = join(destDir, filename);

      try {
        console.error(`dropbox-llm-collector: downloading ${pathLower} → ${destPath}`);
        const { bytes } = await downloadFile(dbx, pathLower, destPath);
        state.file_fingerprints[pathLower] = {
          path_lower: pathLower,
          content_hash: contentHash,
          server_modified: serverModified,
          size: bytes > 0 ? bytes : size,
        } satisfies FileFingerprint;
        presentFiles.add(filename);
        totalProcessed++;
      } catch (e) {
        console.error(`dropbox-llm-collector: download error for ${pathLower}: ${e instanceof Error ? e.message : String(e)}`);
        totalErrors++;
      }
    }

    // 4b. Emit project scaffold under <brainDir>/projects/<slug>.md
    // when missing. Idempotent — user-owned thereafter.
    if (presentFiles.size > 0) {
      const displayName = projectDisplayFromLlmPath(folderPath, projectSlug);
      const result = writeProjectScaffoldIfMissing(
        brainDir,
        projectSlug,
        displayName,
        Array.from(presentFiles),
      );
      if (result === 'created') {
        totalScaffoldsCreated++;
        console.error(`dropbox-llm-collector: created project scaffold projects/${projectSlug}.md`);
      }
    }
  }

  // 5. Persist state
  state.last_run_at = new Date().toISOString();
  writeState(stateDir, state);

  // 6. Heartbeat
  const hb = {
    ts: new Date().toISOString(),
    event: 'run_completed',
    folders: discovered.length,
    processed: totalProcessed,
    skipped: totalSkipped,
    // v0.41+: deletion mirroring + project scaffold counters. Extraction
    // counts live in CycleReport.totals (the convert_binaries phase owns
    // them) so they don't get double-reported here.
    deleted: totalDeleted,
    scaffolds_created: totalScaffoldsCreated,
    errors: totalErrors,
  };
  appendFileSync(join(stateDir, 'heartbeat.jsonl'), JSON.stringify(hb) + '\n', 'utf8');

  console.error(
    `dropbox-llm-collector: done folders=${discovered.length} processed=${totalProcessed} skipped=${totalSkipped} deleted=${totalDeleted} scaffolds=${totalScaffoldsCreated} errors=${totalErrors}`,
  );

  return totalErrors > 0 ? 1 : 0;
}

// ──────────────────────────────────────────────────────────
// CLI entry point
// ──────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program
    .name('dropbox-llm-collector')
    .description('Poll Dropbox _llm/ project folders and cache files for gbrain sync');

  program.option('--probe', 'verify Dropbox connectivity and exit', false);
  program.option('--auth-init', 'print OAuth setup instructions and exit', false);
  program.option('--state-dir <path>', 'state output dir', DEFAULT_STATE_DIR);
  program.option('--brain-dir <path>', 'brain repo root for project discovery', DEFAULT_BRAIN_DIR);
  program.option('--sources-dir <path>', 'gbrain sources output dir', DEFAULT_BRAIN_SOURCES_DIR);
  program.option('--dropbox-root <path>', 'Dropbox root to scan for _llm/ folders', DEFAULT_DROPBOX_ROOT);

  program.parse(argv);
  const opts = program.opts<{
    probe: boolean;
    authInit: boolean;
    stateDir: string;
    brainDir: string;
    sourcesDir: string;
    dropboxRoot: string;
  }>();

  if (opts.probe) return runProbe();
  if (opts.authInit) return runAuthInit();

  return runPoll({
    stateDir: opts.stateDir,
    brainDir: opts.brainDir,
    sourcesDir: opts.sourcesDir,
    dropboxRoot: opts.dropboxRoot,
  });
}

const code = await main(process.argv);
process.exit(code);
