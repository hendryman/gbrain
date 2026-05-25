/**
 * Gmail API wrapper: drafts.create, messages.send, settings.sendAs.list.
 */
import { google } from 'googleapis';
import { getAuthedClient } from './auth.js';
import type { DraftInput, SendAsAlias } from './types.js';

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function buildMime(opts: DraftInput): string {
  const boundary = `gbrain_${Date.now()}`;
  const headers: string[] = [
    `To: ${opts.to}`,
    opts.from ? `From: ${opts.from}` : '',
    `Subject: ${opts.subject}`,
    'MIME-Version: 1.0',
    opts.inReplyTo ? `In-Reply-To: ${opts.inReplyTo}` : '',
    opts.references ? `References: ${opts.references}` : '',
  ].filter(Boolean);

  if (opts.bodyHtml && opts.bodyText) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    return [
      headers.join('\r\n'), '',
      `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', opts.bodyText, '',
      `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', '', opts.bodyHtml, '',
      `--${boundary}--`,
    ].join('\r\n');
  }
  if (opts.bodyHtml) {
    headers.push('Content-Type: text/html; charset=UTF-8');
    return headers.join('\r\n') + '\r\n\r\n' + opts.bodyHtml;
  }
  headers.push('Content-Type: text/plain; charset=UTF-8');
  return headers.join('\r\n') + '\r\n\r\n' + (opts.bodyText ?? '');
}

export async function createDraft(input: DraftInput): Promise<{ id: string; threadId?: string }> {
  const auth = await getAuthedClient();
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = base64url(Buffer.from(buildMime(input), 'utf8'));
  const res = await gmail.users.drafts.create({
    userId: 'me',
    requestBody: { message: { raw, threadId: input.threadId } },
  });
  return { id: res.data.id!, threadId: res.data.message?.threadId ?? undefined };
}

export async function sendMessage(input: DraftInput): Promise<{ id: string; threadId?: string }> {
  const auth = await getAuthedClient();
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = base64url(Buffer.from(buildMime(input), 'utf8'));
  const res = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
  return { id: res.data.id!, threadId: res.data.threadId ?? undefined };
}

export async function listSendAs(): Promise<SendAsAlias[]> {
  const auth = await getAuthedClient();
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.settings.sendAs.list({ userId: 'me' });
  return (res.data.sendAs ?? []).map(a => ({
    sendAsEmail: a.sendAsEmail!,
    displayName: a.displayName,
    isPrimary: a.isPrimary,
    isDefault: a.isDefault,
    verificationStatus: a.verificationStatus,
  }));
}
