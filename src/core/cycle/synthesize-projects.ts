/**
 * cycle/synthesize-projects.ts — v0.41.4.0 project-scaffold synthesis.
 *
 * v0.41.3.0 shipped: dropbox-llm collector writes a stub `projects/<slug>.md`
 * with empty `_to fill_` placeholders + the `convert_binaries` cycle phase
 * extracts source PDFs/DOCX/XLSX into `sources/<slug>/_md/<file>.md`. The
 * brain is now searchable but the project pages are still bare scaffolds.
 *
 * This phase closes the gap. For every scaffold whose body still contains
 * `_to fill_` placeholders AND whose frontmatter has no `synthesized_at`
 * field, it reads the source companions and calls Sonnet to synthesize:
 *   - A complete project-page body (Status/What/Why-now/Next + free-form sections).
 *   - A list of named-entity stubs for people + companies mentioned by name.
 *
 * IRON-RULE invariants:
 *   1. User edits NEVER get overwritten. The scaffold-detection predicate
 *      (`_to fill_` AND no `synthesized_at`) means any user mutation of the
 *      placeholders OR the frontmatter immediately disqualifies the page.
 *      No additional content-hash check is needed.
 *   2. Re-runs are no-ops via `synthesized_at` frontmatter stamp.
 *   3. Entity stubs go through `resolveEntitySlug` first so a fuzzy-match on
 *      an existing canonical (people/jokeit-hennric already exists) does NOT
 *      create a duplicate. Stubs are written ONLY when no canonical resolves.
 *   4. Trust boundary: the gateway.chat() call runs as a trusted local
 *      caller. Writes go through importFromContent with `sourceId='default'`.
 *      No remote MCP path involved — this is autopilot orchestration only.
 *   5. Cost-bounded: each scaffold's input + output tokens are tracked; the
 *      orchestrator stops when projected total exceeds `maxUsd`.
 *
 * Idempotency contract diagram:
 *
 *   scaffold exists → has `_to fill_` → no synthesized_at  →  SYNTHESIZE
 *   scaffold exists → has `_to fill_` → has synthesized_at →  SKIP (already)
 *   scaffold exists → no `_to fill_`  → (any)              →  SKIP (user edited)
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import type { BrainEngine } from '../engine.ts';
import { importFromContent } from '../import-file.ts';
import { chat as gatewayChat, isAvailable as gatewayIsAvailable, type ChatResult } from '../ai/gateway.ts';
import { resolveModel } from '../model-config.ts';
import { resolveEntitySlug } from '../entities/resolve.ts';

/** Slug+content row pulled from DB for a project scaffold candidate. */
export interface ScaffoldRow {
  slug: string;
  compiled_truth: string;
  timeline: string;
  frontmatter: Record<string, unknown>;
  source_path: string | null;
  /** Repo-relative path to the source-cache dir (from scaffold frontmatter, e.g. `sources/2026-innosuisse-booster/`). */
  sources_dir: string | null;
}

/** Per-stub directive returned by Sonnet for entity-stub creation. */
export interface EntityStubDirective {
  slug: string;                    // proposed slug, e.g. "people/jokeit-hennric"
  type: 'person' | 'company';
  title: string;                   // display name
  aliases?: string[];
  why_in_sources: string;          // <= 200 chars, derived from source text
}

/** Structured output Sonnet must return. */
export interface SynthesisOutput {
  /** New body text — markdown WITHOUT the frontmatter delimiters. The orchestrator
   * merges with the original frontmatter and stamps `synthesized_at`. */
  body: string;
  /** Optional frontmatter augmentations (e.g. `program`, `applicant_org`).
   * Original keys win on conflict; `tags` is unioned. */
  additional_frontmatter?: Record<string, unknown>;
  /** Named entities to stub. Each goes through `resolveEntitySlug` to dedupe. */
  entity_stubs: EntityStubDirective[];
}

export interface SynthesisResultPerScaffold {
  slug: string;
  status: 'synthesized' | 'skipped' | 'failed';
  reason?: string;                     // for skipped/failed
  /** Slugs of entity stubs actually written (post-dedupe). */
  stubs_written?: string[];
  /** Slugs that resolved to an existing canonical (no stub created). */
  stubs_deduped?: string[];
  /** Token usage + estimated cost for this scaffold (when status='synthesized'). */
  usage?: { input_tokens: number; output_tokens: number; estimated_cost_usd: number };
}

