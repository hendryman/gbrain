/**
 * v0.41.5 scaffold-drift guard.
 *
 * Both the dropbox-llm collector and the granola collector live in their
 * own npm packages with their own tsconfig.json and dist/. They can't
 * import a shared module from gbrain core without bringing the gbrain
 * source tree into their compile graph. The pragmatic alternative is
 * VERBATIM COPY of the `slugify` function between the two — combined
 * with this drift guard that compares the function-body hashes.
 *
 * If you edit `slugify` in one collector and not the other, this test
 * fails loud and tells you to sync the change. Until gbrain grows a
 * shared-helper package, this duplication-with-guard is the least-bad
 * option.
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';

const DROPBOX_SCAFFOLD = join(
  process.cwd(),
  'src/integrations/dropbox-llm-collector/src/scaffold.ts',
);
const GRANOLA_SCAFFOLD = join(
  process.cwd(),
  'src/integrations/granola-collector/src/scaffold.ts',
);

/** Extract the slugify function source from a scaffold.ts file. Brittle but
 *  predictable — the function declaration shape is stable. */
function extractSlugifyBody(content: string): string {
  const match = content.match(/export function slugify\(s: string\): string \{[\s\S]*?\n\}/);
  if (!match) throw new Error('Could not find slugify function');
  return match[0];
}

describe('scaffold-drift guard', () => {
  test('slugify function is byte-identical between dropbox-llm + granola collectors', () => {
    const dropbox = readFileSync(DROPBOX_SCAFFOLD, 'utf-8');
    const granola = readFileSync(GRANOLA_SCAFFOLD, 'utf-8');
    const dropboxSlugify = extractSlugifyBody(dropbox);
    const granolaSlugify = extractSlugifyBody(granola);
    const dropboxHash = createHash('sha256').update(dropboxSlugify).digest('hex');
    const granolaHash = createHash('sha256').update(granolaSlugify).digest('hex');
    if (dropboxHash !== granolaHash) {
      throw new Error(
        'slugify has drifted between collectors. ' +
          'Sync src/integrations/{dropbox-llm,granola}-collector/src/scaffold.ts:slugify.\n\n' +
          `dropbox-llm:\n${dropboxSlugify}\n\ngranola:\n${granolaSlugify}\n`,
      );
    }
    expect(dropboxHash).toBe(granolaHash);
  });
});
