/**
 * `gbrain synthesize-project [<slug>]` — v0.41.4.0 CLI for manual / ad-hoc
 * project-scaffold synthesis.
 *
 * Three modes:
 *   - With <slug>: synthesize one specific scaffold (e.g. `gbrain synthesize-project projects/2026-innosuisse-booster`).
 *   - With `--all` (or no slug): walk every project page that needs synthesis.
 *   - With `--dry-run`: preview without writes; reports what WOULD happen.
 *
 * Cost guardrail via `--max-usd N` (default 5.00). Once estimated total
 * exceeds the cap, no further scaffolds are processed; the remainder are
 * marked `skipped` with the budget-cap reason.
 *
 * `--force` bypasses the `synthesized_at` frontmatter gate, allowing a
 * re-synthesis of a previously-processed scaffold (e.g. after the user
 * cleared their edits, or when iterating on the prompt).
 */

import { existsSync } from 'fs';
import type { BrainEngine } from '../core/engine.ts';
import { runSynthesizeProjectsCore } from '../core/cycle/synthesize-projects.ts';

interface CliFlags {
  slug?: string;
  all: boolean;
  dryRun: boolean;
  json: boolean;
  quiet: boolean;
  force: boolean;
  maxUsd: number;
  limit?: number;
  model?: string;
}

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = {
    all: args.includes('--all'),
    dryRun: args.includes('--dry-run'),
    json: args.includes('--json'),
    quiet: args.includes('--quiet'),
    force: args.includes('--force'),
    maxUsd: 5,
  };

  const maxUsdIdx = args.indexOf('--max-usd');
  if (maxUsdIdx >= 0 && maxUsdIdx + 1 < args.length) {
    const v = parseFloat(args[maxUsdIdx + 1]);
    if (Number.isFinite(v) && v > 0) flags.maxUsd = v;
  }
  const limitIdx = args.indexOf('--limit');
  if (limitIdx >= 0 && limitIdx + 1 < args.length) {
    const v = parseInt(args[limitIdx + 1], 10);
    if (Number.isInteger(v) && v > 0) flags.limit = v;
  }
  const modelIdx = args.indexOf('--model');
  if (modelIdx >= 0 && modelIdx + 1 < args.length) {
    flags.model = args[modelIdx + 1];
  }

  // First positional non-flag = slug
  for (const a of args) {
    if (!a.startsWith('-') && !flags.slug) {
      flags.slug = a;
      break;
    }
  }
  // Allow slugs that omit the `projects/` prefix as a convenience.
  if (flags.slug && !flags.slug.includes('/')) {
    flags.slug = `projects/${flags.slug}`;
  }

  return flags;
}