export interface SynthesizeProjectsOpts {
  brainDir: string;
  /** Defaults to false. When true, no DB writes, no file writes. */
  dryRun?: boolean;
  /** Cost cap across the entire phase. Default 5.00 USD. */
  maxUsd?: number;
  /** Process at most this many scaffolds. Default unlimited. */
  limit?: number;
  /** Force synthesis even when `synthesized_at` is already set. CLI only. */
  force?: boolean;
  /** Target a single scaffold by slug. When set, ignores the global query. */
  onlySlug?: string;
  /** Override the chat model. Defaults to `resolveModel({tier:'reasoning'})`. */
  model?: string;
  /**
   * Test seams. Production callers don't pass these. v0.41.5 (postmortem fix #7)
   * — exposed so test/cycle-synthesize-projects.test.ts can drive the
   * orchestrator end-to-end without touching the real gateway or real engine
   * config. @internal
   */
  _gatewayChatFn?: typeof gatewayChat;
  _resolveEntitySlugFn?: typeof resolveEntitySlug;
  _isAvailableFn?: typeof gatewayIsAvailable;
}

export interface SynthesizeProjectsPhaseTotals {
  scanned: number;
  synthesized: number;
  skipped: number;
  failed: number;
  stubs_created: number;
  stubs_deduped: number;
  /** Aggregate token usage across all synthesized scaffolds. */
  input_tokens: number;
  output_tokens: number;
  estimated_cost_usd: number;
  budget_exceeded: boolean;
}

/**
 * Find project scaffolds that need synthesis.
 *
 * Predicate:
 *   - type='project' OR slug starts with 'projects/'
 *   - body contains the literal substring `_to fill_`
 *   - frontmatter.synthesized_at is null/missing (unless `force`)
 *   - deleted_at is null
 *
 * Returns rows sorted by slug for deterministic iteration.
 */
export async function findScaffoldsNeedingSynthesis(
  engine: BrainEngine,
  opts: { force?: boolean; onlySlug?: string; limit?: number },
): Promise<ScaffoldRow[]> {
  const synthesizedClause = opts.force
    ? ``
    : `AND (frontmatter->>'synthesized_at') IS NULL`;
  const slugClause = opts.onlySlug
    ? `AND slug = $1`
    : `AND (type = 'project' OR slug LIKE 'projects/%')`;
  const args = opts.onlySlug ? [opts.onlySlug] : [];
  const limitClause = opts.limit && opts.limit > 0 ? `LIMIT ${Math.floor(opts.limit)}` : '';

  const rows = await engine.executeRaw<{
    slug: string;
    compiled_truth: string;
    timeline: string;
    frontmatter: Record<string, unknown>;
    source_path: string | null;
  }>(
    `
    SELECT slug, compiled_truth, timeline, frontmatter, source_path
    FROM pages
    WHERE deleted_at IS NULL
      ${slugClause}
      AND compiled_truth LIKE '%_to fill_%'
      ${synthesizedClause}
    ORDER BY slug
    ${limitClause}
    `,
    args,
  );

  return rows.map((r) => ({
    slug: r.slug,
    compiled_truth: r.compiled_truth,
    timeline: r.timeline,
    frontmatter: r.frontmatter,
    source_path: r.source_path,
    sources_dir:
      typeof r.frontmatter['sources_dir'] === 'string'
        ? (r.frontmatter['sources_dir'] as string)
        : null,
  }));
}

/**
 * Read every `.md` file under `<brainDir>/<sourcesDir>/_md/`. Returns
 * `{name, text}[]` sorted by name for deterministic prompts. Each text
 * is the FULL markdown body (including the companion's frontmatter,
 * which contains source_path + extracted_at — helpful context).
 *
 * Skips if the dir doesn't exist; returns []. The orchestrator treats
 * missing sources as a fail-soft skip.
 */
export function readSourceCompanions(
  brainDir: string,
  sourcesDir: string | null,
  outputSubdir = '_md',
): { name: string; text: string }[] {
  if (!sourcesDir) return [];
  const dir = join(brainDir, sourcesDir, outputSubdir);
  if (!existsSync(dir)) return [];

  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const entries: { name: string; text: string }[] = [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((n) => n.endsWith('.md'));
  } catch {
    return [];
  }
  for (const fname of files.sort()) {
    try {
      const text = readFileSync(join(dir, fname), 'utf-8');
      entries.push({ name: fname, text });
    } catch {
      // skip read errors per file
    }
  }
  return entries;
}

