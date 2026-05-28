/**
 * Pure helpers for the dropbox-llm collector — extracted into their own
 * module so they can be unit-tested from gbrain's main `bun test` infra
 * (the collector itself has a `dropbox` runtime dependency that lives
 * in its own package.json; importing index.ts from the root test runner
 * would fail at module-load time).
 *
 * NO Dropbox imports here. Filesystem only.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Slugify a folder/project name for use as a filesystem directory name.
 * Mirrors the slugify convention from granola-collector.
 */
export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

/**
 * Extract the project slug from a _llm/ folder path.
 * e.g. /projects/after-the-algorithm/_llm → "after-the-algorithm"
 *      /Projects/After The Algorithm/_llm → "after-the-algorithm"
 */
export function projectSlugFromLlmPath(llmPath: string): string {
  const parts = llmPath.split('/').filter(Boolean);
  const llmIdx = parts.findIndex((p) => p.toLowerCase() === '_llm');
  if (llmIdx > 0) return slugify(parts[llmIdx - 1]);
  if (parts.length >= 2) return slugify(parts[parts.length - 2]);
  return slugify(llmPath);
}

/**
 * Extract a human-readable display name from a Dropbox _llm path.
 * `/projects/2025 digitale kultur/_llm` → `2025 digitale kultur`.
 * Falls back to the slug when the path shape doesn't match expectations.
 */
export function projectDisplayFromLlmPath(llmPath: string, slug: string): string {
  const parts = llmPath.split('/').filter(Boolean);
  const llmIdx = parts.findIndex((p) => p.toLowerCase() === '_llm');
  if (llmIdx > 0) return parts[llmIdx - 1];
  if (parts.length >= 2) return parts[parts.length - 2];
  return slug;
}

export type ScaffoldOutcome = 'created' | 'exists';

/**
 * Write a project scaffold under <brainDir>/projects/<slug>.md if (and
 * only if) the file doesn't exist yet. Idempotent: once written, the
 * scaffold is user-owned and never re-emitted by the collector.
 *
 * Atomic write via .tmp + rename so a mid-write crash never leaves a
 * partial file. Best-effort: logs and returns 'exists' on any IO error
 * so the caller can continue.
 *
 * @param today ISO-date string (YYYY-MM-DD) for the auto-generated
 *   timestamp; injected for deterministic tests.
 */
export function writeProjectScaffoldIfMissing(
  brainDir: string,
  projectSlug: string,
  displayName: string,
  sourceFiles: string[],
  today: string = new Date().toISOString().slice(0, 10),
): ScaffoldOutcome {
  const projectsDir = join(brainDir, 'projects');
  const targetPath = join(projectsDir, `${projectSlug}.md`);

  if (existsSync(targetPath)) return 'exists';

  try {
    mkdirSync(projectsDir, { recursive: true });
  } catch {
    // best-effort
  }

  const sortedFiles = [...sourceFiles].sort();
  const sourceLines = sortedFiles
    .map(
      (filename) =>
        `- [${filename}](../sources/${projectSlug}/${filename}) · [extracted](../sources/${projectSlug}/_md/${filename}.md)`,
    )
    .join('\n');

  const body =
    `---\n` +
    `type: project\n` +
    `status: active\n` +
    `tags: []\n` +
    `sources_dir: sources/${projectSlug}/\n` +
    `collector: dropbox-llm\n` +
    `---\n\n` +
    `# ${displayName}\n\n` +
    `> Auto-generated scaffold from \`dropbox-llm\` collector on ${today}.\n` +
    `> Agent: synthesize this page by reading the sources below.\n` +
    `> Edit freely — the collector NEVER overwrites this file on subsequent runs.\n\n` +
    `## Sources\n\n` +
    (sourceLines || `_(no source files yet — collector ran before any binaries arrived)_`) +
    `\n\n## Status\n\n- **What:** _to fill_\n- **Why now:** _to fill_\n- **Next:** _to fill_\n`;

  try {
    const tmp = `${targetPath}.tmp`;
    writeFileSync(tmp, body, { encoding: 'utf-8' });
    renameSync(tmp, targetPath);
    return 'created';
  } catch (e) {
    // best-effort surface; log the reason so debugging isn't blind. Returns
    // 'exists' so the caller's counter stays at zero (the binary cache is
    // already on disk; the scaffold write is the secondary concern).
    console.error(
      `dropbox-llm-collector: scaffold write failed for ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 'exists';
  }
}
