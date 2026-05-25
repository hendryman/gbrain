/**
 * Markdown digest renderer.
 *
 * The output shape mirrors recipes/email-to-brain.md so downstream gbrain
 * agents can reuse their existing prompts: three buckets (signatures
 * pending, messages to triage, noise), grouped by sender within each
 * bucket, with subject + date + snippet inline.
 */

import type { NormalizedMessage } from './types.js';

/**
 * hendryman fork patch (2026-05-25): `drafts` param + drafts section.
 *
 * Drafts are passed in fresh on each run (full inventory, regardless of
 * the rowid cursor) — they're NOT included in `messages`. The renderer
 * adds an "Unsent drafts" section that the agent surfaces as a reminder.
 *
 * Stale drafts (>=14 days since date_received) are rendered as alerts so
 * the user gets reminded about important mail they forgot to send.
 * Recent drafts (<14 days) are listed under a less-alarming "Recent
 * drafts" section.
 */
export function renderDigest(
  date: string,
  messages: NormalizedMessage[],
  drafts: NormalizedMessage[] = [],
): string {
  const signatures = messages.filter((m) => m.is_signature_request);
  const noise = messages.filter((m) => m.is_noise && !m.is_signature_request);
  // Defense-in-depth: SQL already filters to Inbox/Outbox/Drafts, but
  // also exclude anything tagged 'sent' or 'drafts' from the triage
  // bucket (drafts have their own section below).
  const triage = messages.filter(
    (m) =>
      !m.is_signature_request &&
      !m.is_noise &&
      m.mailbox_kind !== 'drafts' &&
      m.mailbox_kind !== 'sent',
  );

  const lines: string[] = [];
  lines.push(`# ${date} — Apple Mail digest`);
  lines.push('');
  const draftsCount = drafts.length;
  lines.push(
    `Collected ${messages.length} message${messages.length === 1 ? '' : 's'}: ` +
      `${triage.length} to triage, ${signatures.length} signature request${
        signatures.length === 1 ? '' : 's'
      }, ${noise.length} noise` +
      (draftsCount > 0 ? `, ${draftsCount} open draft${draftsCount === 1 ? '' : 's'}` : '') +
      '.',
  );
  lines.push('');

  if (signatures.length > 0) {
    lines.push('## Signatures pending');
    lines.push('');
    appendGroupedBySender(lines, signatures);
    lines.push('');
  }

  // hendryman fork patch (2026-05-25): drafts inventory section.
  // Placed BEFORE "Messages to triage" so the agent surfaces it first
  // when reading the digest — the user explicitly wanted to be
  // reminded about unsent drafts since they often forget important
  // mail.
  if (drafts.length > 0) {
    appendDraftsSection(lines, drafts);
  }

  lines.push('## Messages to triage');
  lines.push('');
  if (triage.length === 0) {
    lines.push('_No messages to triage in this window._');
    lines.push('');
  } else {
    appendGroupedBySender(lines, triage);
    lines.push('');
  }

  if (noise.length > 0) {
    lines.push('## Noise (filtered)');
    lines.push('');
    lines.push(`<details><summary>${noise.length} noise messages</summary>`);
    lines.push('');
    appendGroupedBySender(lines, noise);
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * hendryman fork patch (2026-05-25): drafts inventory renderer.
 * Split into stale (>=14 days) vs recent (<14 days). The 14-day
 * threshold matches the user's "important mail i forgot to send"
 * reminder horizon.
 */
function appendDraftsSection(lines: string[], drafts: NormalizedMessage[]): void {
  const now = Date.now();
  const STALE_THRESHOLD_DAYS = 14;
  const stale: NormalizedMessage[] = [];
  const recent: NormalizedMessage[] = [];
  for (const d of drafts) {
    const ageDays = computeAgeDays(d, now);
    if (ageDays >= STALE_THRESHOLD_DAYS) stale.push(d);
    else recent.push(d);
  }
  // Most-stale first so the agent's reminder leads with the highest-
  // priority items.
  stale.sort((a, b) => computeAgeDays(b, now) - computeAgeDays(a, now));
  recent.sort((a, b) => computeAgeDays(b, now) - computeAgeDays(a, now));

  if (stale.length > 0) {
    lines.push(`## Unsent drafts (older than ${STALE_THRESHOLD_DAYS} days) — agent: remind the user`);
    lines.push('');
    lines.push(
      `You have ${stale.length} draft${stale.length === 1 ? '' : 's'} that ${
        stale.length === 1 ? 'has' : 'have'
      } been sitting unsent for ${STALE_THRESHOLD_DAYS}+ days. The agent should bring ` +
        `these up if any look important.`,
    );
    lines.push('');
    for (const d of stale) {
      const ageDays = computeAgeDays(d, now);
      const subject = (d.subject || '(no subject)').trim();
      const toLine = formatRecipients(d);
      const mailbox = d.mailbox_name ? ` _[${d.mailbox_name}]_` : '';
      lines.push(`- **${escapeMd(subject)}** — ${ageDays} day${ageDays === 1 ? '' : 's'} old${toLine ? `, ${toLine}` : ''}${mailbox}`);
      const snippet = d.snippet.trim();
      if (snippet) {
        const trimmed = snippet.length > 200 ? snippet.slice(0, 200) + '…' : snippet;
        lines.push(`  ${escapeMd(trimmed.replace(/\s+/g, ' '))}`);
      }
    }
    lines.push('');
  }

  if (recent.length > 0) {
    lines.push(`## Recent drafts (< ${STALE_THRESHOLD_DAYS} days)`);
    lines.push('');
    lines.push(`<details><summary>${recent.length} recent draft${recent.length === 1 ? '' : 's'}</summary>`);
    lines.push('');
    for (const d of recent) {
      const ageDays = computeAgeDays(d, now);
      const subject = (d.subject || '(no subject)').trim();
      const toLine = formatRecipients(d);
      lines.push(`- ${escapeMd(subject)} (${ageDays}d old${toLine ? `, ${toLine}` : ''})`);
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
}

function computeAgeDays(m: NormalizedMessage, nowMs: number): number {
  const t = Date.parse(m.date_received);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((nowMs - t) / (24 * 60 * 60 * 1000)));
}

function formatRecipients(m: NormalizedMessage): string {
  const all = [...m.to, ...m.cc];
  if (all.length === 0) return '';
  const names = all
    .slice(0, 3)
    .map((r) => r.name || r.address)
    .filter(Boolean);
  if (names.length === 0) return '';
  const more = all.length > 3 ? ` +${all.length - 3}` : '';
  return `to: ${escapeMd(names.join(', '))}${more}`;
}

function appendGroupedBySender(lines: string[], messages: NormalizedMessage[]): void {
  // Stable sender ordering: alpha by sender display, then by address.
  const bySender = new Map<string, NormalizedMessage[]>();
  for (const m of messages) {
    const key = senderKey(m);
    const bucket = bySender.get(key);
    if (bucket) bucket.push(m);
    else bySender.set(key, [m]);
  }
  const senderKeys = Array.from(bySender.keys()).sort();
  for (const key of senderKeys) {
    const group = bySender.get(key)!;
    const label = senderLabel(group[0]!);
    lines.push(`### ${escapeMd(label)}`);
    lines.push('');
    for (const m of group) {
      lines.push(renderMessageLine(m));
    }
    lines.push('');
  }
}

function renderMessageLine(m: NormalizedMessage): string {
  const time = m.date_received.slice(11, 16); // HH:MM
  const subject = m.subject.trim() || '(no subject)';
  const flag = m.flagged ? ' ⭐' : '';
  const read = m.read ? '' : ' **(unread)**';
  const mailbox = m.mailbox_name ? ` _[${m.mailbox_name}]_` : '';
  const lines: string[] = [];
  lines.push(`- \`${time}\` **${escapeMd(subject)}**${flag}${read}${mailbox}`);
  const snippet = m.snippet.trim();
  if (snippet) {
    // Truncate snippets to a single-paragraph chunk for digest readability.
    const trimmed = snippet.length > 300 ? snippet.slice(0, 300) + '…' : snippet;
    lines.push(`  ${escapeMd(trimmed.replace(/\s+/g, ' '))}`);
  }
  return lines.join('\n');
}

function senderKey(m: NormalizedMessage): string {
  const from = m.from;
  if (!from) return '~unknown';
  // Sort by display name first if set, else address.
  return (from.name || from.address).toLowerCase();
}

function senderLabel(m: NormalizedMessage): string {
  const from = m.from;
  if (!from) return 'Unknown sender';
  if (from.name && from.name !== from.address) {
    return `${from.name} <${from.address}>`;
  }
  return from.address;
}

function escapeMd(s: string): string {
  // Minimal escape — just the chars that break list/header rendering.
  return s.replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'));
}