const SYNTHESIS_SYSTEM_PROMPT = `You are gbrain's project synthesizer. You read source documents attached to a project scaffold and produce a complete project page body plus a list of named entities worth creating stub pages for.

HARD RULES:
1. Use ONLY facts present in the source documents. Do NOT invent partner names, dates, dollar amounts, or affiliations. If unsure, omit.
2. Output MUST be a single valid JSON object matching the schema below. No prose around the JSON.
3. The "body" field is markdown WITHOUT YAML frontmatter delimiters (no leading ---). The orchestrator merges frontmatter separately.
4. The body must include a "## Status" section with "- **What:** ...", "- **Why now:** ...", "- **Next:** ..." bullets, filled with concrete content from the sources.
5. Entity stubs: create at most 10. Use slug shape "people/<lastname>-<firstname>" or "companies/<kebab-case-name>". Only entities NAMED in the source text — never inferred.
6. Entity stub aliases should include the most-formal form found in sources (titles like "Prof. Dr." stay in aliases, not the title field).
7. Do NOT include the "## Sources" section in the body — the orchestrator preserves the scaffold's existing Sources list.

JSON SCHEMA:
{
  "body": string,
  "additional_frontmatter": {
    "title"?: string,
    "program"?: string,
    "applicant_org"?: string,
    "tags"?: string[]
  },
  "entity_stubs": [
    {
      "slug": "people/lastname-firstname" | "companies/name-kebab",
      "type": "person" | "company",
      "title": "Display Name",
      "aliases": [string],
      "why_in_sources": string
    }
  ]
}`;

/** Build the user-side prompt for a single scaffold synthesis call. */
export function buildSynthesisUserMessage(
  scaffold: ScaffoldRow,
  companions: { name: string; text: string }[],
): string {
  const sourceBlocks = companions
    .map((c) => `=== ${c.name} ===\n${c.text}`)
    .join('\n\n');
  return `Project slug: ${scaffold.slug}
Current scaffold body (do NOT preserve placeholders; replace them with synthesized content):
\`\`\`
${scaffold.compiled_truth}
\`\`\`

Source documents (already extracted to markdown by MarkItDown; treat as ground truth):
\`\`\`
${sourceBlocks}
\`\`\`

Synthesize the project page body + identify entity stubs. Return JSON.`;
}

/**
 * Parse + validate Sonnet's JSON response. Strips code-fence wrappers if
 * the model embedded the JSON in a ```json block. Throws on any shape
 * violation (caller catches and marks the scaffold as failed).
 */
