/**
 * apple-mail-collector — digest renderer tests.
 *
 * These tests pin the markdown shape that downstream agent prompts depend on.
 * If you change the digest format, expect to update both the test and the
 * brain-side prompts that read the digest.
 */

import { describe, test, expect } from 'bun:test';

import { renderDigest } from '../../src/integrations/apple-mail-collector/src/digest.ts';
import {
  isNoise,
  isSignatureRequest,
  annotateWithHeuristics,
} from '../../src/integrations/apple-mail-collector/src/noise-filter.ts';
import type {
  NormalizedMessage,
  EmailAddress,
} from '../../src/integrations/apple-mail-collector/src/types.ts';

// --- helpers ---

function mkMessage(over: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    rowid: 1,
    message_id: '1',
    dedup_key: 'mail:mid:1',
    date_received: '2026-05-22T10:00:00.000Z',
    date_sent: '2026-05-22T09:59:55.000Z',
    account: 'EXAMPLE-ACCOUNT-UUID',
    mailbox_url: 'imap://user@example.com/INBOX',
    mailbox_name: 'INBOX',
    mailbox_kind: 'inbox',
    subject: 'Test subject',
    snippet: 'Test snippet body',
    from: { address: 'alice-example@example.com', name: 'Alice Example' },
    to: [],
    cc: [],
    bcc: [],
    read: true,
    flagged: false,
    size: 1024,
    document_id: null,
    is_noise: false,
    is_signature_request: false,
    ...over,
  };
}

const FROM_ALICE: EmailAddress = { address: 'alice-example@example.com', name: 'Alice Example' };
const FROM_BOB: EmailAddress = { address: 'bob-example@example.com', name: 'Bob Example' };
const FROM_NOREPLY: EmailAddress = { address: 'noreply@example.com', name: 'Example Service' };
const FROM_DOCUSIGN: EmailAddress = { address: 'documents@docusign.net', name: 'DocuSign' };

// --- isNoise / isSignatureRequest ---

describe('isNoise', () => {
  test('flags noreply@ senders', () => {
    expect(isNoise({ address: 'noreply@example.com', name: '' }, 'Subject')).toBe(true);
    expect(isNoise({ address: 'no-reply@example.com', name: '' }, 'Subject')).toBe(true);
  });

  test('flags notifications@ senders (substring match)', () => {
    expect(isNoise({ address: 'notifications@slack.com', name: '' }, '')).toBe(true);
    expect(isNoise({ address: 'messages-noreply@linkedin.com', name: '' }, '')).toBe(true);
  });

  test('flags mailer-daemon and postmaster', () => {
    expect(isNoise({ address: 'mailer-daemon@host', name: '' }, '')).toBe(true);
    expect(isNoise({ address: 'postmaster@host', name: '' }, '')).toBe(true);
  });

  test('does not flag normal humans', () => {
    expect(isNoise(FROM_ALICE, 'Lunch tomorrow?')).toBe(false);
    expect(isNoise(FROM_BOB, 'Project update')).toBe(false);
  });

  test('null sender returns false (defensive)', () => {
    expect(isNoise(null, 'Subject')).toBe(false);
  });

  test('case-insensitive matching', () => {
    expect(isNoise({ address: 'NOREPLY@example.com', name: '' }, '')).toBe(true);
  });
});

