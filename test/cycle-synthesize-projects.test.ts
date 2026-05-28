/**
 * Tests for src/core/cycle/synthesize-projects.ts.
 *
 * Pure-helper coverage — DB + LLM are stubbed via the `_exec`/`chatFn`
 * style injection used elsewhere in gbrain. Walks every load-bearing
 * contract:
 *
 *   - Scaffold-detection SQL predicate (compiled_truth LIKE '%_to fill_%',
 *     synthesized_at IS NULL, deleted_at IS NULL, type='project' OR
 *     slug LIKE 'projects/%').
 *   - `readSourceCompanions` reads & sorts `.md` files under sources/_md/.
 *   - `buildSynthesisUserMessage` includes the scaffold body + every companion.
 *   - `parseSynthesisOutput` validates: required fields, slug regex,
 *     entity type enum, code-fence stripping, too-short body.
 *   - `mergeFrontmatter` — original wins on conflict; tags is unioned;
 *     synthesized_at is always stamped.
 *   - `buildMergedPageContent` — preserves the original `## Sources`
 *     section and emits valid frontmatter + body shape.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  findScaffoldsNeedingSynthesis,
  readSourceCompanions,
  buildSynthesisUserMessage,
  parseSynthesisOutput,
  mergeFrontmatter,
  buildMergedPageContent,
  type ScaffoldRow,
} from '../src/core/cycle/synthesize-projects.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

// Helper: insert a project page directly into the DB.
async function insertProjectPage(opts: {
  slug: string;
  compiled_truth: string;
  frontmatter?: Record<string, unknown>;
  type?: string;
  deleted_at?: Date | null;
}): Promise<void> {
  const fm = JSON.stringify(opts.frontmatter ?? {});
  const type = opts.type ?? 'project';
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at)
     VALUES ('default', $1, $2, $3, $4, $5::jsonb, $6)`,
    [opts.slug, type, opts.slug, opts.compiled_truth, fm, opts.deleted_at ?? null],
  );
}

describe('findScaffoldsNeedingSynthesis', () => {
  test('finds a project page with `_to fill_` and no synthesized_at', async () => {
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\n## Status\n- **What:** _to fill_\n',
      frontmatter: { type: 'project', collector: 'dropbox-llm' },
    });
    const rows = await findScaffoldsNeedingSynthesis(engine, {});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.slug).toBe('projects/foo');
  });

  test('skips a page without `_to fill_`', async () => {
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\nFull synthesis already complete.\n',
      frontmatter: { type: 'project' },
    });
    expect(await findScaffoldsNeedingSynthesis(engine, {})).toHaveLength(0);
  });

  test('skips when synthesized_at is set (unless force)', async () => {
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\n_to fill_\n',
      frontmatter: { type: 'project', synthesized_at: '2026-05-27T08:00:00.000Z' },
    });
    expect(await findScaffoldsNeedingSynthesis(engine, {})).toHaveLength(0);
    // force bypasses the synthesized_at gate
    expect(await findScaffoldsNeedingSynthesis(engine, { force: true })).toHaveLength(1);
  });

  test('skips soft-deleted pages', async () => {
    await insertProjectPage({
      slug: 'projects/dead',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'project' },
      deleted_at: new Date(),
    });
    expect(await findScaffoldsNeedingSynthesis(engine, {})).toHaveLength(0);
  });

  test('matches by slug-prefix even when type is wrong', async () => {
    // E.g. a project page where the user inferred type incorrectly.
    await insertProjectPage({
      slug: 'projects/oddly-typed',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'note' },
      type: 'note',
    });
    expect(await findScaffoldsNeedingSynthesis(engine, {})).toHaveLength(1);
  });

  test('NEVER matches a non-projects/ slug even with _to fill_', async () => {
    // Defense against a user accidentally putting _to fill_ in random
    // notes / templates. The phase only touches projects/*.
    await insertProjectPage({
      slug: 'templates/project',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'note' },
      type: 'note',
    });
    expect(await findScaffoldsNeedingSynthesis(engine, {})).toHaveLength(0);
  });

  test('onlySlug targets a single scaffold', async () => {
    await insertProjectPage({
      slug: 'projects/a',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'project' },
    });
    await insertProjectPage({
      slug: 'projects/b',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'project' },
    });
    const rows = await findScaffoldsNeedingSynthesis(engine, { onlySlug: 'projects/b' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.slug).toBe('projects/b');
  });

  test('extracts sources_dir from frontmatter when present', async () => {
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '_to fill_',
      frontmatter: { type: 'project', sources_dir: 'sources/foo/' },
    });
    const rows = await findScaffoldsNeedingSynthesis(engine, {});
    expect(rows[0]!.sources_dir).toBe('sources/foo/');
  });

  test('limit caps result count', async () => {
    for (const slug of ['projects/a', 'projects/b', 'projects/c']) {
      await insertProjectPage({
        slug,
        compiled_truth: '_to fill_',
        frontmatter: { type: 'project' },
      });
    }
    const rows = await findScaffoldsNeedingSynthesis(engine, { limit: 2 });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.slug)).toEqual(['projects/a', 'projects/b']);
  });
});

describe('readSourceCompanions', () => {
  let workdir: string;
  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'synth-companions-'));
  });

  test('reads every .md file in sources/<slug>/_md/ sorted by name', () => {
    mkdirSync(join(workdir, 'sources', 'foo', '_md'), { recursive: true });
    writeFileSync(join(workdir, 'sources', 'foo', '_md', 'b.md'), 'B body');
    writeFileSync(join(workdir, 'sources', 'foo', '_md', 'a.md'), 'A body');
    const cmps = readSourceCompanions(workdir, 'sources/foo/');
    expect(cmps.map((c) => c.name)).toEqual(['a.md', 'b.md']);
    expect(cmps[0]!.text).toBe('A body');
    rmSync(workdir, { recursive: true, force: true });
  });

  test('returns empty when sources_dir is null', () => {
    expect(readSourceCompanions(workdir, null)).toEqual([]);
    rmSync(workdir, { recursive: true, force: true });
  });

  test('returns empty when _md/ dir does not exist', () => {
    mkdirSync(join(workdir, 'sources', 'foo'), { recursive: true });
    expect(readSourceCompanions(workdir, 'sources/foo/')).toEqual([]);
    rmSync(workdir, { recursive: true, force: true });
  });

  test('skips non-.md files', () => {
    mkdirSync(join(workdir, 'sources', 'foo', '_md'), { recursive: true });
    writeFileSync(join(workdir, 'sources', 'foo', '_md', 'a.md'), 'A');
    writeFileSync(join(workdir, 'sources', 'foo', '_md', 'foo.txt'), 'not md');
    const cmps = readSourceCompanions(workdir, 'sources/foo/');
    expect(cmps).toHaveLength(1);
    expect(cmps[0]!.name).toBe('a.md');
    rmSync(workdir, { recursive: true, force: true });
  });
});

describe('buildSynthesisUserMessage', () => {
  test('includes scaffold body + every companion', () => {
    const scaffold: ScaffoldRow = {
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\n## Status\n- **What:** _to fill_\n',
      timeline: '',
      frontmatter: {},
      source_path: null,
      sources_dir: 'sources/foo/',
    };
    const cmps = [
      { name: 'a.md', text: '# A\n\nA body' },
      { name: 'b.md', text: '# B\n\nB body' },
    ];
    const msg = buildSynthesisUserMessage(scaffold, cmps);
    expect(msg).toContain('projects/foo');
    expect(msg).toContain('## Status');
    expect(msg).toContain('=== a.md ===');
    expect(msg).toContain('=== b.md ===');
    expect(msg).toContain('A body');
    expect(msg).toContain('B body');
  });
});

describe('parseSynthesisOutput', () => {
  const validOutput = {
    body: '# Foo\n\n## Status\n- **What:** clear synthesis content with enough length\n',
    entity_stubs: [
      {
        slug: 'people/jokeit-hennric',
        type: 'person',
        title: 'Hennric Jokeit',
        aliases: ['Prof. Dr. Hennric Jokeit'],
        why_in_sources: 'Case giver for neurorehabilitation use case',
      },
    ],
  };

  test('accepts a valid JSON object', () => {
    const parsed = parseSynthesisOutput(JSON.stringify(validOutput));
    expect(parsed.body.length).toBeGreaterThanOrEqual(50);
    expect(parsed.entity_stubs).toHaveLength(1);
    expect(parsed.entity_stubs[0]!.slug).toBe('people/jokeit-hennric');
  });

  test('strips ```json code-fence wrapping', () => {
    const wrapped = '```json\n' + JSON.stringify(validOutput) + '\n```';
    const parsed = parseSynthesisOutput(wrapped);
    expect(parsed.entity_stubs).toHaveLength(1);
  });

  test('strips bare ``` code-fence wrapping', () => {
    const wrapped = '```\n' + JSON.stringify(validOutput) + '\n```';
    const parsed = parseSynthesisOutput(wrapped);
    expect(parsed.entity_stubs).toHaveLength(1);
  });

  test('rejects non-JSON text', () => {
    expect(() => parseSynthesisOutput('this is not json')).toThrow();
  });

  test('rejects JSON array (must be object)', () => {
    expect(() => parseSynthesisOutput('[]')).toThrow();
  });

  test('rejects too-short body (<50 chars)', () => {
    expect(() =>
      parseSynthesisOutput(JSON.stringify({ ...validOutput, body: 'short' })),
    ).toThrow(/too-short/);
  });

  test('rejects missing entity_stubs array', () => {
    expect(() =>
      parseSynthesisOutput(JSON.stringify({ body: validOutput.body })),
    ).toThrow();
  });

  test('rejects malformed slug (uppercase)', () => {
    expect(() =>
      parseSynthesisOutput(
        JSON.stringify({
          ...validOutput,
          entity_stubs: [{ ...validOutput.entity_stubs[0], slug: 'people/Jokeit-Hennric' }],
        }),
      ),
    ).toThrow();
  });

  test('rejects malformed slug (no prefix)', () => {
    expect(() =>
      parseSynthesisOutput(
        JSON.stringify({
          ...validOutput,
          entity_stubs: [{ ...validOutput.entity_stubs[0], slug: 'jokeit-hennric' }],
        }),
      ),
    ).toThrow();
  });

  test('rejects path-traversal in slug', () => {
    expect(() =>
      parseSynthesisOutput(
        JSON.stringify({
          ...validOutput,
          entity_stubs: [{ ...validOutput.entity_stubs[0], slug: 'people/../../etc/passwd' }],
        }),
      ),
    ).toThrow();
  });

  test('rejects bad type enum', () => {
    expect(() =>
      parseSynthesisOutput(
        JSON.stringify({
          ...validOutput,
          entity_stubs: [{ ...validOutput.entity_stubs[0], type: 'animal' }],
        }),
      ),
    ).toThrow();
  });

  test('truncates why_in_sources to 200 chars', () => {
    const long = 'x'.repeat(500);
    const parsed = parseSynthesisOutput(
      JSON.stringify({
        ...validOutput,
        entity_stubs: [{ ...validOutput.entity_stubs[0], why_in_sources: long }],
      }),
    );
    expect(parsed.entity_stubs[0]!.why_in_sources.length).toBe(200);
  });

  test('accepts additional_frontmatter as an object', () => {
    const parsed = parseSynthesisOutput(
      JSON.stringify({
        ...validOutput,
        additional_frontmatter: { program: 'Innosuisse Booster', tags: ['ai'] },
      }),
    );
    expect(parsed.additional_frontmatter).toEqual({
      program: 'Innosuisse Booster',
      tags: ['ai'],
    });
  });

  test('rejects additional_frontmatter as an array', () => {
    expect(() =>
      parseSynthesisOutput(
        JSON.stringify({ ...validOutput, additional_frontmatter: ['bad'] }),
      ),
    ).toThrow();
  });
});

describe('mergeFrontmatter', () => {
  const fixedNow = () => new Date('2026-05-28T10:00:00.000Z');

  test('always stamps synthesized_at', () => {
    const merged = mergeFrontmatter({}, undefined, fixedNow);
    expect(merged.synthesized_at).toBe('2026-05-28T10:00:00.000Z');
  });

  test('original wins on key conflict', () => {
    const merged = mergeFrontmatter({ status: 'active' }, { status: 'graduated' }, fixedNow);
    expect(merged.status).toBe('active');
  });

  test('adds augment keys when original is silent', () => {
    const merged = mergeFrontmatter({}, { program: 'Booster' }, fixedNow);
    expect(merged.program).toBe('Booster');
  });

  test('unions tags + dedupes + sorts', () => {
    const merged = mergeFrontmatter(
      { tags: ['z', 'a'] },
      { tags: ['a', 'b'] },
      fixedNow,
    );
    expect(merged.tags).toEqual(['a', 'b', 'z']);
  });

  test('handles missing original.tags', () => {
    const merged = mergeFrontmatter({}, { tags: ['new'] }, fixedNow);
    expect(merged.tags).toEqual(['new']);
  });

  test('handles missing augment.tags', () => {
    const merged = mergeFrontmatter({ tags: ['kept'] }, {}, fixedNow);
    expect(merged.tags).toEqual(['kept']);
  });

  test('no augment is fine', () => {
    const merged = mergeFrontmatter({ a: 1 }, undefined, fixedNow);
    expect(merged.a).toBe(1);
    expect(merged.synthesized_at).toBeDefined();
  });
});

// ─── v0.41.5 postmortem fix #7: orchestrator integration tests ─────

describe('runSynthesizeProjectsCore — pre-flight chat-key check', () => {
  test('returns scanned=0 + skipped phase note when chat provider unavailable', async () => {
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\n## Status\n- **What:** _to fill_\n## Sources\n- [a.pdf](a.pdf)',
      frontmatter: { type: 'project', sources_dir: 'sources/foo/' },
    });
    const { runSynthesizeProjectsCore } = await import('../src/core/cycle/synthesize-projects.ts');
    const { totals, perScaffold } = await runSynthesizeProjectsCore(engine, {
      brainDir: '/tmp/no-such-brain',
      model: 'anthropic:claude-sonnet-4-6',
      _isAvailableFn: () => false, // simulate no chat key
    });
    expect(totals.scanned).toBe(0);
    expect(totals.synthesized).toBe(0);
    expect(perScaffold).toHaveLength(1);
    expect(perScaffold[0]!.slug).toBe('<phase>');
    expect(perScaffold[0]!.status).toBe('skipped');
    expect(perScaffold[0]!.reason).toContain('ANTHROPIC_API_KEY');
  });

  test('proceeds when isAvailable returns true', async () => {
    // No scaffold inserted → scanned=0 + zero per-scaffold results.
    const { runSynthesizeProjectsCore } = await import('../src/core/cycle/synthesize-projects.ts');
    const { totals, perScaffold } = await runSynthesizeProjectsCore(engine, {
      brainDir: '/tmp/no-such-brain',
      model: 'anthropic:claude-sonnet-4-6',
      _isAvailableFn: () => true,
    });
    expect(totals.scanned).toBe(0);
    expect(perScaffold).toHaveLength(0);
  });
});

describe('runSynthesizeProjectsCore — happy path with stubbed gateway', () => {
  test('synthesizes a scaffold + writes 1 stub + deduplicates 1 existing entity', async () => {
    // Seed a scaffold + an existing person page (Jokeit) so dedup fires.
    const tmpBrain = mkdtempSync(join(tmpdir(), 'synth-integration-'));
    mkdirSync(join(tmpBrain, 'sources', 'foo', '_md'), { recursive: true });
    writeFileSync(
      join(tmpBrain, 'sources', 'foo', '_md', 'a.md'),
      '# Source A\nThis project involves Hennric Jokeit and Sascha Schneider.',
    );
    await insertProjectPage({
      slug: 'projects/foo',
      compiled_truth: '# Foo\n\n## Status\n- **What:** _to fill_\n\n## Sources\n- [a.pdf](../sources/foo/a.pdf)',
      frontmatter: { type: 'project', sources_dir: 'sources/foo/', title: 'foo' },
    });
    // Seed Jokeit as an existing canonical so resolveEntitySlug catches the dupe.
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES ('default', 'people/jokeit-hennric', 'person', 'Hennric Jokeit', '# Hennric Jokeit', '{}'::jsonb)`,
      [],
    );

    const fakeChat = async () => ({
      text: JSON.stringify({
        body: '# Foo Synthesized\n\n## Status\n- **What:** real synthesis content with enough text to clear the floor.\n- **Why now:** test pretext\n- **Next:** ship the wave\n',
        additional_frontmatter: { title: 'Foo: A Real Project', program: 'Test Program' },
        entity_stubs: [
          { slug: 'people/jokeit-hennric', type: 'person', title: 'Hennric Jokeit', why_in_sources: 'Lead investigator' },
          { slug: 'people/schneider-sascha', type: 'person', title: 'Sascha Schneider', why_in_sources: 'Co-investigator' },
        ],
      }),
      blocks: [],
      stopReason: 'end' as const,
      usage: { input_tokens: 500, output_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6',
      providerId: 'anthropic',
      providerMetadata: undefined,
    });

    // Resolver returns existing for Jokeit; null for Schneider (new stub).
    const fakeResolver = async (_engine: unknown, _sourceId: string, name: string) =>
      name === 'Hennric Jokeit' ? 'people/jokeit-hennric' : null;

    const { runSynthesizeProjectsCore } = await import('../src/core/cycle/synthesize-projects.ts');
    const { totals, perScaffold } = await runSynthesizeProjectsCore(engine, {
      brainDir: tmpBrain,
      model: 'anthropic:claude-sonnet-4-6',
      _isAvailableFn: () => true,
      _gatewayChatFn: fakeChat as never,
      _resolveEntitySlugFn: fakeResolver as never,
    });

    expect(totals.scanned).toBe(1);
    expect(totals.synthesized).toBe(1);
    expect(totals.failed).toBe(0);
    expect(totals.stubs_created).toBe(1); // Schneider
    expect(totals.stubs_deduped).toBe(1); // Jokeit
    expect(perScaffold[0]!.status).toBe('synthesized');
    expect(perScaffold[0]!.stubs_written).toEqual(['people/schneider-sascha']);
    expect(perScaffold[0]!.stubs_deduped).toEqual(['people/jokeit-hennric']);

    // Verify the page got rewritten in the DB with the synthesized body + synthesized_at.
    const rows = await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown>; title: string }>(
      `SELECT compiled_truth, frontmatter, title FROM pages WHERE slug = $1 LIMIT 1`,
      ['projects/foo'],
    );
    expect(rows[0]!.compiled_truth).toContain('real synthesis content');
    expect(rows[0]!.frontmatter.synthesized_at).toBeDefined();
    // Title upgrade: scaffold had `title: foo` (lowercase placeholder); LLM proposed
    // `title: Foo: A Real Project`; merge should accept the LLM version.
    // After parse: the page's title COLUMN (which markdown.ts populates from
    // frontmatter.title) should reflect the upgrade.
    expect(rows[0]!.title).toBe('Foo: A Real Project');

    rmSync(tmpBrain, { recursive: true, force: true });
  });
});

describe('runSynthesizeProjectsCore — budget cap exceeded mid-run', () => {
  test('stops processing once cumulative cost exceeds maxUsd', async () => {
    const tmpBrain = mkdtempSync(join(tmpdir(), 'synth-budget-'));
    // 3 scaffolds, each with sources.
    for (const slug of ['a', 'b', 'c']) {
      mkdirSync(join(tmpBrain, 'sources', slug, '_md'), { recursive: true });
      writeFileSync(join(tmpBrain, 'sources', slug, '_md', 'src.md'), `# Source\nContent for ${slug}.`);
      await insertProjectPage({
        slug: `projects/${slug}`,
        compiled_truth: `# ${slug}\n\n## Status\n- **What:** _to fill_\n\n## Sources\n- src`,
        frontmatter: { type: 'project', sources_dir: `sources/${slug}/`, title: slug },
      });
    }

    // Each call uses 10000 input × $3/M + 1000 output × $15/M = $0.045/scaffold.
    // maxUsd=0.04 means scaffold A succeeds (cumulative=0 < 0.04 at entry, ends
    // at 0.045 after), scaffold B sees 0.045 >= 0.04 BEFORE processing and gets
    // skipped, scaffold C also skipped.
    const fakeChat = async () => ({
      text: JSON.stringify({
        body: '# Done\n\n## Status\n- **What:** synthesized body content with sufficient length.\n- **Why now:** test\n- **Next:** verify',
        entity_stubs: [],
      }),
      blocks: [],
      stopReason: 'end' as const,
      usage: { input_tokens: 10000, output_tokens: 1000, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6',
      providerId: 'anthropic',
      providerMetadata: undefined,
    });

    const { runSynthesizeProjectsCore } = await import('../src/core/cycle/synthesize-projects.ts');
    const { totals, perScaffold } = await runSynthesizeProjectsCore(engine, {
      brainDir: tmpBrain,
      model: 'anthropic:claude-sonnet-4-6',
      maxUsd: 0.04,
      _isAvailableFn: () => true,
      _gatewayChatFn: fakeChat as never,
      _resolveEntitySlugFn: (async () => null) as never,
    });

    expect(totals.scanned).toBe(3);
    expect(totals.synthesized).toBe(1);
    expect(totals.skipped).toBe(2);
    expect(totals.budget_exceeded).toBe(true);

    // First scaffold (alphabetical) was synthesized; remaining marked skipped with budget reason.
    const aResult = perScaffold.find((r) => r.slug === 'projects/a');
    const bResult = perScaffold.find((r) => r.slug === 'projects/b');
    expect(aResult?.status).toBe('synthesized');
    expect(bResult?.status).toBe('skipped');
    expect(bResult?.reason).toContain('budget');

    rmSync(tmpBrain, { recursive: true, force: true });
  });
});

describe('buildMergedPageContent', () => {
  test('preserves the original ## Sources section', () => {
    const original = `# Old
## Status
- **What:** _to fill_
## Sources
- [a.pdf](../sources/foo/a.pdf)
- [b.pdf](../sources/foo/b.pdf)
`;
    const newBody = `# New\n\n## Status\n- **What:** synthesized content here.\n`;
    const fm = { type: 'project', synthesized_at: '2026-05-28T10:00:00.000Z' };
    const merged = buildMergedPageContent(fm, newBody, original);

    expect(merged).toContain('type: project');
    expect(merged).toContain('synthesized_at:');
    expect(merged).toContain('synthesized content here.');
    expect(merged).toContain('## Sources');
    expect(merged).toContain('- [a.pdf]');
  });

  test('handles scaffold with no Sources section', () => {
    const merged = buildMergedPageContent(
      { type: 'project' },
      '# New body that is long enough\n',
      '# Old\n\n_to fill_\n',
    );
    expect(merged).not.toContain('## Sources');
    expect(merged).toContain('type: project');
  });

  test('strips leading --- from body if LLM accidentally emits frontmatter', () => {
    const merged = buildMergedPageContent(
      { type: 'project' },
      `---\ntype: project\n---\n\n# Title\n\n## Status\n- **What:** foo`,
      '# Old\n',
    );
    // The frontmatter that ends up in the output is the one the orchestrator
    // built (with synthesized_at), NOT the one the LLM tried to emit. The
    // LLM's stray frontmatter should be stripped from the body.
    const frontmatterCount = merged.match(/^---/gm)?.length ?? 0;
    expect(frontmatterCount).toBe(2); // exactly one opening + closing pair
  });
});