export function parseSynthesisOutput(raw: string): SynthesisOutput {
  // Strip optional ```json … ``` fence.
  let text = raw.trim();
  if (text.startsWith('```')) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline > 0) text = text.slice(firstNewline + 1);
    if (text.endsWith('```')) text = text.slice(0, -3);
    text = text.trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`synthesis returned non-JSON: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('synthesis result is not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;

  if (typeof obj['body'] !== 'string' || (obj['body'] as string).length < 50) {
    throw new Error('synthesis missing or too-short `body` (need >=50 chars)');
  }
  // additional_frontmatter is optional but if present must be an object
  const af = obj['additional_frontmatter'];
  let additional_frontmatter: Record<string, unknown> | undefined;
  if (af !== undefined) {
    if (!af || typeof af !== 'object' || Array.isArray(af)) {
      throw new Error('synthesis `additional_frontmatter` must be an object');
    }
    additional_frontmatter = af as Record<string, unknown>;
  }

  const stubs = obj['entity_stubs'];
  if (!Array.isArray(stubs)) {
    throw new Error('synthesis missing `entity_stubs` array');
  }
  const entity_stubs: EntityStubDirective[] = [];
  for (const s of stubs) {
    if (!s || typeof s !== 'object') {
      throw new Error('synthesis entity_stubs contains a non-object element');
    }
    const e = s as Record<string, unknown>;
    if (
      typeof e['slug'] !== 'string' ||
      !/^(people|companies)\/[a-z0-9][a-z0-9-]*$/.test(e['slug'] as string)
    ) {
      throw new Error(`synthesis entity_stub has invalid slug: ${String(e['slug'])}`);
    }
    if (e['type'] !== 'person' && e['type'] !== 'company') {
      throw new Error(`synthesis entity_stub has invalid type: ${String(e['type'])}`);
    }
    if (typeof e['title'] !== 'string' || (e['title'] as string).length === 0) {
      throw new Error('synthesis entity_stub missing title');
    }
    if (typeof e['why_in_sources'] !== 'string') {
      throw new Error('synthesis entity_stub missing why_in_sources');
    }
    let aliases: string[] | undefined;
    if (e['aliases'] !== undefined) {
      if (!Array.isArray(e['aliases'])) {
        throw new Error('synthesis entity_stub aliases must be an array');
      }
      aliases = (e['aliases'] as unknown[]).filter((a): a is string => typeof a === 'string');
    }
    entity_stubs.push({
      slug: e['slug'] as string,
      type: e['type'] as 'person' | 'company',
      title: e['title'] as string,
      ...(aliases ? { aliases } : {}),
      why_in_sources: (e['why_in_sources'] as string).slice(0, 200),
    });
  }

  return {
    body: obj['body'] as string,
    ...(additional_frontmatter ? { additional_frontmatter } : {}),
    entity_stubs,
  };
}

/**
 * Merge the original scaffold frontmatter with Sonnet's `additional_frontmatter`
 * augmentations. Rules:
 *   - Original keys always win on conflict (we trust the collector + user edits).
 *   - `tags` is unioned + deduped.
 *   - `synthesized_at` is stamped to the current ISO timestamp.
 */
export function mergeFrontmatter(
  original: Record<string, unknown>,
  augment: Record<string, unknown> | undefined,
  now: () => Date = () => new Date(),
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...original };
  if (augment) {
    for (const [k, v] of Object.entries(augment)) {
      if (k === 'tags') {
        const existing = Array.isArray(out['tags']) ? (out['tags'] as unknown[]) : [];
        const additions = Array.isArray(v) ? (v as unknown[]) : [];
        const union = new Set<string>();
        for (const t of existing) if (typeof t === 'string') union.add(t);
        for (const t of additions) if (typeof t === 'string') union.add(t);
        out['tags'] = Array.from(union).sort();
        continue;
      }
      // v0.41.5 (postmortem fix #5): special-case `title` upgrade.
      // The collector writes `title: 2026 innosuisse booster` (lowercased
      // folder name) into the scaffold. The LLM proposes a real title like
      // "2026 Innosuisse Booster — RoleplayOS (RAYOS)". Without this branch,
      // the original-wins rule keeps the lowercase placeholder. We detect
      // the placeholder shape — no uppercase letters AND no punctuation
      // other than spaces / hyphens / digits — and let the LLM's title win
      // in that case. User-edited titles (with capitals, em-dashes, etc.)
      // are preserved.
      if (k === 'title' && typeof v === 'string' && typeof out['title'] === 'string') {
        const origTitle = out['title'] as string;
        const looksLikePlaceholder = /^[0-9a-z][a-z0-9 -]*$/.test(origTitle);
        if (looksLikePlaceholder) {
          out['title'] = v;
        }
        continue;
      }
      if (out[k] === undefined) {
        out[k] = v;
      }
    }
  }
  out['synthesized_at'] = now().toISOString();
  return out;
}

/**
 * Reconstruct the page's full markdown text (frontmatter + body + sources tail).
 * Preserves the original `## Sources` section from the scaffold if present —
 * the LLM was told NOT to emit it, but the scaffold's source-link list is
 * authoritative anyway (it was written by the collector).
 */
