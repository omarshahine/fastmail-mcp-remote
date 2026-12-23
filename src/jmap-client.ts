import { FastmailAuth } from './fastmail-auth';
import { bodyPartValues } from './email-body';
import { digestSendSnapshot, DraftGoneError, type SendApprovalSnapshot } from './send-approval';

export interface JmapSession {
  apiUrl: string;
  accountId: string;
  capabilities: Record<string, any>;
  downloadUrl?: string;
  uploadUrl?: string;
}

export interface JmapRequest {
  using: string[];
  methodCalls: [string, any, string][];
}

export interface JmapResponse {
  methodResponses: Array<[string, any, string]>;
  sessionState: string;
}

export interface AttachmentContent {
  filename: string;
  mimeType: string;
  size: number;
  blobId: string;
  content: string; // Base64-encoded
}

export interface AttachmentMetadata {
  filename: string;
  mimeType: string;
  size: number;
  blobId: string;
  downloadUrl: string;
}

// Maximum attachment size we'll fetch (10 MB)
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;

// Maximum attachment size for upload (25 MB)
const MAX_UPLOAD_SIZE = 25 * 1024 * 1024;

// MIME type validation regex (type/subtype format)
const MIME_TYPE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9!#$&\-^_.+]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&\-^_.+]*$/;