describe('isSignatureRequest', () => {
  test('matches docusign sender', () => {
    expect(isSignatureRequest(FROM_DOCUSIGN, 'Document for signature')).toBe(true);
  });

  test('matches subject patterns regardless of sender', () => {
    expect(isSignatureRequest(FROM_ALICE, 'Please sign attached agreement')).toBe(true);
    expect(isSignatureRequest(FROM_ALICE, 'Ready for your signature')).toBe(true);
    expect(isSignatureRequest(FROM_ALICE, 'Everyone has signed')).toBe(true);
  });

  test('case-insensitive on subject and sender', () => {
    expect(isSignatureRequest(FROM_ALICE, 'DOCUSIGN: Complete now')).toBe(true);
    expect(isSignatureRequest({ address: 'noreply@HelloSign.com', name: '' }, 'request')).toBe(true);
  });

  test('does not over-match unrelated mail', () => {
    expect(isSignatureRequest(FROM_BOB, 'Lunch tomorrow')).toBe(false);
    expect(isSignatureRequest(FROM_BOB, 'Project update meeting notes')).toBe(false);
  });

  test('null sender still tests subject', () => {
    expect(isSignatureRequest(null, 'Ready for your signature')).toBe(true);
    expect(isSignatureRequest(null, 'Normal subject')).toBe(false);
  });
});

describe('annotateWithHeuristics', () => {
  test('populates is_noise and is_signature_request', () => {
    const input = [
      mkMessage({ from: FROM_NOREPLY }),
      mkMessage({ from: FROM_DOCUSIGN, subject: 'Sign here' }),
      mkMessage({ from: FROM_ALICE }),
    ];
    const out = annotateWithHeuristics(input);
    expect(out[0]!.is_noise).toBe(true);
    expect(out[0]!.is_signature_request).toBe(false);
    expect(out[1]!.is_signature_request).toBe(true);
    expect(out[2]!.is_noise).toBe(false);
    expect(out[2]!.is_signature_request).toBe(false);
  });
});

// --- renderDigest shape contract ---