export function buildMergedPageContent(
  newFrontmatter: Record<string, unknown>,
  newBody: string,
  originalCompiledTruth: string,
): string {
  // Extract the "## Sources" section from the original (if any).
  const sourcesIdx = originalCompiledTruth.indexOf('\n## Sources\n');
  const sourcesSection =
    sourcesIdx >= 0 ? originalCompiledTruth.slice(sourcesIdx).trimEnd() : '';

  // Serialize frontmatter as YAML.
  const yaml = serializeFrontmatter(newFrontmatter);
  // If the LLM emitted its own frontmatter pair despite our instruction
  // not to, strip the WHOLE pair (opening + content + closing) so the
  // final output has exactly one frontmatter block — the orchestrator's.
  let body = newBody.trim();
  const fmPairMatch = body.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  if (fmPairMatch) {
    body = body.slice(fmPairMatch[0].length).trimStart();
  } else if (body.startsWith('---')) {
    // Opening delimiter only; strip it.
    body = body.replace(/^---+\s*\n/, '');
  }

  // v0.41.5 (postmortem fix #4): strip any `## Sources` (and everything after
  // it) from the LLM-emitted body. The prompt says "do not emit ## Sources"
  // but the LLM might slip; if it does, appending the scaffold's canonical
  // Sources section on top would create a duplicate heading. The scaffold's
  // Sources list is authoritative (collector-written), so we always discard
  // the LLM's version.
  const llmSourcesIdx = body.search(/^##\s+Sources\b/m);
  if (llmSourcesIdx >= 0) {
    body = body.slice(0, llmSourcesIdx).trimEnd();
  }

  const sourcesAppendix = sourcesSection ? `\n\n${sourcesSection.trim()}\n` : '\n';
  return `---\n${yaml}---\n\n${body}\n${sourcesAppendix}`;
}

/**
 * Tiny YAML serializer for frontmatter. Mirrors the conservative shape from
 * src/integrations/dropbox-llm-collector/src/scaffold.ts. Skips serialize-
 * tricky values (functions, symbols, undefined). Quotes strings only when
 * needed (contains : or # or starts with a YAML special char).
 */
function serializeFrontmatter(fm: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      lines.push(`${k}: ${yamlScalar(v)}`);
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      lines.push(`${k}: ${String(v)}`);
    } else if (Array.isArray(v)) {
      if (v.length === 0) {
        lines.push(`${k}: []`);
      } else if (v.every((x) => typeof x === 'string')) {
        lines.push(`${k}: [${(v as string[]).map((x) => yamlScalar(x)).join(', ')}]`);
      } else {
        lines.push(`${k}:`);
        for (const x of v) lines.push(`  - ${yamlScalar(String(x))}`);
      }
    }
    // Skip nested objects — the scaffold + augment shapes don't use them.
  }
  return lines.join('\n') + '\n';
}

function yamlScalar(s: string): string {
  if (s.length === 0) return '""';
  // Quote if contains special chars or starts with one.
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s) || /^[-?]/.test(s) || /\s+$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

/** Sonnet 4.6 pricing in USD per million tokens, matched to the v0.31.12 anthropic-pricing table. */
const SONNET_PRICE_PER_M_INPUT = 3;
const SONNET_PRICE_PER_M_OUTPUT = 15;

function estimateCostUsd(usage: ChatResult['usage'], modelStr: string): number {
  // Default Sonnet pricing; refined per-model is a v0.42+ TODO.
  const inputPrice = modelStr.includes('haiku')
    ? 1
    : modelStr.includes('opus')
    ? 5
    : SONNET_PRICE_PER_M_INPUT;
  const outputPrice = modelStr.includes('haiku')
    ? 5
    : modelStr.includes('opus')
    ? 25
    : SONNET_PRICE_PER_M_OUTPUT;
  return (
    (usage.input_tokens * inputPrice) / 1_000_000 +
    (usage.output_tokens * outputPrice) / 1_000_000
  );
}

/**
 * Process one scaffold: call Sonnet, parse, merge frontmatter, write back,
 * create entity stubs. Returns a per-scaffold result.
 *
 * `gatewayChatFn` is injectable for tests (defaults to the real gateway).
 */
