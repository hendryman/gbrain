/**
 * Granola collector preferences loader (v0.41.5+).
 *
 * Reads `~/.gbrain/integrations/granola/preferences.yaml`. Currently
 * supports one section:
 *
 *   exclude_from_project_scaffold:
 *     - "Folder Name 1"
 *     - "Folder Name 2"
 *
 * On first run (file missing), writes a default file with header
 * comments + "Write Email" excluded, then returns the parsed default.
 *
 * Hand-rolled parser: the granola package has no js-yaml dependency, and
 * the shape is simple enough that a focused parser beats adding a
 * runtime dep. Tolerates `#` comments + quoted-string list entries.
 *
 * Throws `GranolaPreferencesError` on shape violations (non-array, non-
 * string entries, malformed file). Errors surface at collector startup
 * so misconfiguration fails loud, not silently.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface GranolaPreferences {
  /** Set of granola folder names (case-sensitive, exact match) that should
   *  NOT trigger an auto-scaffolded `projects/<slug>.md` page. Meetings from
   *  these folders still land in `~/brain/meetings/`, but without a `project:`
   *  frontmatter field. */
  exclude_from_project_scaffold: Set<string>;
}

export type GranolaPreferencesErrorCode =
  | 'parse_error'
  | 'invalid_exclude_shape'
  | 'invalid_entry';

export class GranolaPreferencesError extends Error {
  constructor(
    message: string,
    public code: GranolaPreferencesErrorCode,
  ) {
    super(message);
    this.name = 'GranolaPreferencesError';
  }
}

const DEFAULT_PREFERENCES_BODY = `# Granola collector preferences (v0.41.5+).
#
# The collector auto-scaffolds a project page at ~/brain/projects/<slug>.md
# for every NEW granola folder it sees. The slug is the folder name lowercased
# with non-alphanumeric chars replaced by \`-\` (same convention as dropbox-llm).
#
# Books, talks, seminars, research projects, films — all "projects" by gbrain's
# definition (a project is anything you work on). The only folders that should
# be EXCLUDED from auto-scaffolding are folders that aren't really "things you
# work on" — utility folders, drafts, scratch buckets.
#
# To exclude a folder, list its EXACT granola name (case-sensitive, exactly as
# it appears in the granola UI) under \`exclude_from_project_scaffold\`. Meetings
# from excluded folders still land in ~/brain/meetings/, but without a
# \`project:\` frontmatter field and without auto-creating a project page.

exclude_from_project_scaffold:
  # The Write Email folder is the user's email drafting workspace. Meetings
  # filed there should remain searchable as meetings but shouldn't get a
  # corresponding projects/write-email.md scaffold.
  - "Write Email"
`;

/**
 * Load preferences from `<stateDir>/preferences.yaml`. If the file is missing,
 * write the default and return it.
 *
 * @param stateDir e.g. ~/.gbrain/integrations/granola/
 */
export function loadPreferences(stateDir: string): GranolaPreferences {
  const path = join(stateDir, 'preferences.yaml');

  if (!existsSync(path)) {
    writeDefaultPreferences(path);
    return parsePreferences(DEFAULT_PREFERENCES_BODY);
  }

  const content = readFileSync(path, 'utf-8');
  return parsePreferences(content);
}

function writeDefaultPreferences(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    // best-effort
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, DEFAULT_PREFERENCES_BODY, { encoding: 'utf-8' });
  renameSync(tmp, path);
}

/**
 * Pure parser — exported for tests. Tolerates comments, blank lines, and
 * quoted-string list entries. Strict on the `exclude_from_project_scaffold`
 * shape (must be a list of strings).
 */
export function parsePreferences(content: string): GranolaPreferences {
  const exclude = new Set<string>();

  const lines = content.split('\n');
  let inExcludeList = false;

  for (const rawLine of lines) {
    // Strip trailing comments + whitespace.
    let line = rawLine;
    const hashIdx = findUnquotedHash(line);
    if (hashIdx >= 0) line = line.slice(0, hashIdx);
    line = line.replace(/\s+$/, '');
    if (line.length === 0) continue;

    // Top-level key (no leading whitespace).
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      const rest = line.slice(colon + 1).trim();
      if (key === 'exclude_from_project_scaffold') {
        inExcludeList = true;
        if (rest === '[]') {
          // Inline empty list; nothing more to read.
          inExcludeList = false;
        } else if (rest.length > 0 && rest !== '|') {
          // Unsupported inline value (we only handle block-list form).
          throw new GranolaPreferencesError(
            `exclude_from_project_scaffold expects a list, got inline value: ${JSON.stringify(rest)}`,
            'invalid_exclude_shape',
          );
        }
      } else {
        inExcludeList = false;
      }
      continue;
    }

    if (!inExcludeList) continue;

    // Indented list entry.
    const indented = line.replace(/^\s+/, '');
    if (!indented.startsWith('-')) {
      // Indented non-list line under exclude → shape violation.
      throw new GranolaPreferencesError(
        `exclude_from_project_scaffold expects list entries starting with "-", got: ${JSON.stringify(indented)}`,
        'invalid_exclude_shape',
      );
    }
    const entry = indented.slice(1).trim().replace(/^["']|["']$/g, '');
    if (entry.length === 0) {
      throw new GranolaPreferencesError(
        `exclude_from_project_scaffold contains an empty list entry`,
        'invalid_entry',
      );
    }
    exclude.add(entry);
  }

  return { exclude_from_project_scaffold: exclude };
}

/** Find the position of an UNQUOTED `#` (line comment marker). Returns -1
 *  when no comment marker is present outside quoted strings. */
function findUnquotedHash(line: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      // `#` is a comment only when preceded by whitespace OR is the first char.
      if (i === 0 || /\s/.test(line[i - 1])) return i;
    }
  }
  return -1;
}
