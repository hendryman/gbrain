/**
 * Noise filter and signature-request detector.
 *
 * Ported from gbrain's `recipes/email-to-brain.md` implementation guide.
 * The substring match against the noise patterns is intentional — regex
 * would buy us nothing useful here and is harder to audit at a glance.
 *
 * EDITING THIS FILE
 * -----------------
 * Add to NOISE_SENDERS and SIGNATURE_PATTERNS based on operator experience.
 * Resist the urge to make these rules clever; the noise filter exists so
 * the agent stops chewing through automated noreply traffic, not to be a
 * universal spam classifier.
 */

import type { EmailAddress, NormalizedMessage } from './types.js';

const NOISE_SENDERS: readonly string[] = [
  'noreply',
  'no-reply',
  'notifications@',
  'notification@',
  'calendar-notification',
  'mailer-daemon',
  'postmaster',
  'donotreply',
  'do-not-reply',
  'bounces@',
  'updates@',
  'newsletter@',
  // Common social/transactional senders (matches "messages-noreply@linkedin.com" etc).
  'messages-noreply@',
  'auto-reply@',
];

const SIGNATURE_PATTERNS: readonly RegExp[] = [
  /docusign/i,
  /dropbox sign/i,
  /hellosign/i,
  /pandadoc/i,
  /please sign/i,
  /signature needed/i,
  /signature requested/i,
  /ready for your signature/i,
  /ready for signature/i,
  /everyone has signed/i,
  /you just signed/i,
];

export function isNoise(from: EmailAddress | null, subject: string): boolean {
  if (!from) return false;
  const addr = from.address.toLowerCase();
  return NOISE_SENDERS.some((p) => addr.includes(p));
}

export function isSignatureRequest(from: EmailAddress | null, subject: string): boolean {
  const fromStr = (from?.address ?? '') + ' ' + (from?.name ?? '');
  return SIGNATURE_PATTERNS.some((p) => p.test(subject) || p.test(fromStr));
}

export function annotateWithHeuristics(messages: NormalizedMessage[]): NormalizedMessage[] {
  return messages.map((m) => ({
    ...m,
    is_noise: isNoise(m.from, m.subject),
    is_signature_request: isSignatureRequest(m.from, m.subject),
  }));
}
