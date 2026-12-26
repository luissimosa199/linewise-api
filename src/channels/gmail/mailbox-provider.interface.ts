export type MailboxProviderId = 'gmail';

export type MailboxPostAction =
  | 'keep'
  | 'add_processed_label'
  | 'remove_watch_label';

export type MailboxConnectionStatus =
  | 'connected'
  | 'needs_reauth'
  | 'error'
  | 'disconnected';

export type MailboxSyncLogStatus = 'queued' | 'no_attachments' | 'failed';

export interface MailboxLabel {
  id: string;
  name: string;
  type: 'user' | 'system';
}

export interface MailboxProfile {
  emailAddress: string;
  historyId: string | null;
}

export interface MailboxHeader {
  name: string;
  value: string;
}

export interface MailboxMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: MailboxHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: MailboxMessagePart[];
}

export interface MailboxMessage {
  id: string;
  threadId: string | null;
  internalDate: string | null;
  labelIds: string[];
  payload?: MailboxMessagePart;
}

export interface MailboxListResult {
  messageIds: string[];
  nextPageToken: string | null;
}

export interface MailboxHistoryResult {
  messageIds: string[];
  historyId: string | null;
  historyExpired: boolean;
}

export interface MailboxTokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

export class MailboxReauthRequiredError extends Error {
  constructor(message = 'Mailbox authorization expired or was revoked.') {
    super(message);
    this.name = 'MailboxReauthRequiredError';
  }
}

export class MailboxApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'MailboxApiError';
  }
}

export interface MailboxProvider {
  readonly providerId: MailboxProviderId;

  exchangeAuthCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<MailboxTokenSet>;

  refreshAccessToken(refreshToken: string): Promise<MailboxTokenSet>;

  revokeToken(token: string): Promise<void>;

  getProfile(accessToken: string): Promise<MailboxProfile>;

  listLabels(accessToken: string): Promise<MailboxLabel[]>;

  listMessagesByLabel(params: {
    accessToken: string;
    labelId: string;
    query?: string;
    maxResults: number;
  }): Promise<MailboxListResult>;

  listHistory(params: {
    accessToken: string;
    startHistoryId: string;
    labelId: string;
    maxResults: number;
  }): Promise<MailboxHistoryResult>;

  getMessage(params: {
    accessToken: string;
    messageId: string;
  }): Promise<MailboxMessage>;

  getAttachment(params: {
    accessToken: string;
    messageId: string;
    attachmentId: string;
  }): Promise<Buffer>;

  modifyMessageLabels(params: {
    accessToken: string;
    messageId: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }): Promise<void>;
}