describe('renderDigest', () => {
  test('empty message list renders header + zero triage', () => {
    const md = renderDigest('2026-05-22', []);
    expect(md).toContain('# 2026-05-22 — Apple Mail digest');
    expect(md).toContain('Collected 0 messages');
    expect(md).toContain('No messages to triage');
    expect(md).not.toContain('## Signatures pending');
    expect(md).not.toContain('## Noise');
  });

  test('three-bucket shape: signatures / triage / noise', () => {
    const messages: NormalizedMessage[] = [
      mkMessage({
        rowid: 1, dedup_key: 'mail:mid:1', subject: 'Triage me', from: FROM_ALICE,
      }),
      mkMessage({
        rowid: 2, dedup_key: 'mail:mid:2', subject: 'Newsletter', from: FROM_NOREPLY,
        is_noise: true,
      }),
      mkMessage({
        rowid: 3, dedup_key: 'mail:mid:3', subject: 'Please sign', from: FROM_DOCUSIGN,
        is_signature_request: true,
      }),
    ];
    const md = renderDigest('2026-05-22', messages);
    expect(md).toContain('## Signatures pending');
    expect(md).toContain('## Messages to triage');
    expect(md).toContain('## Noise (filtered)');
    expect(md).toContain('Collected 3 messages: 1 to triage, 1 signature request, 1 noise');
  });

  test('singular vs plural counts in the header', () => {
    const md1 = renderDigest('2026-05-22', [mkMessage({ subject: 'one' })]);
    const md2 = renderDigest('2026-05-22', [
      mkMessage({ rowid: 1, dedup_key: 'a', subject: 'one' }),
      mkMessage({ rowid: 2, dedup_key: 'b', subject: 'two' }),
    ]);
    expect(md1).toContain('Collected 1 message:');
    expect(md1).toContain('1 to triage');
    expect(md2).toContain('Collected 2 messages:');
    expect(md2).toContain('2 to triage');
  });

  test('senders grouped under "### Display Name <email>" with alpha order', () => {
    const messages: NormalizedMessage[] = [
      mkMessage({ rowid: 2, dedup_key: 'b', subject: 'Hi Bob', from: FROM_BOB }),
      mkMessage({ rowid: 1, dedup_key: 'a', subject: 'Hi Alice', from: FROM_ALICE }),
    ];
    const md = renderDigest('2026-05-22', messages);
    // Alice should appear before Bob in the rendered output.
    const aliceIdx = md.indexOf('Alice Example');
    const bobIdx = md.indexOf('Bob Example');
    expect(aliceIdx).toBeGreaterThan(-1);
    expect(bobIdx).toBeGreaterThan(aliceIdx);
    // Headings include both name and email.
    expect(md).toContain('### Alice Example &lt;alice-example@example.com&gt;');
    expect(md).toContain('### Bob Example &lt;bob-example@example.com&gt;');
  });

  test('sender with no display name renders bare email', () => {
    const msg = mkMessage({ from: { address: 'foo@example.com', name: '' } });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('### foo@example.com');
  });

  test('unread message gets **(unread)** marker', () => {
    const msg = mkMessage({ subject: 'Important', read: false });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('**(unread)**');
  });

  test('flagged message gets ⭐ marker', () => {
    const msg = mkMessage({ subject: 'Starred', flagged: true });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('⭐');
  });

  test('mailbox name surfaces in italics', () => {
    const msg = mkMessage({ subject: 'Hi', mailbox_name: 'Sent Items' });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('_[Sent Items]_');
  });

  test('snippet truncates at 300 chars with ellipsis', () => {
    const longSnippet = 'x'.repeat(500);
    const msg = mkMessage({ snippet: longSnippet });
    const md = renderDigest('2026-05-22', [msg]);
    // The 300-char truncation should leave 300 'x' chars + ellipsis.
    const xRun = md.match(/x{200,}/);
    expect(xRun).not.toBeNull();
    // Must not contain the un-truncated 500 'x' chunk.
    expect(md).not.toContain('x'.repeat(400));
    expect(md).toContain('…');
  });

  test('snippet whitespace collapses to a single space', () => {
    const msg = mkMessage({ snippet: 'line1\n\n\n  line2\t\t\tline3' });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('line1 line2 line3');
    expect(md).not.toMatch(/line1\s{2,}line2/);
  });

  test('renders time prefix in HH:MM extracted from ISO', () => {
    const msg = mkMessage({ date_received: '2026-05-22T14:37:00.000Z' });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('`14:37`');
  });

  test('subject XSS-safe via &lt; / &gt; escape', () => {
    const msg = mkMessage({ subject: '<script>alert(1)</script>' });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('&lt;script&gt;');
    expect(md).not.toMatch(/<script>/);
  });

  test('empty subject renders "(no subject)"', () => {
    const msg = mkMessage({ subject: '   ' });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('(no subject)');
  });

  test('null sender groups under "Unknown sender"', () => {
    const msg = mkMessage({ from: null });
    const md = renderDigest('2026-05-22', [msg]);
    expect(md).toContain('Unknown sender');
  });

  test('multiple messages from the same sender share one heading', () => {
    const messages = [
      mkMessage({ rowid: 1, dedup_key: 'a', subject: 'Subj1', from: FROM_ALICE }),
      mkMessage({ rowid: 2, dedup_key: 'b', subject: 'Subj2', from: FROM_ALICE }),
      mkMessage({ rowid: 3, dedup_key: 'c', subject: 'Subj3', from: FROM_ALICE }),
    ];
    const md = renderDigest('2026-05-22', messages);
    const headingMatches = md.match(/### Alice Example/g) ?? [];
    expect(headingMatches.length).toBe(1);
    expect(md).toContain('Subj1');
    expect(md).toContain('Subj2');
    expect(md).toContain('Subj3');
  });

  test('noise section wraps in <details> summary', () => {
    const messages = [
      mkMessage({ rowid: 1, dedup_key: 'a', subject: 'Hi' }), // triage
      mkMessage({ rowid: 2, dedup_key: 'b', subject: 'newsletter', from: FROM_NOREPLY, is_noise: true }),
    ];
    const md = renderDigest('2026-05-22', messages);
    expect(md).toContain('<details><summary>1 noise messages</summary>');
    expect(md).toContain('</details>');
  });
});