export async function runSynthesizeProject(
  engine: BrainEngine | null,
  args: string[],
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  if (!engine) {
    console.error('synthesize-project requires a database connection.');
    process.exit(1);
  }

  const flags = parseFlags(args);

  // Resolve the brain dir from sync.repo_path.
  const repoPath = await engine.getConfig('sync.repo_path').catch(() => null as string | null);
  if (!repoPath || !existsSync(repoPath)) {
    console.error(
      'No brain directory configured. Run `gbrain init` or set sync.repo_path with `gbrain config set sync.repo_path <path>`.',
    );
    process.exit(1);
  }

  // Slug + --all are mutually exclusive in intent; warn if both set.
  if (flags.slug && flags.all && !flags.quiet) {
    console.error('Note: --all is ignored when a slug is provided.');
  }

  const { totals, perScaffold } = await runSynthesizeProjectsCore(engine, {
    brainDir: repoPath,
    dryRun: flags.dryRun,
    maxUsd: flags.maxUsd,
    force: flags.force,
    ...(flags.slug ? { onlySlug: flags.slug } : {}),
    ...(flags.limit ? { limit: flags.limit } : {}),
    ...(flags.model ? { model: flags.model } : {}),
  });

  if (flags.json) {
    const envelope = {
      schema_version: 1,
      status: totals.failed > 0 ? 'warn' : totals.scanned === 0 ? 'skipped' : 'ok',
      dry_run: flags.dryRun,
      max_usd: flags.maxUsd,
      totals,
      per_scaffold: perScaffold,
    };
    console.log(JSON.stringify(envelope, null, 2));
  } else if (!flags.quiet) {
    if (totals.scanned === 0) {
      console.log(
        flags.slug
          ? `No scaffold needs synthesis at ${flags.slug} (either doesn't exist, already synthesized, or no \`_to fill_\` placeholders).`
          : 'No project scaffolds need synthesis.',
      );
    } else {
      console.log(
        `Scanned ${totals.scanned} scaffold(s): ${totals.synthesized} synthesized, ${totals.skipped} skipped, ${totals.failed} failed.`,
      );
      console.log(
        `Entity stubs: ${totals.stubs_created} created, ${totals.stubs_deduped} deduped against existing canonicals.`,
      );
      console.log(
        `Estimated cost: $${totals.estimated_cost_usd.toFixed(2)} (cap $${flags.maxUsd.toFixed(2)}; ${totals.input_tokens} input + ${totals.output_tokens} output tokens).`,
      );
      if (totals.budget_exceeded) {
        console.log(
          `⚠️  Budget cap reached. ${totals.skipped} scaffold(s) skipped to stay under $${flags.maxUsd.toFixed(2)}.`,
        );
      }
      for (const r of perScaffold) {
        if (r.status === 'failed') {
          console.log(`  ✗ ${r.slug} — ${r.reason}`);
        } else if (r.status === 'skipped') {
          console.log(`  - ${r.slug} — ${r.reason}`);
        } else if (flags.dryRun) {
          console.log(
            `  ◐ ${r.slug} — would synthesize (${r.stubs_written?.length ?? 0} stubs, ${r.stubs_deduped?.length ?? 0} deduped, ~$${(r.usage?.estimated_cost_usd ?? 0).toFixed(3)})`,
          );
        } else {
          console.log(
            `  ✓ ${r.slug} — ${r.stubs_written?.length ?? 0} stub(s), ${r.stubs_deduped?.length ?? 0} deduped, ~$${(r.usage?.estimated_cost_usd ?? 0).toFixed(3)}`,
          );
        }
      }
    }
  }

  if (totals.failed > 0) {
    process.exit(1);
  }
}

function printHelp(): void {
  console.log(`Usage: gbrain synthesize-project [<slug>] [flags]

Synthesize project scaffolds — fill the \`_to fill_\` placeholders in
project pages by reading the corresponding \`sources/<slug>/_md/*.md\`
companion files (left there by the convert_binaries cycle phase) and
calling Sonnet to write the full project page + entity stubs for
people / companies named in the sources.

The autopilot cycle's \`synthesize_projects\` phase runs the same code
path automatically. This CLI is for ad-hoc / forced re-runs.

Arguments:
  <slug>           Target one specific scaffold. Bare project names are
                   auto-prefixed (e.g. \`2026-innosuisse-booster\` →
                   \`projects/2026-innosuisse-booster\`).
                   When omitted, walks every project scaffold that
                   matches the synthesis criteria.

Flags:
  --all            Same as omitting <slug> (explicit form).
  --dry-run        Preview what would happen without DB or file writes.
  --force          Bypass the \`synthesized_at\` frontmatter gate.
                   Useful when iterating on the prompt or after clearing
                   the field manually.
  --max-usd N      Cost cap across the whole run (default 5.00).
                   Once estimated total exceeds, remaining scaffolds
                   are skipped with the budget-cap reason.
  --limit N        Process at most N scaffolds (after sort by slug).
  --model M        Override the chat model. Defaults to the resolved
                   \`reasoning\` tier (anthropic:claude-sonnet-4-6).
  --json           Emit a stable \`schema_version: 1\` envelope to stdout.
  --quiet          Suppress human-readable output.
  --help, -h       Show this help.

Examples:
  gbrain synthesize-project                        # walk every unsynthesized scaffold
  gbrain synthesize-project 2026-innosuisse-booster --dry-run
  gbrain synthesize-project projects/2025-digitale-kultur
  gbrain synthesize-project --max-usd 2 --json     # cap spend, machine-readable

IRON-RULE invariants:
  - User edits to a scaffold's body or \`synthesized_at\` frontmatter
    field IMMEDIATELY disqualify the page from re-synthesis.
  - The scaffold's existing \`## Sources\` section is preserved verbatim.
  - Entity stubs go through \`resolveEntitySlug\` first to dedupe against
    existing canonicals; new stubs land with \`confidence: low\` so
    \`gbrain doctor\` / \`enrich\` can flag them for follow-up.
`);
}
