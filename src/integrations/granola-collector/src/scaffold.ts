/**
 * Pure helpers for the granola collector — extracted into their own module
 * so they can be unit-tested from gbrain's main `bun test` infra without
 * pulling in the granola SDK or runtime dependencies.
 *
 * NO granola imports here. Filesystem only.
 *
 * ─── DRIFT WARNING ───────────────────────────────────────────────────
 * The `slugify` function below is a verbatim copy of
 *   src/integrations/dropbox-llm-collector/src/scaffold.ts:slugify
 * Both collectors must agree on the slug shape so a granola folder
 * "Kaspar" and a Dropbox folder "Kaspar" land at the same project page
 * (projects/kaspar.md). The hash drift guard at
 *   test/integrations/scaffold-drift.test.ts
 * compares the two files; if you edit slugify here, edit there too.
 * Until gbrain grows a shared-helper package, this duplication is the
 * least-bad option.
 *
 * `writeProjectScaffoldIfMissing` is INTENTIONALLY different from the
 * dropbox-llm version. Dropbox folders have associated source documents
 * (PDFs/DOCX); granola folders have associated MEETINGS. The two scaffolds
 * serve different purposes and have different content shapes.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Slugify a folder/project name for use as a filesystem directory name.
 * MUST stay byte-identical to dropbox-llm-collector/src/scaffold.ts:slugify
 * — the drift guard in test/integrations/scaffold-drift.test.ts enforces this.
 */
export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

export type ScaffoldOutcome = 'created' | 'exists';

/**
 * Write a project scaffold under <brainDir>/projects/<slug>.md if (and
 * only if) the file doesn't exist yet. Idempotent: once written, the
 * scaffold is user-owned and never re-emitted by the collector.
 *
 * Differs from the dropbox-llm scaffold in TWO ways:
 *   1. No `sources_dir` or `## Sources` section — granola folders don't
 *      have associated source documents; they have associated MEETINGS.
 *   2. No `_to fill_` placeholders. The `synthesize_projects` cycle phase
 *      detects scaffolds via the `_to fill_` predicate; granola scaffolds
 *      DELIBERATELY DON'T match that predicate, so they don't get LLM-
 *      synthesized from non-existent sources. The user (or a future
 *      "synthesize from meeting bodies" wave) fills them in manually.
 *
 * Atomic write via .tmp + rename so a mid-write crash never leaves a
 * partial file. Best-effort: logs and returns 'exists' on any IO error
 * so the caller can continue.
 *
 * @param folderName  The raw granola folder name (e.g. "Kaspar"),
 *                    preserved verbatim in frontmatter as `granola_folder`.
 * @param projectSlug The slugified form (e.g. "kaspar"), used as the
 *                    filename + the page slug in the brain.
 * @param today       ISO-date string (YYYY-MM-DD); injected for tests.
 */
export function writeProjectScaffoldIfMissing(
  brainDir: string,
  projectSlug: string,
  folderName: string,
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

  // Display name: the raw folder name with its original casing preserved
  // (granola uses titlecase folder names like "ATA Festival" — keep them).
  const displayName = folderName;

  const body =
    `---\n` +
    `type: project\n` +
    `status: active\n` +
    `tags: [granola]\n` +
    `collector: granola\n` +
    `granola_folder: ${yamlScalar(folderName)}\n` +
    `---\n\n` +
    `# ${displayName}\n\n` +
    `> Auto-generated scaffold from \`granola\` collector on ${today} (folder: ${yamlScalar(folderName)}).\n` +
    `> Edit freely — the collector NEVER overwrites this file on subsequent runs.\n` +
    `> Recent meetings are auto-linked via \`project: ${projectSlug}\` frontmatter; ` +
    `find them with \`gbrain query "${projectSlug}" --type meeting\`.\n`;

  try {
    const tmp = `${targetPath}.tmp`;
    writeFileSync(tmp, body, { encoding: 'utf-8' });
    renameSync(tmp, targetPath);
    return 'created';
  } catch (e) {
    console.error(
      `granola-collector: scaffold write failed for ${targetPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 'exists';
  }
}

/** Tiny YAML scalar quoter — quotes strings containing special chars. */
function yamlScalar(s: string): string {
  if (s.length === 0) return '""';
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s) || /^[-?]/.test(s) || /\s+$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}