export async function synthesizeOneScaffold(
  engine: BrainEngine,
  scaffold: ScaffoldRow,
  opts: {
    brainDir: string;
    dryRun: boolean;
    model: string;
    sourceId?: string;
    gatewayChatFn?: typeof gatewayChat;
    resolveEntitySlugFn?: typeof resolveEntitySlug;
    now?: () => Date;
  },
): Promise<SynthesisResultPerScaffold> {
  const chatFn = opts.gatewayChatFn ?? gatewayChat;
  const resolverFn = opts.resolveEntitySlugFn ?? resolveEntitySlug;
  const now = opts.now ?? (() => new Date());

  const companions = readSourceCompanions(opts.brainDir, scaffold.sources_dir);
  if (companions.length === 0) {
    return {
      slug: scaffold.slug,
      status: 'skipped',
      reason: `no source companions found at ${scaffold.sources_dir ?? '<no sources_dir frontmatter>'}/_md/`,
    };
  }

  const userMessage = buildSynthesisUserMessage(scaffold, companions);

  let chatResult: ChatResult;
  try {
    chatResult = await chatFn({
      model: opts.model,
      system: SYNTHESIS_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMessage }],
      maxTokens: 4096,
    });
  } catch (e) {
    return {
      slug: scaffold.slug,
      status: 'failed',
      reason: `gateway.chat failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  let parsed: SynthesisOutput;
  try {
    parsed = parseSynthesisOutput(chatResult.text);
  } catch (e) {
    return {
      slug: scaffold.slug,
      status: 'failed',
      reason: e instanceof Error ? e.message : String(e),
      usage: {
        input_tokens: chatResult.usage.input_tokens,
        output_tokens: chatResult.usage.output_tokens,
        estimated_cost_usd: estimateCostUsd(chatResult.usage, opts.model),
      },
    };
  }

  const sourceId = opts.sourceId ?? 'default';

  // Write back the project page (unless dry-run).
  const mergedFrontmatter = mergeFrontmatter(scaffold.frontmatter, parsed.additional_frontmatter, now);
  const mergedContent = buildMergedPageContent(mergedFrontmatter, parsed.body, scaffold.compiled_truth);

  if (!opts.dryRun) {
    await importFromContent(engine, scaffold.slug, mergedContent, {
      sourceId,
      // The scaffold's source_path is already on disk; importFromContent
      // re-uses it via the existing pages row.
      ...(scaffold.source_path ? { sourcePath: scaffold.source_path } : {}),
      // v0.41.5: don't embed inline. The cycle's `embed` phase runs later in
      // the same tick and picks up the stale chunks (NULL embedding) we just
      // wrote. This avoids a per-scaffold embed roundtrip during synthesis
      // AND makes integration tests cleaner — they can stub chat without
      // also having to stub the embedding pipeline.
      noEmbed: true,
      forceRechunk: true, // body changed, re-chunk
    });
  }

  // Walk entity stubs.
  const stubs_written: string[] = [];
  const stubs_deduped: string[] = [];

  for (const stub of parsed.entity_stubs) {
    // Try to resolve to an existing canonical first.
    const resolved = await resolverFn(engine, sourceId, stub.title);
    if (resolved && resolved.includes('/')) {
      stubs_deduped.push(resolved);
      continue;
    }

    if (opts.dryRun) {
      stubs_written.push(stub.slug);
      continue;
    }

    // Write a stub page via importFromContent.
    const stubBody = buildStubMarkdown(stub, scaffold.slug, now());
    try {
      await importFromContent(engine, stub.slug, stubBody, {
        sourceId,
        // Same rationale as the project-page write: defer to the cycle's
        // `embed` phase, which picks up stale chunks (NULL embedding) the
        // synthesis just created.
        noEmbed: true,
      });
      stubs_written.push(stub.slug);
    } catch (e) {
      // best-effort — log but don't fail the whole scaffold over one stub
      console.error(
        `[synthesize-projects] stub write failed for ${stub.slug}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  return {
    slug: scaffold.slug,
    status: 'synthesized',
    stubs_written,
    stubs_deduped,
    usage: {
      input_tokens: chatResult.usage.input_tokens,
      output_tokens: chatResult.usage.output_tokens,
      estimated_cost_usd: estimateCostUsd(chatResult.usage, opts.model),
    },
  };
}

/**
 * Build the markdown body for a brand-new entity stub. Frontmatter has
 * `confidence: low` so `gbrain doctor` + `enrich` can flag it for follow-up.
 */
function buildStubMarkdown(
  stub: EntityStubDirective,
  triggeringProjectSlug: string,
  now: Date,
): string {
  const dateStr = now.toISOString().slice(0, 10);
  const tags = stub.type === 'person' ? ['stub', 'auto-generated'] : ['stub', 'auto-generated'];
  const fm: Record<string, unknown> = {
    type: stub.type,
    status: 'active',
    confidence: 'low',
    last_enriched: 'never',
    tags,
    auto_generated_by: 'synthesize_projects',
    auto_generated_at: now.toISOString(),
    triggering_project: triggeringProjectSlug,
  };
  if (stub.aliases && stub.aliases.length > 0) {
    fm['aliases'] = stub.aliases;
  }

  const yaml = serializeFrontmatter(fm);
  const heading = `# ${stub.title}`;
  const note =
    `> Auto-generated stub from \`synthesize_projects\` cycle phase on ${dateStr}.\n` +
    `> Mentioned in [${triggeringProjectSlug}](../${triggeringProjectSlug}.md): _${stub.why_in_sources}_\n` +
    `> Run \`gbrain enrich ${stub.slug}\` to flesh out.`;

  return `---\n${yaml}---\n\n${heading}\n\n${note}\n`;
}

/**
 * Phase orchestrator. Consumed by the cycle wrapper `runPhaseSynthesizeProjects`
 * AND by the CLI `gbrain synthesize-project`. Same code path; the CLI just
 * sets `onlySlug` and/or `force`.
 */
export async function runSynthesizeProjectsCore(
  engine: BrainEngine,
  opts: SynthesizeProjectsOpts,
): Promise<{ totals: SynthesizeProjectsPhaseTotals; perScaffold: SynthesisResultPerScaffold[] }> {
  const dryRun = opts.dryRun ?? false;
  const maxUsd = opts.maxUsd ?? 5.0;
  const model = opts.model ?? (await resolveModel(engine, {
    tier: 'reasoning',
    configKey: 'models.synthesize_projects',
    fallback: 'anthropic:claude-sonnet-4-6',
  }));

  // v0.41.5 (postmortem fix #1): pre-flight chat-provider availability check.
  // Without this, the orchestrator walks every scaffold and emits N identical
  // "Anthropic chat requires ANTHROPIC_API_KEY" failures into the cycle report
  // — wasted time + noisy logs. One clean skipped result is enough. Bypassed
  // in dry-run since dry-run still calls the gateway to estimate cost.
  const isAvailableFn = opts._isAvailableFn ?? gatewayIsAvailable;
  if (!dryRun && !isAvailableFn('chat', model)) {
    return {
      totals: {
        scanned: 0,
        synthesized: 0,
        skipped: 0,
        failed: 0,
        stubs_created: 0,
        stubs_deduped: 0,
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        budget_exceeded: false,
      },
      perScaffold: [
        {
          slug: '<phase>',
          status: 'skipped',
          reason: `chat provider not configured for ${model}. Set ANTHROPIC_API_KEY (or your provider's key) and re-run.`,
        },
      ],
    };
  }

  const scaffolds = await findScaffoldsNeedingSynthesis(engine, {
    force: opts.force,
    onlySlug: opts.onlySlug,
    limit: opts.limit,
  });

  const totals: SynthesizeProjectsPhaseTotals = {
    scanned: scaffolds.length,
    synthesized: 0,
    skipped: 0,
    failed: 0,
    stubs_created: 0,
    stubs_deduped: 0,
    input_tokens: 0,
    output_tokens: 0,
    estimated_cost_usd: 0,
    budget_exceeded: false,
  };

  const perScaffold: SynthesisResultPerScaffold[] = [];

  for (const scaffold of scaffolds) {
    // Cost guardrail: refuse to start a new scaffold if estimated total
    // already exceeds maxUsd. Conservative: stop at the cap, don't try
    // to fit "one more" inside.
    if (totals.estimated_cost_usd >= maxUsd) {
      totals.budget_exceeded = true;
      perScaffold.push({
        slug: scaffold.slug,
        status: 'skipped',
        reason: `budget cap $${maxUsd.toFixed(2)} reached after $${totals.estimated_cost_usd.toFixed(2)}`,
      });
      totals.skipped += 1;
      continue;
    }

    const result = await synthesizeOneScaffold(engine, scaffold, {
      brainDir: opts.brainDir,
      dryRun,
      model,
      // v0.41.5 (postmortem fix #7): thread test seams through.
      ...(opts._gatewayChatFn ? { gatewayChatFn: opts._gatewayChatFn } : {}),
      ...(opts._resolveEntitySlugFn ? { resolveEntitySlugFn: opts._resolveEntitySlugFn } : {}),
    });
    perScaffold.push(result);

    if (result.usage) {
      totals.input_tokens += result.usage.input_tokens;
      totals.output_tokens += result.usage.output_tokens;
      totals.estimated_cost_usd += result.usage.estimated_cost_usd;
    }
    if (result.status === 'synthesized') {
      totals.synthesized += 1;
      totals.stubs_created += result.stubs_written?.length ?? 0;
      totals.stubs_deduped += result.stubs_deduped?.length ?? 0;
    } else if (result.status === 'skipped') {
      totals.skipped += 1;
    } else {
      totals.failed += 1;
    }
  }

  return { totals, perScaffold };
}
