/**
 * Markdown digest renderer.
 *
 * The output shape mirrors recipes/email-to-brain.md so downstream gbrain
 * agents can reuse their existing prompts: three buckets (signatures
 * pending, messages to triage, noise), grouped by sender within each
 * bucket, with subject + date + snippet inline.
 */

import type { NormalizedMessage } from './types.js';

export function renderDigest(date: string, messages: NormalizedMessage[]): string {
  const signatures = messages.filter((m) => m.is_signature_request);
  const noise = messages.filter((m) => m.is_noise && !m.is_signature_request);
  const triage = messages.filter((m) => !m.is_signature_request && !m.is_noise);

  const lines: string[] = [];
  lines.push(`# ${date} — Apple Mail digest`);
  lines.push('');
  lines.push(
    `Collected ${messages.length} message${messages.length === 1 ? '' : 's'}: ` +
      `${triage.length} to triage, ${signatures.length} signature request${
        signatures.length === 1 ? '' : 's'
      }, ${noise.length} noise.`,
  );
  lines.push('');

  if (signatures.length > 0) {
    lines.push('## Signatures pending');
    lines.push('');
    appendGroupedBySender(lines, signatures);
    lines.push('');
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
