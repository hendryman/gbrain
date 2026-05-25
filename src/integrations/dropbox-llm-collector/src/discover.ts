import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dropbox } from 'dropbox';

/**
 * Parse simple YAML-ish frontmatter from a markdown file.
 * Returns a Record<string, string | string[]>. Not a full YAML parser —
 * only handles the specific shape we write in projects/*.md.
 */
function parseFrontmatter(content: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!content.startsWith('---')) return result;
  const end = content.indexOf('\n---', 3);
  if (end === -1) return result;
  const fm = content.slice(4, end);
  for (const line of fm.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    result[key] = value;
  }
  return result;
}

/**
 * Drill into nested YAML-ish keys like "integrations.dropbox.paths".
 * The projects/*.md frontmatter may use dotted keys or may nest with
 * explicit sub-object (best-effort approach for simple cases).
 */
function extractDropboxPaths(fm: Record<string, unknown>): string[] {
  // Support both flat "integrations.dropbox.paths: /a, /b" and nested object
  // Flat key
  const flatKey = 'integrations.dropbox.paths';
  if (flatKey in fm) {
    const v = fm[flatKey];
    if (typeof v === 'string') {
      return v.split(',').map(p => p.trim()).filter(Boolean);
    }
    if (Array.isArray(v)) return (v as unknown[]).map(String).filter(Boolean);
  }
  // Nested: integrations: { dropbox: { paths: [...] } }
  // Try to find a "paths" key that is nested under an "integrations" block
  // by looking at a "dropbox.paths" or just "paths" in context
  const dropboxKey = 'dropbox.paths';
  if (dropboxKey in fm) {
    const v = fm[dropboxKey];
    if (typeof v === 'string') return v.split(',').map(p => p.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Scan ~/brain/projects/*.md for `integrations.dropbox.paths` declarations.
 * Returns a deduplicated array of Dropbox path strings. Returns [] if the
 * projects directory does not exist or no file declares the key.
 */
export async function discoverProjectPaths(brainDir: string): Promise<string[]> {
  const projectsDir = join(brainDir, 'projects');
  if (!existsSync(projectsDir)) return [];

  const paths = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(projectsDir).filter(f => f.endsWith('.md'));
  } catch {
    return [];
  }

  for (const file of files) {
    try {
      const content = readFileSync(join(projectsDir, file), 'utf8');
      const fm = parseFrontmatter(content);
      for (const p of extractDropboxPaths(fm)) {
        paths.add(p);
      }
    } catch {
      // Skip unreadable files
    }
  }

  return [...paths];
}

/**
 * Recursively scan a Dropbox root path for folders named exactly `_llm`.
 * Returns their `path_lower` values. Used as fallback when no project files
 * declare explicit integrations.dropbox.paths entries.
 */
export async function discoverLlmFoldersRecursive(
  dbx: Dropbox,
  rootPath: string,
): Promise<string[]> {
  const llmPaths: string[] = [];

  try {
    let res = await dbx.filesListFolder({ path: rootPath, recursive: true, include_media_info: false });
    for (const entry of res.result.entries) {
      if (entry['.tag'] === 'folder' && entry.name === '_llm') {
        if (entry.path_lower) llmPaths.push(entry.path_lower);
      }
    }
    while (res.result.has_more) {
      const cont = await dbx.filesListFolderContinue({ cursor: res.result.cursor });
      for (const entry of cont.result.entries) {
        if (entry['.tag'] === 'folder' && entry.name === '_llm') {
          if (entry.path_lower) llmPaths.push(entry.path_lower);
        }
      }
      res = { ...res, result: { ...cont.result } };
    }
  } catch (e: unknown) {
    console.error(`dropbox-llm-collector: recursive scan of ${rootPath} failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  return llmPaths;
}