// Dangerous filename patterns to reject
const DANGEROUS_FILENAME_PATTERNS = [
  /\.\./,           // Path traversal
  /^\/|^\\/,        // Absolute paths
  /[<>:"|?*\x00-\x1f]/, // Invalid filename chars
];

export interface UploadedBlob {
  blobId: string;
  type: string;
  size: number;
}

export interface AttachmentInput {
  filename: string;
  mimeType: string;
  content: string; // Base64-encoded content
}

/** Uploaded attachment ready for inclusion in email */
export interface UploadedAttachment {
  blobId: string;
  type: string;
  name: string;
  size: number;
}

/** JMAP Email attachment object */
export interface JmapEmailAttachment {
  blobId: string;
  type: string;
  name: string;
  size?: number;
  disposition?: 'attachment' | 'inline';
  cid?: string;
}

/** A picture, sound or video that JMAP lists in the body and not as an attachment. */
const isMediaPart = (part: any): boolean => /^(image|audio|video)\//i.test(part.type ?? '');

/**
 * Everything an email carries besides its text. JMAP's `attachments` leaves out
 * inline media that is not part of the HTML: by RFC 8621 section 4.1.4 it is only in
 * `textBody` and `htmlBody`.
 */
export function allAttachments(email: { attachments?: any[]; textBody?: any[]; htmlBody?: any[] }): any[] {
  const all = [...(email.attachments ?? [])];
  const id = (part: any) => part.partId ?? part.blobId;
  const seen = new Set(all.map(id));
  for (const part of [...(email.textBody ?? []), ...(email.htmlBody ?? [])]) {
    if (!isMediaPart(part) || seen.has(id(part))) continue;
    seen.add(id(part));
    all.push(part);
  }
  return all;
}

/** JMAP Email body part reference */
export interface JmapBodyPart {
  partId: string;
  type: string;
}

/** JMAP Email address object */
export interface JmapEmailAddress {
  email: string;
  name?: string;
}

/** JMAP Email object for creation */
export interface JmapEmailObject {
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from: JmapEmailAddress[];
  to: JmapEmailAddress[];
  cc: JmapEmailAddress[];
  bcc: JmapEmailAddress[];
  subject: string;
  textBody?: JmapBodyPart[];
  htmlBody?: JmapBodyPart[];
  bodyValues: Record<string, { value: string }>;
  attachments?: JmapEmailAttachment[];
  messageId?: string[];
  inReplyTo?: string[];
  references?: string[];
}

/**
 * Validates a filename for safety
 * @throws Error if filename is invalid or potentially dangerous
 */
/**
 * Address comparison key: trimmed, with only ASCII A-Z lowercased. A full
 * Unicode fold would map lookalikes such as the Kelvin sign (U+212A) onto
 * ASCII "k", letting a different mailbox match a known recipient.
 */
export function foldAddress(address: string): string {
  return address.trim().replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Refusal for any move whose target is the Sent mailbox. */
export const SENT_MOVE_REFUSED = 'Emails cannot be moved into Sent.';

export function validateFilename(filename: string): void {
  if (!filename || typeof filename !== 'string') {
    throw new Error('Filename is required and must be a string');
  }

  if (filename.length === 0 || filename.length > 255) {
    throw new Error('Filename must be between 1 and 255 characters');
  }

  for (const pattern of DANGEROUS_FILENAME_PATTERNS) {
    if (pattern.test(filename)) {
      throw new Error(`Invalid filename: "${filename}" contains disallowed characters or patterns`);
    }
  }
}

/**
 * Validates a MIME type format
 * @throws Error if MIME type is invalid
 */
export function validateMimeType(mimeType: string): void {
  if (!mimeType || typeof mimeType !== 'string') {
    throw new Error('MIME type is required and must be a string');
  }

  if (!MIME_TYPE_REGEX.test(mimeType)) {
    throw new Error(`Invalid MIME type format: "${mimeType}". Expected format: type/subtype (e.g., "application/pdf")`);
  }
}

/**
 * Decodes base64 content to Uint8Array with validation
 * @throws Error if content is not valid base64
 */
export function decodeBase64(content: string): Uint8Array {
  if (!content || typeof content !== 'string') {
    throw new Error('Content is required and must be a string');
  }

  let binaryString: string;
  try {
    binaryString = atob(content);
  } catch (e) {
    throw new Error('Invalid base64 content. Ensure the attachment is properly base64-encoded.');
  }

  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  return bytes;
}

function decodeUploadContent(content: string): Uint8Array {
  const bytes = decodeBase64(content);

  if (bytes.length > MAX_UPLOAD_SIZE) {
    throw new Error(
      `Attachment is too large (${Math.round(bytes.length / 1024 / 1024)}MB). ` +
      `Maximum upload size is ${MAX_UPLOAD_SIZE / 1024 / 1024}MB.`
    );
  }
  return bytes;
}

export class JmapClient {
  private auth: FastmailAuth;
  private session: JmapSession | null = null;

  constructor(auth: FastmailAuth) {
    this.auth = auth;
  }

  async getSession(): Promise<JmapSession> {
    if (this.session) {
      return this.session;
    }

    const response = await fetch(this.auth.getSessionUrl(), {
      method: 'GET',
      headers: this.auth.getAuthHeaders()
    });

    if (!response.ok) {
      throw new Error(`Failed to get session: ${response.statusText}`);
    }

    const sessionData = await response.json() as any;

    this.session = {
      apiUrl: sessionData.apiUrl,
      accountId: Object.keys(sessionData.accounts)[0],
      capabilities: sessionData.capabilities,
      downloadUrl: sessionData.downloadUrl,
      uploadUrl: sessionData.uploadUrl
    };

    return this.session;
  }

  async getUserEmail(): Promise<string> {
    try {
      const identity = await this.getDefaultIdentity();
      return identity?.email || 'user@example.com';
    } catch (error) {
      return 'user@example.com';
    }
  }

  async makeRequest(request: JmapRequest): Promise<JmapResponse> {
    const session = await this.getSession();

    const response = await fetch(session.apiUrl, {
      method: 'POST',
      headers: this.auth.getAuthHeaders(),
      body: JSON.stringify(request)
    });

    if (!response.ok) {
      throw new Error(`JMAP request failed: ${response.statusText}`);
    }

    const payload = await response.json() as JmapResponse;
    if (!Array.isArray(payload.methodResponses)) {
      throw new Error('JMAP response is missing methodResponses');
    }

    const methodErrors: Array<{ expectedName: string; result: any; callIndex: number }> = [];
    for (const [callIndex, [expectedName, , callId]] of request.methodCalls.entries()) {
      const methodResponse = payload.methodResponses.find((entry) => entry[2] === callId);
      if (!methodResponse) {
        throw new Error(`JMAP response is missing result for call "${callId}"`);
      }

      const [actualName, result] = methodResponse;
      if (actualName === 'error') {
        methodErrors.push({ expectedName, result, callIndex });
        continue;
      }
      if (actualName !== expectedName) {
        throw new Error(
          `JMAP response for call "${callId}" returned ${actualName}, expected ${expectedName}`
        );
      }
    }

    // Prefer the originating method error over a dependent call's secondary
    // invalidResultReference response. If the origin is a normal Set response
    // with notCreated/notUpdated/notDestroyed details, return the batch so the
    // caller can surface that more specific application error.
    const primaryError = methodErrors.find(({ result }) => result?.type !== 'invalidResultReference');
    const unresolvedReference = methodErrors.find(({ result, callIndex }) => {
      if (result?.type !== 'invalidResultReference') return false;
      return !payload.methodResponses.slice(0, callIndex).some(([, prior]) =>
        ['notCreated', 'notUpdated', 'notDestroyed'].some((key) =>
          prior?.[key] && Object.keys(prior[key]).length > 0
        )
      );
    });
    const error = primaryError || unresolvedReference;
    if (error) {
      const type = typeof error.result?.type === 'string' ? error.result.type : 'unknown';
      const description = typeof error.result?.description === 'string'
        ? `: ${error.result.description}`
        : '';
      throw new Error(`JMAP ${error.expectedName} failed (${type})${description}`);
    }

    return payload;
  }

  async uploadBlob(content: string, mimeType: string): Promise<UploadedBlob> {
    validateMimeType(mimeType);
    return this.uploadBlobBytes(decodeUploadContent(content), mimeType);
  }

  private async uploadBlobBytes(bytes: Uint8Array, mimeType: string): Promise<UploadedBlob> {
    const session = await this.getSession();

    if (!session.uploadUrl) {
      throw new Error('Upload capability not available in session');
    }

    // Build upload URL with accountId
    const uploadUrl = session.uploadUrl.replace('{accountId}', session.accountId);

    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        ...this.auth.getAuthHeaders(),
        'Content-Type': mimeType
      },
      body: bytes
    });

    if (!response.ok) {
      throw new Error(`Failed to upload blob: ${response.status} ${response.statusText}`);
    }

    const result = await response.json() as {
      accountId: string;
      blobId: string;
      type: string;
      size: number;
    };

    return {
      blobId: result.blobId,
      type: result.type,
      size: result.size
    };
  }

  /**
   * Validates and uploads multiple attachments in parallel
   * @returns Array of uploaded attachment metadata
   */
  private async uploadAttachments(attachments?: AttachmentInput[]): Promise<UploadedAttachment[]> {
    // Decode and validate the entire batch before starting any uploads.
    const validatedAttachments = (attachments ?? []).map(({ filename, mimeType, content }) => {
      validateFilename(filename);
      validateMimeType(mimeType);
      return { filename, mimeType, bytes: decodeUploadContent(content) };
    });

    const uploadPromises = validatedAttachments.map(async ({ filename, mimeType, bytes }) => {
      const uploaded = await this.uploadBlobBytes(bytes, mimeType);
      return {
        blobId: uploaded.blobId,
        type: mimeType,
        name: filename,
        size: uploaded.size
      };
    });

    return Promise.all(uploadPromises);
  }

  /**
   * Converts uploaded attachments to JMAP email attachment format
   */
  private toJmapAttachments(uploadedAttachments: UploadedAttachment[]): JmapEmailAttachment[] {
    return uploadedAttachments.map(att => ({
      blobId: att.blobId,
      type: att.type,
      name: att.name,
      size: att.size,
      disposition: 'attachment' as const
    }));
  }

  async getMailboxes(): Promise<any[]> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Mailbox/get', { accountId: session.accountId }, 'mailboxes']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[0][1].list;
  }

  async getEmails(mailboxId?: string, limit: number = 20): Promise<any[]> {
    const session = await this.getSession();

    const filter = mailboxId ? { inMailbox: mailboxId } : {};

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter,
          sort: [{ property: 'receivedAt', isAscending: false }],
          limit
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview', 'hasAttachment', 'keywords']
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[1][1].list;
  }

  async getInboxUpdates(options: {
    sinceQueryState?: string;
    mailboxId?: string;
    limit?: number;
  } = {}): Promise<{
    queryState: string;
    added: any[];
    removed: string[];
    total: number | null;
    isFullQuery: boolean;
  }> {
    const session = await this.getSession();
    const limit = options.limit || 100;

    // Auto-discover Inbox if mailboxId not provided
    let mailboxId = options.mailboxId;
    if (!mailboxId) {
      const mailboxes = await this.getMailboxes();
      const inbox = mailboxes.find((mb: any) => mb.role === 'inbox');
      if (!inbox) {
        throw new Error('Could not find Inbox mailbox');
      }
      mailboxId = inbox.id;
    }

    const filter = { inMailbox: mailboxId };
    const sort = [{ property: 'receivedAt', isAscending: false }];

    // Incremental path: use Email/queryChanges
    if (options.sinceQueryState) {
      try {
        const request: JmapRequest = {
          using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
          methodCalls: [
            ['Email/queryChanges', {
              accountId: session.accountId,
              filter,
              sort,
              sinceQueryState: options.sinceQueryState,
              maxChanges: limit,
              calculateTotal: true,
            }, 'queryChanges'],
          ]
        };

        const response = await this.makeRequest(request);
        const changesResult = response.methodResponses[0][1];

        // Check for cannotCalculateChanges error
        if (changesResult.type === 'cannotCalculateChanges') {
          // Fall through to full query below
        } else {
          const addedIds = (changesResult.added || []).map((entry: any) => entry.id);
          const removedIds = (changesResult.removed || []);

          // Fetch full email objects for added IDs
          let addedEmails: any[] = [];
          if (addedIds.length > 0) {
            const getRequest: JmapRequest = {
              using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
              methodCalls: [
                ['Email/get', {
                  accountId: session.accountId,
                  ids: addedIds,
                  properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview', 'hasAttachment', 'keywords']
                }, 'emails']
              ]
            };
            const getResponse = await this.makeRequest(getRequest);
            addedEmails = getResponse.methodResponses[0][1].list;
          }

          return {
            queryState: changesResult.newQueryState,
            added: addedEmails,
            removed: removedIds,
            total: changesResult.total ?? null,
            isFullQuery: false,
          };
        }
      } catch (error: any) {
        // If the error is cannotCalculateChanges, fall through to full query
        if (!error?.message?.includes('cannotCalculateChanges')) {
          // For other errors, also fall through gracefully
        }
      }
    }

    // Full query path: Email/query + Email/get via backreference
    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter,
          sort,
          limit,
          calculateTotal: true,
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview', 'hasAttachment', 'keywords']
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    const queryResult = response.methodResponses[0][1];
    const emails = response.methodResponses[1][1].list;

    return {
      queryState: queryResult.queryState,
      added: emails,
      removed: [],
      total: queryResult.total ?? null,
      isFullQuery: true,
    };
  }

  async getEmailById(id: string): Promise<any> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [id],
          properties: ['id', 'subject', 'from', 'replyTo', 'to', 'cc', 'bcc', 'receivedAt', 'preview', 'textBody', 'htmlBody', 'attachments', 'bodyValues', 'messageId', 'inReplyTo', 'references', 'threadId', 'keywords', 'mailboxIds'],
          // cid + disposition are needed so callers preserving attachments (e.g. updateDraft)
          // can re-reference inline cid: images correctly.
          bodyProperties: ['partId', 'blobId', 'type', 'size', 'name', 'cid', 'disposition'],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        }, 'email']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notFound && result.notFound.includes(id)) {
      throw new Error(`Email with ID '${id}' not found`);
    }

    const email = result.list[0];
    if (!email) {
      throw new Error(`Email with ID '${id}' not found or not accessible`);
    }

    return email;
  }

  async getIdentities(): Promise<any[]> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:submission'],
      methodCalls: [
        ['Identity/get', {
          accountId: session.accountId
        }, 'identities']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[0][1].list;
  }

  /**
   * Which of `addresses` appear as an exact To/CC/BCC recipient of a message
   * the user actually sent: in the Sent mailbox, without the `$draft` keyword,
   * and from one of `identityEmails` (already folded with `foldAddress`). JMAP
   * address filters match substrings, so each candidate is fetched and
   * re-checked.
   */
  async findPreviouslySentRecipients(addresses: string[], identityEmails: Set<string>): Promise<Set<string>> {
    const wanted = [...new Set(addresses.map(foldAddress).filter(Boolean))];
    const found = new Set<string>();
    if (wanted.length === 0 || identityEmails.size === 0) return found;

    const mailboxes = await this.getMailboxes();
    const sent = mailboxes.find((m: any) => m.role === 'sent');
    if (!sent) return found;

    const session = await this.getSession();
    const methodCalls: JmapRequest['methodCalls'] = [];
    wanted.forEach((address, i) => {
      methodCalls.push(['Email/query', {
        accountId: session.accountId,
        filter: {
          operator: 'AND',
          conditions: [
            { inMailbox: sent.id },
            { notKeyword: '$draft' },
            { operator: 'OR', conditions: [{ to: address }, { cc: address }, { bcc: address }] },
          ],
        },
        sort: [{ property: 'receivedAt', isAscending: false }],
        limit: 20,
      }, `q${i}`]);
      methodCalls.push(['Email/get', {
        accountId: session.accountId,
        '#ids': { resultOf: `q${i}`, name: 'Email/query', path: '/ids' },
        properties: ['from', 'to', 'cc', 'bcc', 'keywords'],
      }, `g${i}`]);
    });

    const response = await this.makeRequest({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls,
    });

    const matches = (entries: any, set: (value: string) => boolean): boolean =>
      Array.isArray(entries) &&
      entries.some((entry: any) => typeof entry?.email === 'string' && set(foldAddress(entry.email)));

    wanted.forEach((address, i) => {
      const get = response.methodResponses.find((r: any) => r[2] === `g${i}`);
      if (!get || get[0] === 'error') {
        throw new Error(`Sent-mailbox recipient lookup failed for one address`);
      }
      for (const email of get[1].list ?? []) {
        // A draft or a received message in Sent is not evidence the user wrote to anyone.
        if (email?.keywords?.$draft === true) continue;
        if (!matches(email?.from, (from) => identityEmails.has(from))) continue;
        if (['to', 'cc', 'bcc'].some((field) => matches(email[field], (to) => to === address))) {
          found.add(address);
        }
      }
    });
    return found;
  }

  /**
   * Throw when `mailboxId` is the Sent mailbox. Sent must only hold mail the
   * user sent: inline reply approval treats its recipients as known contacts.
   */
  async assertNotSentMailbox(mailboxId: string): Promise<void> {
    const mailboxes = await this.getMailboxes();
    if (mailboxes.some((m: any) => m.id === mailboxId && m.role === 'sent')) {
      throw new Error(SENT_MOVE_REFUSED);
    }
  }

  async getDefaultIdentity(): Promise<any> {
    const identities = await this.getIdentities();
    return identities.find((id: any) => id.mayDelete === false) || identities[0];
  }

  async createDraft(email: {
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    textBody?: string;
    htmlBody?: string;
    from?: string;
    attachments?: AttachmentInput[];
    /** Blobs already in this account (e.g. a forwarded email's attachments), re-referenced without re-upload. */
    existingAttachments?: JmapEmailAttachment[];
    inReplyTo?: string[];
    references?: string[];
  }): Promise<string> {
    const session = await this.getSession();

    const identities = await this.getIdentities();
    if (!identities || identities.length === 0) {
      throw new Error('No sending identities found');
    }

    let selectedIdentity;
    if (email.from) {
      selectedIdentity = identities.find(id =>
        id.email.toLowerCase() === email.from?.toLowerCase()
      );
      if (!selectedIdentity) {
        throw new Error('From address is not verified for sending. Choose one of your verified identities.');
      }
    } else {
      selectedIdentity = identities.find(id => id.mayDelete === false) || identities[0];
    }

    const fromEmail = selectedIdentity.email;

    const mailboxes = await this.getMailboxes();
    const draftsMailbox = mailboxes.find(mb => mb.role === 'drafts') || mailboxes.find(mb => mb.name.toLowerCase().includes('draft'));

    if (!draftsMailbox) {
      throw new Error('Could not find Drafts mailbox');
    }

    if (!email.textBody && !email.htmlBody) {
      throw new Error('Either textBody or htmlBody must be provided');
    }

    // Upload attachments (validates and uploads in parallel)
    const uploadedAttachments = await this.uploadAttachments(email.attachments);

    const draftsMailboxIds: Record<string, boolean> = {};
    draftsMailboxIds[draftsMailbox.id] = true;

    const emailObject: JmapEmailObject = {
      mailboxIds: draftsMailboxIds,
      keywords: { $draft: true },
      from: [{ email: fromEmail }],
      to: email.to.map(addr => ({ email: addr })),
      cc: email.cc?.map(addr => ({ email: addr })) || [],
      bcc: email.bcc?.map(addr => ({ email: addr })) || [],
      subject: email.subject,
      textBody: email.textBody ? [{ partId: 'text', type: 'text/plain' }] : undefined,
      htmlBody: email.htmlBody ? [{ partId: 'html', type: 'text/html' }] : undefined,
      bodyValues: {
        ...(email.textBody && { text: { value: email.textBody } }),
        ...(email.htmlBody && { html: { value: email.htmlBody } })
      },
      ...(email.inReplyTo && { inReplyTo: email.inReplyTo }),
      ...(email.references && { references: email.references }),
    };

    // Add uploaded attachments plus any existing blobs being carried over
    const allAttachments = [
      ...(email.existingAttachments || []),
      ...this.toJmapAttachments(uploadedAttachments),
    ];
    if (allAttachments.length > 0) {
      emailObject.attachments = allAttachments;
    }

    // Only Email/set - no EmailSubmission/set (that's what makes it a draft)
    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          create: { draft: emailObject }
        }, 'createDraft']
      ]
    };

    const response = await this.makeRequest(request);

    const emailResult = response.methodResponses[0][1];
    if (emailResult.notCreated && emailResult.notCreated.draft) {
      const error = emailResult.notCreated.draft;
      throw new Error(`Failed to create draft: ${error.type || 'unknown error'}. ${error.description || ''}`);
    }

    return emailResult.created?.draft?.id || 'unknown';
  }

  /** Load the exact send-relevant contents of a Fastmail draft for approval binding. */
  async getDraftApprovalSnapshot(draftId: string): Promise<SendApprovalSnapshot> {
    const session = await this.getSession();
    const response = await this.makeRequest({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [draftId],
          properties: [
            'id', 'blobId', 'keywords', 'from', 'to', 'cc', 'bcc', 'subject',
            'textBody', 'htmlBody', 'bodyValues', 'attachments',
            'inReplyTo', 'references',
          ],
          bodyProperties: ['partId', 'blobId', 'size', 'name', 'type', 'cid'],
          fetchAllBodyValues: true,
          maxBodyValueBytes: 10_000_000,
        }, 'getApprovalDraft'],
      ],
    });
    const draft = response.methodResponses[0][1].list?.[0];
    if (!draft) throw new DraftGoneError(`Draft not found: ${draftId}`);
    if (draft.keywords?.$draft !== true) throw new DraftGoneError('Email is no longer a draft');
    if (!draft.blobId) throw new Error('Draft has no immutable raw-message identifier');

    const bodyText = (parts: any[] | undefined) => (parts || [])
      .map((part) => draft.bodyValues?.[part.partId]?.value || '')
      .join('\n');

    return {
      // RFC 8621 defines blobId as an immutable identifier for the raw RFC 5322
      // octets. Binding it covers every header, address display name, MIME part,
      // and disposition, including fields not rendered in the friendly preview.
      blobId: draft.blobId,
      from: draft.from?.[0]?.email || '',
      to: (draft.to || []).map((address: any) => address.email),
      cc: (draft.cc || []).map((address: any) => address.email),
      bcc: (draft.bcc || []).map((address: any) => address.email),
      subject: draft.subject || '',
      textBody: bodyText(draft.textBody),
      htmlBody: bodyText(draft.htmlBody),
      attachments: allAttachments(draft).map((attachment: any) => ({
        blobId: attachment.blobId || '',
        name: attachment.name || '',
        type: attachment.type || 'application/octet-stream',
        size: attachment.size || 0,
        ...(attachment.cid ? { cid: attachment.cid } : {}),
      })),
      inReplyTo: draft.inReplyTo || [],
      references: draft.references || [],
      truncated: [...(draft.textBody || []), ...(draft.htmlBody || [])]
        .some((part: any) => draft.bodyValues?.[part.partId]?.isTruncated === true),
    };
  }

  /** Submit an existing, already-reviewed draft and move it to Sent. */
  async submitDraft(draftId: string, expectedPayloadDigest?: string): Promise<string> {
    const session = await this.getSession();
    const snapshot = await this.getDraftApprovalSnapshot(draftId);
    if (expectedPayloadDigest) {
      const currentDigest = await digestSendSnapshot(snapshot);
      if (snapshot.truncated || currentDigest !== expectedPayloadDigest) {
        throw new Error('Draft changed after approval; refusing to submit it');
      }
    }
    if (!snapshot.from) throw new Error('Draft has no sender identity');

    const identities = await this.getIdentities();
    const selectedIdentity = identities.find((identity) =>
      identity.email.toLowerCase() === snapshot.from.toLowerCase()
    );
    if (!selectedIdentity) throw new Error('Draft sender is not a verified identity');

    const recipients = [...snapshot.to, ...snapshot.cc, ...snapshot.bcc];
    if (recipients.length === 0) throw new Error('Draft has no recipients');

    const mailboxes = await this.getMailboxes();
    const sentMailbox = mailboxes.find((mailbox) => mailbox.role === 'sent')
      || mailboxes.find((mailbox) => mailbox.name.toLowerCase().includes('sent'));
    if (!sentMailbox) throw new Error('Could not find Sent mailbox');

    // JMAP Email content and blobId are immutable. Editing a draft creates a new
    // Email id; only mailboxIds and keywords can change on this id. The digest
    // check above therefore remains valid through EmailSubmission/set. If this
    // Email is destroyed concurrently, Fastmail rejects the submission instead.

    const response = await this.makeRequest({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
      methodCalls: [
        ['EmailSubmission/set', {
          accountId: session.accountId,
          create: {
            submission: {
              emailId: draftId,
              identityId: selectedIdentity.id,
              envelope: {
                mailFrom: { email: snapshot.from },
                rcptTo: recipients.map((email) => ({ email })),
              },
            },
          },
          onSuccessUpdateEmail: {
            '#submission': {
              mailboxIds: { [sentMailbox.id]: true },
              keywords: { $seen: true },
            },
          },
        }, 'submitDraft'],
      ],
    });
    const result = response.methodResponses[0][1];
    if (result.notCreated?.submission) {
      const error = result.notCreated.submission;
      throw new Error(`Failed to submit draft: ${error.type || 'unknown'}. ${error.description || ''}`);
    }
    return result.created?.submission?.id || 'unknown';
  }

  /**
   * Find an email by its RFC5322 Message-ID header value (the bare id, no angle
   * brackets — same form as the `messageId`/`inReplyTo` fields JMAP returns).
   * Used to locate the source of a reply draft so its quote can be regenerated.
   * Returns the first match (with full text + HTML body values) or null.
   */
  async getEmailByMessageId(messageId: string): Promise<any | null> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter: { header: ['Message-Id', messageId] },
          limit: 1,
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'receivedAt', 'textBody', 'htmlBody', 'bodyValues', 'messageId', 'references'],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        }, 'source'],
      ],
    };

    const response = await this.makeRequest(request);
    const list = response.methodResponses[1][1].list;
    return list && list.length > 0 ? list[0] : null;
  }

  /**
   * Edit the body of an existing draft. JMAP email bodies are immutable — the only
   * mutable Email properties are `keywords` and `mailboxIds` — so "editing" a draft
   * means creating a replacement with the new body and destroying the original. The
   * new draft therefore gets a NEW id, which is returned.
   *
   * Everything except the body is preserved from the existing draft: recipients,
   * subject, From identity, threading headers (inReplyTo/references), mailboxes, and
   * existing attachments (re-referenced by blobId). New attachments are uploaded
   * and appended to the replacement draft. Callers pass the final
   * text/HTML body (any reply quote already appended), matching createDraft's contract.
   *
   * The create runs first as its own request; the destroy only runs once we have a
   * valid replacement, so a failed create can never lose the draft's content. If the
   * destroy then fails, the new draft is still good and we surface the leftover
   * duplicate rather than silently leaving two copies.
   */
  async updateDraft(params: {
    draftId: string;
    textBody?: string;
    htmlBody?: string;
    draft?: any;
    attachments?: AttachmentInput[];
  }): Promise<string> {
    const session = await this.getSession();

    if (!params.textBody && !params.htmlBody) {
      throw new Error('Either textBody or htmlBody must be provided');
    }

    // Reuse a draft the caller already fetched (getEmailById) to avoid a redundant
    // Email/get; fall back to fetching when called standalone.
    const existing = params.draft ?? await this.getEmailById(params.draftId);
    if (!existing) {
      throw new Error(`Draft not found: ${params.draftId}`);
    }

    // Guard: only edit true drafts. Destroying a sent or received message would be
    // destructive, so refuse anything without the $draft keyword.
    if (existing.keywords?.$draft !== true) {
      throw new Error(`Email ${params.draftId} is not a draft — refusing to edit. Only messages in Drafts (with the $draft keyword) can be edited.`);
    }

    const emailObject: JmapEmailObject = {
      mailboxIds: existing.mailboxIds,
      keywords: existing.keywords || { $draft: true },
      from: existing.from || undefined,
      to: existing.to || [],
      cc: existing.cc || [],
      bcc: existing.bcc || [],
      subject: existing.subject || '',
      textBody: params.textBody ? [{ partId: 'text', type: 'text/plain' }] : undefined,
      htmlBody: params.htmlBody ? [{ partId: 'html', type: 'text/html' }] : undefined,
      bodyValues: {
        ...(params.textBody && { text: { value: params.textBody } }),
        ...(params.htmlBody && { html: { value: params.htmlBody } }),
      },
      ...(existing.inReplyTo && { inReplyTo: existing.inReplyTo }),
      ...(existing.references && { references: existing.references }),
    };

    // Preserve attachments (including inline cid: images) by blobId.
    const existingAttachments = allAttachments(existing).map((att: JmapEmailAttachment) => ({
      blobId: att.blobId,
      type: att.type,
      name: att.name,
      ...(att.cid && { cid: att.cid }),
      ...(att.disposition && { disposition: att.disposition }),
    }));
    const uploadedAttachments = await this.uploadAttachments(params.attachments);
    const draftAttachments = [...existingAttachments, ...this.toJmapAttachments(uploadedAttachments)];
    if (draftAttachments.length > 0) {
      emailObject.attachments = draftAttachments;
    }

    // 1. Create the replacement draft first — never destroy before we have a good copy.
    const createResponse = await this.makeRequest({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          create: { draft: emailObject },
        }, 'createDraft'],
      ],
    });

    const createResult = createResponse.methodResponses[0][1];
    if (createResult.notCreated?.draft) {
      const error = createResult.notCreated.draft;
      throw new Error(`Failed to update draft: ${error.type || 'unknown error'}. ${error.description || ''}`);
    }
    const newId = createResult.created?.draft?.id;
    if (!newId) {
      throw new Error('Draft update did not return a new draft id');
    }

    // 2. Destroy the old draft. The replacement already exists, so a failure here means
    // a recoverable duplicate — surface it rather than losing anything.
    const destroyResponse = await this.makeRequest({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          destroy: [params.draftId],
        }, 'destroyOldDraft'],
      ],
    });

    const destroyResult = destroyResponse.methodResponses[0][1];
    if (destroyResult.notDestroyed?.[params.draftId]) {
      const error = destroyResult.notDestroyed[params.draftId];
      throw new Error(`Updated draft created as ${newId}, but the old draft ${params.draftId} could not be removed (${error.type || 'unknown'}). You now have two drafts — delete ${params.draftId} manually.`);
    }

    return newId;
  }

  async sendEmail(email: {
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    textBody?: string;
    htmlBody?: string;
    from?: string;
    mailboxId?: string;
    attachments?: AttachmentInput[];
    /** Blobs already in this account (e.g. a forwarded email's attachments), re-referenced without re-upload. */
    existingAttachments?: JmapEmailAttachment[];
    inReplyTo?: string[];
    references?: string[];
  }): Promise<string> {
    const session = await this.getSession();

    const identities = await this.getIdentities();
    if (!identities || identities.length === 0) {
      throw new Error('No sending identities found');
    }

    let selectedIdentity;
    if (email.from) {
      selectedIdentity = identities.find(id =>
        id.email.toLowerCase() === email.from?.toLowerCase()
      );
      if (!selectedIdentity) {
        throw new Error('From address is not verified for sending. Choose one of your verified identities.');
      }
    } else {
      selectedIdentity = identities.find(id => id.mayDelete === false) || identities[0];
    }

    const fromEmail = selectedIdentity.email;

    const mailboxes = await this.getMailboxes();
    const draftsMailbox = mailboxes.find(mb => mb.role === 'drafts') || mailboxes.find(mb => mb.name.toLowerCase().includes('draft'));
    const sentMailbox = mailboxes.find(mb => mb.role === 'sent') || mailboxes.find(mb => mb.name.toLowerCase().includes('sent'));

    if (!draftsMailbox) {
      throw new Error('Could not find Drafts mailbox to save email');
    }
    if (!sentMailbox) {
      throw new Error('Could not find Sent mailbox to move email after sending');
    }

    const initialMailboxId = email.mailboxId || draftsMailbox.id;

    if (!email.textBody && !email.htmlBody) {
      throw new Error('Either textBody or htmlBody must be provided');
    }

    // Upload attachments (validates and uploads in parallel)
    const uploadedAttachments = await this.uploadAttachments(email.attachments);

    const initialMailboxIds: Record<string, boolean> = {};
    initialMailboxIds[initialMailboxId] = true;

    const sentMailboxIds: Record<string, boolean> = {};
    sentMailboxIds[sentMailbox.id] = true;

    const emailObject: JmapEmailObject = {
      mailboxIds: initialMailboxIds,
      keywords: { $draft: true },
      from: [{ email: fromEmail }],
      to: email.to.map(addr => ({ email: addr })),
      cc: email.cc?.map(addr => ({ email: addr })) || [],
      bcc: email.bcc?.map(addr => ({ email: addr })) || [],
      subject: email.subject,
      textBody: email.textBody ? [{ partId: 'text', type: 'text/plain' }] : undefined,
      htmlBody: email.htmlBody ? [{ partId: 'html', type: 'text/html' }] : undefined,
      bodyValues: {
        ...(email.textBody && { text: { value: email.textBody } }),
        ...(email.htmlBody && { html: { value: email.htmlBody } })
      },
      ...(email.inReplyTo && { inReplyTo: email.inReplyTo }),
      ...(email.references && { references: email.references }),
    };

    // Add uploaded attachments plus any existing blobs being carried over
    const allAttachments = [
      ...(email.existingAttachments || []),
      ...this.toJmapAttachments(uploadedAttachments),
    ];
    if (allAttachments.length > 0) {
      emailObject.attachments = allAttachments;
    }

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          create: { draft: emailObject }
        }, 'createEmail'],
        ['EmailSubmission/set', {
          accountId: session.accountId,
          create: {
            submission: {
              emailId: '#draft',
              identityId: selectedIdentity.id,
              envelope: {
                mailFrom: { email: fromEmail },
                rcptTo: [...email.to, ...(email.cc || []), ...(email.bcc || [])]
                  .map(addr => ({ email: addr }))
              }
            }
          },
          onSuccessUpdateEmail: {
            '#submission': {
              mailboxIds: sentMailboxIds,
              keywords: { $seen: true }
            }
          }
        }, 'submitEmail']
      ]
    };

    const response = await this.makeRequest(request);

    const emailResult = response.methodResponses[0][1];
    if (emailResult.notCreated && emailResult.notCreated.draft) {
      const error = emailResult.notCreated.draft;
      throw new Error(`Failed to create email: ${error.type || 'unknown error'}. ${error.description || ''}`);
    }

    const submissionResult = response.methodResponses[1][1];
    if (submissionResult.notCreated && submissionResult.notCreated.submission) {
      const error = submissionResult.notCreated.submission;
      throw new Error(`Failed to submit email: ${error.type || 'unknown error'}. ${error.description || ''}`);
    }

    return submissionResult.created?.submission?.id || 'unknown';
  }

  /**
   * Prepare a copy of an existing email as a draft. Equivalent to Fastmail's
   * "Send a copy..." menu item — preserves the original email's subject, body,
   * MIME parts, and embedded images. The SMTP envelope is changed to route to the
   * new recipient(s), and the From header is rewritten to a verified identity (Fastmail
   * rejects submissions whose From header doesn't match an identity the user owns).
   *
   * Implementation:
   *   1. Email/get the source email with its full bodyStructure + bodyValues.
   *   2. Email/set/create a clone in Drafts that re-uses the source's body parts
   *      (HTML and text) and inline-image attachments by blobId — no new uploads.
   *   3. Leave the clone in Drafts so the approval flow can review and submit it.
   *
   * Result: the recipient sees an email with the original Subject and body content,
   * From the user's verified address. Any cid: image references inside the HTML body
   * resolve correctly because the underlying attachment blobs are re-referenced.
   */
  async createCopyDraft(params: {
    emailId: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    from?: string;
  }): Promise<string> {
    const session = await this.getSession();

    const identities = await this.getIdentities();
    if (!identities || identities.length === 0) {
      throw new Error('No sending identities found');
    }

    let selectedIdentity;
    if (params.from) {
      selectedIdentity = identities.find(id =>
        id.email.toLowerCase() === params.from?.toLowerCase()
      );
      if (!selectedIdentity) {
        throw new Error('From address is not verified for sending. Choose one of your verified identities.');
      }
    } else {
      selectedIdentity = identities.find(id => id.mayDelete === false) || identities[0];
    }
    const fromEmail = selectedIdentity.email;

    // 1. Load the source email with body + attachments
    const sourceRequest: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [params.emailId],
          properties: [
            'subject',
            'bodyStructure',
            'bodyValues',
            'textBody',
            'htmlBody',
            'attachments',
          ],
          bodyProperties: ['partId', 'blobId', 'size', 'name', 'type', 'charset', 'disposition', 'cid'],
          fetchAllBodyValues: true,
          // Bound Worker memory use. JMAP marks larger values as truncated,
          // and the check below then fails before any draft is created.
          maxBodyValueBytes: 10 * 1024 * 1024,
        }, 'getSource'],
      ],
    };
    const sourceResponse = await this.makeRequest(sourceRequest);
    const source = sourceResponse.methodResponses[0][1].list?.[0];
    if (!source) {
      throw new Error(`Source email not found: ${params.emailId}`);
    }
    if (Object.values(source.bodyValues || {}).some((value: any) => value?.isTruncated === true)) {
      throw new Error('Source email body is too large to copy safely; no draft was created');
    }

    // Find the Drafts mailbox
    const mailboxes = await this.getMailboxes();
    const draftsMailbox = mailboxes.find(mb => mb.role === 'drafts')
      || mailboxes.find(mb => mb.name.toLowerCase().includes('draft'));
    if (!draftsMailbox) throw new Error('Could not find Drafts mailbox');

    // 2. Build the clone: re-use source's body parts and attachments by reference
    const draftMailboxIds: Record<string, boolean> = { [draftsMailbox.id]: true };

    // textBody must NOT contain text/html parts on Email/set, even though Fastmail's
    // Email/get returns the HTML blob in both textBody and htmlBody for HTML-only
    // newsletters (Verge/Sailthru, MailerLite, etc.). Sending text/html in textBody
    // fails the clone with `invalidProperties`. Keep only true text/* parts that aren't
    // text/html — usually empty for HTML-only emails, in which case textBody is omitted.
    const textBodyParts = (source.textBody || [])
      .filter((p: any) => p.type !== 'text/html' && !isMediaPart(p))
      .map((p: any) => ({ partId: p.partId, type: p.type }));

    const cloneEmail: JmapEmailObject = {
      mailboxIds: draftMailboxIds,
      keywords: { $draft: true },
      from: [{ email: fromEmail }],
      to: params.to.map(e => ({ email: e })),
      cc: params.cc?.map(e => ({ email: e })) || [],
      bcc: params.bcc?.map(e => ({ email: e })) || [],
      subject: source.subject,
      ...(textBodyParts.length > 0 && { textBody: textBodyParts }),
      htmlBody: (source.htmlBody || []).filter((p: any) => !isMediaPart(p)).map((p: any) => ({ partId: p.partId, type: p.type })),
      bodyValues: source.bodyValues || {},
    };

    // Preserve attachments (including inline cid: images) by blobId — no re-upload needed
    const sourceAttachments = allAttachments(source);
    if (sourceAttachments.length > 0) {
      cloneEmail.attachments = sourceAttachments.map((att: any) => ({
        blobId: att.blobId,
        type: att.type,
        name: att.name,
        ...(att.cid && { cid: att.cid }),
        ...(att.disposition && { disposition: att.disposition }),
      }));
    }

    // 3. Create the clone as a draft. Submission happens only after approval.
    const createRequest: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          create: { clone: cloneEmail },
        }, 'createClone'],
      ],
    };

    const createResponse = await this.makeRequest(createRequest);
    const cloneResult = createResponse.methodResponses[0][1];
    if (cloneResult.notCreated?.clone) {
      const err = cloneResult.notCreated.clone;
      throw new Error(`Failed to clone email: ${err.type || 'unknown'}. ${err.description || ''}`);
    }
    return cloneResult.created?.clone?.id || 'unknown';
  }

  /** Backward-compatible direct send built from the draft preparation primitives. */
  async sendCopy(params: {
    emailId: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    from?: string;
  }): Promise<string> {
    const draftId = await this.createCopyDraft(params);
    return this.submitDraft(draftId);
  }

  async searchEmails(query: string, limit: number = 20): Promise<any[]> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter: { text: query },
          sort: [{ property: 'receivedAt', isAscending: false }],
          limit
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview', 'hasAttachment', 'keywords']
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[1][1].list;
  }

  async getRecentEmails(limit: number = 10, mailboxName: string = 'inbox'): Promise<any[]> {
    const session = await this.getSession();

    const mailboxes = await this.getMailboxes();
    const targetMailbox = mailboxes.find(mb =>
      mb.role === mailboxName.toLowerCase() ||
      mb.name.toLowerCase().includes(mailboxName.toLowerCase())
    );

    if (!targetMailbox) {
      throw new Error(`Could not find mailbox: ${mailboxName}`);
    }

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter: { inMailbox: targetMailbox.id },
          sort: [{ property: 'receivedAt', isAscending: false }],
          limit: Math.min(limit, 50)
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview', 'hasAttachment', 'keywords']
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[1][1].list;
  }

  async markEmailRead(emailId: string, read: boolean = true): Promise<void> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: {
            [emailId]: {
              'keywords/$seen': read ? true : null
            }
          }
        }, 'updateEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && result.notUpdated[emailId]) {
      throw new Error(`Failed to mark email as ${read ? 'read' : 'unread'}.`);
    }
  }

  async flagEmail(emailId: string, flagged: boolean = true): Promise<void> {
    const session = await this.getSession();

    // Use JMAP PatchObject path syntax to update keyword without fetching first
    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: {
            [emailId]: {
              ['keywords/$flagged']: flagged ? true : null
            }
          }
        }, 'flagEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && result.notUpdated[emailId]) {
      const error = result.notUpdated[emailId];
      if (error.type === 'notFound') {
        throw new Error(`Email with ID '${emailId}' not found`);
      }
      throw new Error(`Failed to ${flagged ? 'flag' : 'unflag'} email: ${error.description || error.type}`);
    }
  }

  async bulkFlag(emailIds: string[], flagged: boolean = true): Promise<{ processed: number; failed: Array<{ id: string; error: string }> }> {
    const session = await this.getSession();

    // Use JMAP PatchObject path syntax to update keywords in single request
    const updates: Record<string, any> = {};
    emailIds.forEach(id => {
      updates[id] = { ['keywords/$flagged']: flagged ? true : null };
    });

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: updates
        }, 'bulkFlag']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    // Extract all failures from notUpdated response
    const failed: Array<{ id: string; error: string }> = [];
    if (result.notUpdated) {
      for (const [id, error] of Object.entries(result.notUpdated as Record<string, any>)) {
        failed.push({ id, error: error.type || 'unknown' });
      }
    }

    const processedCount = emailIds.length - failed.length;
    return { processed: processedCount, failed };
  }

  async deleteEmail(emailId: string): Promise<void> {
    const session = await this.getSession();

    const mailboxes = await this.getMailboxes();
    const trashMailbox = mailboxes.find(mb => mb.role === 'trash') || mailboxes.find(mb => mb.name.toLowerCase().includes('trash'));

    if (!trashMailbox) {
      throw new Error('Could not find Trash mailbox');
    }

    const trashMailboxIds: Record<string, boolean> = {};
    trashMailboxIds[trashMailbox.id] = true;

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: {
            [emailId]: {
              mailboxIds: trashMailboxIds
            }
          }
        }, 'moveToTrash']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && result.notUpdated[emailId]) {
      throw new Error('Failed to delete email.');
    }
  }

  async moveEmail(emailId: string, targetMailboxId: string): Promise<void> {
    await this.assertNotSentMailbox(targetMailboxId);
    const session = await this.getSession();

    const targetMailboxIds: Record<string, boolean> = {};
    targetMailboxIds[targetMailboxId] = true;

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: {
            [emailId]: {
              mailboxIds: targetMailboxIds
            }
          }
        }, 'moveEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && result.notUpdated[emailId]) {
      throw new Error('Failed to move email.');
    }
  }

  async getEmailAttachments(emailId: string): Promise<any[]> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [emailId],
          properties: ['attachments']
        }, 'getAttachments']
      ]
    };

    const response = await this.makeRequest(request);
    const email = response.methodResponses[0][1].list[0];
    return email?.attachments || [];
  }

  async downloadAttachment(emailId: string, attachmentId: string): Promise<string> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [emailId],
          properties: ['attachments', 'bodyValues'],
          bodyProperties: ['partId', 'blobId', 'size', 'name', 'type']
        }, 'getEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const email = response.methodResponses[0][1].list[0];

    if (!email) {
      throw new Error('Email not found');
    }

    let attachment = email.attachments?.find((att: any) =>
      att.partId === attachmentId || att.blobId === attachmentId
    );

    if (!attachment && !isNaN(parseInt(attachmentId))) {
      const index = parseInt(attachmentId);
      attachment = email.attachments?.[index];
    }

    if (!attachment) {
      throw new Error('Attachment not found.');
    }

    const downloadUrl = session.downloadUrl;
    if (!downloadUrl) {
      throw new Error('Download capability not available in session');
    }

    const url = downloadUrl
      .replace('{accountId}', session.accountId)
      .replace('{blobId}', attachment.blobId)
      .replace('{type}', encodeURIComponent(attachment.type || 'application/octet-stream'))
      .replace('{name}', encodeURIComponent(attachment.name || 'attachment'));

    return url;
  }

  async getAttachmentMetadata(emailId: string, attachmentId: string): Promise<AttachmentMetadata> {
    const session = await this.getSession();

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [emailId],
          properties: ['attachments'],
          bodyProperties: ['partId', 'blobId', 'size', 'name', 'type']
        }, 'getEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notFound && result.notFound.includes(emailId)) {
      throw new Error(`Email with ID '${emailId}' not found`);
    }

    const email = result.list[0];
    if (!email) {
      throw new Error(`Email with ID '${emailId}' not found or not accessible`);
    }

    let attachment = email.attachments?.find((att: any) =>
      att.partId === attachmentId || att.blobId === attachmentId
    );

    if (!attachment && !isNaN(parseInt(attachmentId))) {
      const index = parseInt(attachmentId);
      attachment = email.attachments?.[index];
    }

    if (!attachment) {
      throw new Error(`Attachment '${attachmentId}' not found in email. Use get_email_attachments to see available attachments.`);
    }

    const downloadUrlTemplate = session.downloadUrl;
    if (!downloadUrlTemplate) {
      throw new Error('Download capability not available in session');
    }

    const downloadUrl = downloadUrlTemplate
      .replace('{accountId}', session.accountId)
      .replace('{blobId}', attachment.blobId)
      .replace('{type}', encodeURIComponent(attachment.type || 'application/octet-stream'))
      .replace('{name}', encodeURIComponent(attachment.name || 'attachment'));

    return {
      filename: attachment.name || 'attachment',
      mimeType: attachment.type || 'application/octet-stream',
      size: attachment.size,
      blobId: attachment.blobId,
      downloadUrl
    };
  }

  async fetchAttachmentContent(emailId: string, attachmentId: string): Promise<AttachmentContent> {
    const session = await this.getSession();

    // First, get the email with attachment metadata
    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/get', {
          accountId: session.accountId,
          ids: [emailId],
          properties: ['attachments'],
          bodyProperties: ['partId', 'blobId', 'size', 'name', 'type']
        }, 'getEmail']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notFound && result.notFound.includes(emailId)) {
      throw new Error(`Email with ID '${emailId}' not found`);
    }

    const email = result.list[0];
    if (!email) {
      throw new Error(`Email with ID '${emailId}' not found or not accessible`);
    }

    // Find the attachment by partId, blobId, or index
    let attachment = email.attachments?.find((att: any) =>
      att.partId === attachmentId || att.blobId === attachmentId
    );

    if (!attachment && !isNaN(parseInt(attachmentId))) {
      const index = parseInt(attachmentId);
      attachment = email.attachments?.[index];
    }

    if (!attachment) {
      throw new Error(`Attachment '${attachmentId}' not found in email. Use get_email_attachments to see available attachments.`);
    }

    // Check size limit
    if (attachment.size > MAX_ATTACHMENT_SIZE) {
      throw new Error(
        `Attachment is too large (${Math.round(attachment.size / 1024 / 1024)}MB). ` +
        `Maximum size is ${MAX_ATTACHMENT_SIZE / 1024 / 1024}MB. ` +
        `Use urlOnly=true to get the download URL instead.`
      );
    }

    // Build the download URL from session template
    const downloadUrl = session.downloadUrl;
    if (!downloadUrl) {
      throw new Error('Download capability not available in session');
    }

    const url = downloadUrl
      .replace('{accountId}', session.accountId)
      .replace('{blobId}', attachment.blobId)
      .replace('{type}', encodeURIComponent(attachment.type || 'application/octet-stream'))
      .replace('{name}', encodeURIComponent(attachment.name || 'attachment'));

    // Fetch the actual blob content using the same auth token
    const blobResponse = await fetch(url, {
      method: 'GET',
      headers: this.auth.getAuthHeaders()
    });

    if (!blobResponse.ok) {
      throw new Error(`Failed to download attachment: HTTP ${blobResponse.status} ${blobResponse.statusText}`);
    }

    // Convert to base64
    const arrayBuffer = await blobResponse.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);

    // Convert to base64 using btoa with binary string
    let binaryString = '';
    for (let i = 0; i < uint8Array.length; i++) {
      binaryString += String.fromCharCode(uint8Array[i]);
    }
    const base64Content = btoa(binaryString);

    return {
      filename: attachment.name || 'attachment',
      mimeType: attachment.type || 'application/octet-stream',
      size: attachment.size,
      blobId: attachment.blobId,
      content: base64Content
    };
  }

  async advancedSearch(filters: {
    query?: string;
    from?: string;
    to?: string;
    subject?: string;
    hasAttachment?: boolean;
    isUnread?: boolean;
    mailboxId?: string;
    after?: string;
    before?: string;
    limit?: number;
  }): Promise<any[]> {
    const session = await this.getSession();

    const filter: any = {};

    if (filters.query) filter.text = filters.query;
    if (filters.from) filter.from = filters.from;
    if (filters.to) filter.to = filters.to;
    if (filters.subject) filter.subject = filters.subject;
    if (filters.hasAttachment !== undefined) filter.hasAttachment = filters.hasAttachment;
    if (filters.isUnread !== undefined) filter.hasKeyword = filters.isUnread ? undefined : '$seen';
    if (filters.mailboxId) filter.inMailbox = filters.mailboxId;
    if (filters.after) filter.after = filters.after;
    if (filters.before) filter.before = filters.before;

    if (filters.isUnread === true) {
      filter.notKeyword = '$seen';
      delete filter.hasKeyword;
    }

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter,
          sort: [{ property: 'receivedAt', isAscending: false }],
          limit: Math.min(filters.limit || 50, 100)
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'to', 'cc', 'receivedAt', 'preview', 'hasAttachment', 'keywords', 'threadId']
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    return response.methodResponses[1][1].list;
  }

  async getThread(threadId: string): Promise<any[]> {
    const session = await this.getSession();

    let actualThreadId = threadId;

    try {
      const emailRequest: JmapRequest = {
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [
          ['Email/get', {
            accountId: session.accountId,
            ids: [threadId],
            properties: ['threadId']
          }, 'checkEmail']
        ]
      };

      const emailResponse = await this.makeRequest(emailRequest);
      const email = emailResponse.methodResponses[0][1].list[0];

      if (email && email.threadId) {
        actualThreadId = email.threadId;
      }
    } catch (error) {
      // If email lookup fails, assume threadId is correct
    }

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Thread/get', {
          accountId: session.accountId,
          ids: [actualThreadId]
        }, 'getThread'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'getThread', name: 'Thread/get', path: '/list/*/emailIds' },
          properties: ['id', 'subject', 'from', 'to', 'cc', 'receivedAt', 'preview', 'hasAttachment', 'keywords', 'threadId', 'textBody', 'htmlBody', 'attachments', 'bodyValues', 'messageId', 'inReplyTo', 'references'],
          bodyProperties: ['partId', 'blobId', 'type', 'size', 'name'],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        }, 'emails']
      ]
    };

    const response = await this.makeRequest(request);
    const threadResult = response.methodResponses[0][1];

    if (threadResult.notFound && threadResult.notFound.includes(actualThreadId)) {
      throw new Error(`Thread with ID '${actualThreadId}' not found`);
    }

    return response.methodResponses[1][1].list;
  }

  async getMailboxStats(mailboxId?: string): Promise<any> {
    const session = await this.getSession();

    if (mailboxId) {
      const request: JmapRequest = {
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [
          ['Mailbox/get', {
            accountId: session.accountId,
            ids: [mailboxId],
            properties: ['id', 'name', 'role', 'totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads']
          }, 'mailbox']
        ]
      };

      const response = await this.makeRequest(request);
      const result = response.methodResponses[0][1];
      if (!Array.isArray(result.list)) {
        throw new Error('JMAP protocol error: Mailbox/get response list must be an array');
      }
      const mailbox = result.list[0];
      if (!mailbox) {
        throw new Error(`Mailbox with ID '${mailboxId}' not found`);
      }
      return mailbox;
    } else {
      const mailboxes = await this.getMailboxes();
      return mailboxes.map(mb => ({
        id: mb.id,
        name: mb.name,
        role: mb.role,
        totalEmails: mb.totalEmails || 0,
        unreadEmails: mb.unreadEmails || 0,
        totalThreads: mb.totalThreads || 0,
        unreadThreads: mb.unreadThreads || 0
      }));
    }
  }

  async getAccountSummary(): Promise<any> {
    const session = await this.getSession();
    const mailboxes = await this.getMailboxes();
    const identities = await this.getIdentities();

    const totals = mailboxes.reduce((acc, mb) => ({
      totalEmails: acc.totalEmails + (mb.totalEmails || 0),
      unreadEmails: acc.unreadEmails + (mb.unreadEmails || 0),
      totalThreads: acc.totalThreads + (mb.totalThreads || 0),
      unreadThreads: acc.unreadThreads + (mb.unreadThreads || 0)
    }), { totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0 });

    return {
      accountId: session.accountId,
      mailboxCount: mailboxes.length,
      identityCount: identities.length,
      ...totals,
      mailboxes: mailboxes.map(mb => ({
        id: mb.id,
        name: mb.name,
        role: mb.role,
        totalEmails: mb.totalEmails || 0,
        unreadEmails: mb.unreadEmails || 0
      }))
    };
  }

  async bulkMarkRead(emailIds: string[], read: boolean = true): Promise<void> {
    const session = await this.getSession();

    const updates: Record<string, any> = {};

    emailIds.forEach(id => {
      updates[id] = { 'keywords/$seen': read ? true : null };
    });

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: updates
        }, 'bulkUpdate']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && Object.keys(result.notUpdated).length > 0) {
      throw new Error('Failed to update some emails.');
    }
  }

  async bulkMove(emailIds: string[], targetMailboxId: string): Promise<void> {
    await this.assertNotSentMailbox(targetMailboxId);
    const session = await this.getSession();

    const targetMailboxIds: Record<string, boolean> = {};
    targetMailboxIds[targetMailboxId] = true;

    const updates: Record<string, any> = {};
    emailIds.forEach(id => {
      updates[id] = { mailboxIds: targetMailboxIds };
    });

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: updates
        }, 'bulkMove']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && Object.keys(result.notUpdated).length > 0) {
      throw new Error('Failed to move some emails.');
    }
  }

  async createMemo(emailId: string, text: string): Promise<{ memoId: string; subject: string }> {
    const session = await this.getSession();

    // Get the target email's messageId and subject
    const targetEmail = await this.getEmailById(emailId);
    if (!targetEmail.messageId || targetEmail.messageId.length === 0) {
      throw new Error('Target email has no messageId — cannot create memo');
    }

    // Find the Memos mailbox by role
    const mailboxes = await this.getMailboxes();
    const memosMailbox = mailboxes.find((mb: any) => mb.role === 'memos');
    if (!memosMailbox) {
      throw new Error('Memos mailbox not found. Memos may not be enabled for this account.');
    }

    // Get user's email for the From field
    const userEmail = await this.getUserEmail();

    const memosMailboxIds: Record<string, boolean> = {};
    memosMailboxIds[memosMailbox.id] = true;

    const emailObject: JmapEmailObject = {
      mailboxIds: memosMailboxIds,
      keywords: { $seen: true, $memo: true },
      from: [{ email: userEmail }],
      to: [],
      cc: [],
      bcc: [],
      subject: targetEmail.subject || '(no subject)',
      textBody: [{ partId: 'text', type: 'text/plain' }],
      bodyValues: {
        text: { value: text },
      },
      inReplyTo: targetEmail.messageId,
    };

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          create: { memo: emailObject }
        }, 'createMemo']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notCreated && result.notCreated.memo) {
      const error = result.notCreated.memo;
      throw new Error(`Failed to create memo: ${error.type || 'unknown'}. ${error.description || ''}`);
    }

    return {
      memoId: result.created?.memo?.id || 'unknown',
      subject: targetEmail.subject || '(no subject)',
    };
  }

  async getMemo(emailId: string): Promise<{ memoId: string; text: string; createdAt: string } | null> {
    const session = await this.getSession();

    // Get the target email's messageId to match against inReplyTo
    const targetEmail = await this.getEmailById(emailId);
    if (!targetEmail.messageId || targetEmail.messageId.length === 0) {
      return null;
    }

    // Find the Memos mailbox by role
    const mailboxes = await this.getMailboxes();
    const memosMailbox = mailboxes.find((mb: any) => mb.role === 'memos');
    if (!memosMailbox) {
      return null;
    }

    // Query Memos mailbox for emails with matching header
    // Use Email/query with header filter for In-Reply-To
    const targetMessageId = targetEmail.messageId[0];

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', {
          accountId: session.accountId,
          filter: {
            inMailbox: memosMailbox.id,
            header: ['In-Reply-To', targetMessageId],
          },
          limit: 1,
        }, 'query'],
        ['Email/get', {
          accountId: session.accountId,
          '#ids': { resultOf: 'query', name: 'Email/query', path: '/ids' },
          properties: ['id', 'receivedAt', 'textBody', 'bodyValues'],
          fetchTextBodyValues: true,
        }, 'memos']
      ]
    };

    const response = await this.makeRequest(request);
    const memos = response.methodResponses[1][1].list;

    if (!memos || memos.length === 0) {
      return null;
    }

    const memo = memos[0];
    const text = bodyPartValues(memo, 'textBody').join('\n\n');

    return {
      memoId: memo.id,
      text,
      createdAt: memo.receivedAt,
    };
  }

  async deleteMemo(emailId: string): Promise<boolean> {
    const memo = await this.getMemo(emailId);
    if (!memo) {
      return false;
    }

    const session = await this.getSession();

    // Permanently destroy the memo email (not move to trash)
    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          destroy: [memo.memoId]
        }, 'deleteMemo']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notDestroyed && result.notDestroyed[memo.memoId]) {
      const error = result.notDestroyed[memo.memoId];
      throw new Error(`Failed to delete memo: ${error.type || 'unknown'}. ${error.description || ''}`);
    }

    return true;
  }

  async bulkDelete(emailIds: string[]): Promise<void> {
    const session = await this.getSession();

    const mailboxes = await this.getMailboxes();
    const trashMailbox = mailboxes.find(mb => mb.role === 'trash') || mailboxes.find(mb => mb.name.toLowerCase().includes('trash'));

    if (!trashMailbox) {
      throw new Error('Could not find Trash mailbox');
    }

    const trashMailboxIds: Record<string, boolean> = {};
    trashMailboxIds[trashMailbox.id] = true;

    const updates: Record<string, any> = {};
    emailIds.forEach(id => {
      updates[id] = { mailboxIds: trashMailboxIds };
    });

    const request: JmapRequest = {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/set', {
          accountId: session.accountId,
          update: updates
        }, 'bulkDelete']
      ]
    };

    const response = await this.makeRequest(request);
    const result = response.methodResponses[0][1];

    if (result.notUpdated && Object.keys(result.notUpdated).length > 0) {
      throw new Error('Failed to delete some emails.');
    }
  }
}
