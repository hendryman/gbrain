export interface DraftInput {
  to: string;
  subject: string;
  bodyHtml?: string;
  bodyText?: string;
  from?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
}

export interface SendAsAlias {
  sendAsEmail: string;
  displayName?: string | null;
  isPrimary?: boolean | null;
  isDefault?: boolean | null;
  verificationStatus?: string | null;
}

export interface TaskInput {
  title: string;
  notes?: string;
  due?: string;
}

export class GoogleApiError extends Error {
  constructor(
    public reason: 'auth' | 'rate_limit' | 'quota' | 'invalid_request' | 'network' | 'unknown',
    message: string,
    public underlying?: unknown,
  ) {
    super(message);
    this.name = 'GoogleApiError';
  }
}
