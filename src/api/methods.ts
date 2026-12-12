import type {
  MaxBotCommand,
  MaxBotCommandsInfo,
  MaxChat,
  MaxChatMember,
  MaxChatPatch,
  MaxMembersPage,
  MaxMessage,
  MaxModifyMembersResult,
  MaxNewMessageBody,
  MaxSenderAction,
  MaxSendResult,
  MaxSimpleResult,
  MaxSubscriptionsResponse,
  MaxUpdatesResponse,
  MaxUpdateType,
  MaxUploadUrlResponse,
  MaxUser,
  MaxVideoInfo,
} from '../types.js';
import { uploadToMax } from './media.js';
import { type MaxApiOptions, MaxTransport } from './transport.js';

/** The bot's own user id per token digest, remembered from any GET /me (the start probe). */
const botUserIds = new Map<string, number>();

/** @internal Forget remembered bot ids (test isolation). */
export function resetMaxBotUserIdsForTests(): void {
  botUserIds.clear();
}

export class MaxApi {
  private readonly transport: MaxTransport;

  constructor(opts: MaxApiOptions) {
    this.transport = new MaxTransport(opts);
  }

  /** Proxy for media downloads of this account (runtime media fetch), if any. */
  mediaProxyUrl(): string | undefined {
    return this.transport.mediaProxyUrl();
  }

  // ── Bot info ──

  async getMe(): Promise<MaxUser> {
    const me = await this.transport.request<MaxUser>('GET', '/me');
    if (typeof me?.user_id === 'number') botUserIds.set(this.transport.tokenKey, me.user_id);
    return me;
  }

  /** The bot's own user id: remembered from a GET /me with this token, else fetched once. */
  async getBotUserId(): Promise<number> {
    return botUserIds.get(this.transport.tokenKey) ?? (await this.getMe()).user_id;
  }

  // ── Messages ──

  async sendMessage(
    body: MaxNewMessageBody,
    params: { chat_id?: number; user_id?: number; disable_link_preview?: boolean },
  ): Promise<MaxSendResult> {
    const chat = params.chat_id != null ? `c${params.chat_id}` : `u${params.user_id}`;
    return this.transport.request<MaxSendResult>(
      'POST',
      '/messages',
      params as Record<string, string | number>,
      body,
      { chat },
    );
  }

  async editMessage(messageId: string, body: MaxNewMessageBody): Promise<MaxSimpleResult> {
    return this.transport.request<MaxSimpleResult>(
      'PUT',
      '/messages',
      { message_id: messageId },
      body,
    );
  }

  async deleteMessage(messageId: string): Promise<MaxSimpleResult> {
    return this.transport.request<MaxSimpleResult>('DELETE', '/messages', {
      message_id: messageId,
    });
  }

  /**
   * List messages in a chat, newest first (GET /messages). `before`/`after` are
   * Unix-time bounds in ms; they replace the deprecated `from`/`to`.
   */
  async getMessages(
    chatId: number,
    params?: {
      message_ids?: string[];
      before?: number;
      after?: number;
      count?: number;
    },
  ): Promise<{ messages: MaxMessage[] }> {
    const qp: Record<string, string | number> = { chat_id: chatId };
    if (params?.message_ids) qp.message_ids = params.message_ids.join(',');
    if (params?.before != null) qp.before = params.before;
    if (params?.after != null) qp.after = params.after;
    if (params?.count) qp.count = params.count;
    return this.transport.request('GET', '/messages', qp);
  }

  /** Get a single message by its mid (GET /messages/{messageId}); 404 if gone or inaccessible. */
  async getMessageById(messageId: string): Promise<MaxMessage> {
    return this.transport.request<MaxMessage>('GET', `/messages/${encodeURIComponent(messageId)}`);
  }

  // ── Channel post comments (text only) ──

  async getComments(
    postId: string,
    params?: { comment_ids?: string[]; before?: number; after?: number; count?: number },
  ): Promise<{ messages: MaxMessage[] }> {
    return this.transport.request('GET', `/messages/${encodeURIComponent(postId)}/comments`, {
      ...params,
      comment_ids: params?.comment_ids?.join(','),
    });
  }

  async getCommentById(postId: string, commentId: string): Promise<MaxMessage> {
    return this.transport.request(
      'GET',
      `/messages/${encodeURIComponent(postId)}/comments/${encodeURIComponent(commentId)}`,
    );
  }

  async sendComment(
    postId: string,
    body: { text: string; format?: 'markdown' | 'html'; link?: { type: 'reply'; mid: string } },
    disableLinkPreview?: boolean,
  ): Promise<{ message: MaxMessage }> {
    return this.transport.request(
      'POST',
      `/messages/${encodeURIComponent(postId)}/comments`,
      { disable_link_preview: disableLinkPreview },
      body,
    );
  }

  async editComment(
    postId: string,
    commentId: string,
    body: Parameters<MaxApi['sendComment']>[1],
  ): Promise<MaxSimpleResult> {
    return this.transport.request(
      'PUT',
      `/messages/${encodeURIComponent(postId)}/comments`,
      { comment_id: commentId },
      body,
    );
  }

  async deleteComment(postId: string, commentId: string): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', `/messages/${encodeURIComponent(postId)}/comments`, {
      comment_id: commentId,
    });
  }

  // ── Chats ──

  /** Get chat info by numeric id (GET /chats/{chatId}). */
  async getChat(chatId: number): Promise<MaxChat> {
    return this.transport.request('GET', `/chats/${chatId}`);
  }

  /** Bot's own membership in a chat — is_admin matters: long polling delivers group updates only to admin bots. */
  async getMembership(chatId: number): Promise<MaxChatMember> {
    return this.transport.request('GET', `/chats/${chatId}/members/me`);
  }

  async getMembers(
    chatId: number,
    params: { user_ids?: number[]; marker?: number; count?: number } = {},
  ): Promise<MaxMembersPage> {
    return this.transport.request('GET', `/chats/${chatId}/members`, {
      ...params,
      user_ids: params.user_ids?.join(','),
    });
  }

  async getAdmins(chatId: number): Promise<MaxMembersPage> {
    return this.transport.request('GET', `/chats/${chatId}/members/admins`);
  }

  async patchChat(chatId: number, patch: MaxChatPatch): Promise<MaxChat> {
    return this.transport.request('PATCH', `/chats/${chatId}`, undefined, patch);
  }

  async addMembers(chatId: number, userIds: number[]): Promise<MaxModifyMembersResult> {
    return this.transport.request('POST', `/chats/${chatId}/members`, undefined, {
      user_ids: userIds,
    });
  }

  async removeMember(chatId: number, userId: number, block: boolean): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', `/chats/${chatId}/members`, { user_id: userId, block });
  }

  /** Replaces the complete permission set of this administrator. */
  async setAdmin(chatId: number, userId: number, permissions: string[]): Promise<MaxSimpleResult> {
    return this.transport.request('POST', `/chats/${chatId}/members/admins`, undefined, {
      admins: [{ user_id: userId, permissions }],
    });
  }

  async removeAdmin(chatId: number, userId: number): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', `/chats/${chatId}/members/admins/${userId}`);
  }

  async leaveChat(chatId: number): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', `/chats/${chatId}/members/me`);
  }

  // ── Pinned messages ──

  async getPinnedMessage(chatId: number): Promise<{ message?: MaxMessage | null }> {
    return this.transport.request('GET', `/chats/${chatId}/pin`);
  }

  async pinMessage(chatId: number, messageId: string, notify?: boolean): Promise<MaxSimpleResult> {
    return this.transport.request('PUT', `/chats/${chatId}/pin`, undefined, {
      message_id: messageId,
      ...(notify != null ? { notify } : {}),
    });
  }

  async unpinMessage(chatId: number): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', `/chats/${chatId}/pin`);
  }

  // ── Chat actions ──

  async sendAction(
    chatId: number,
    action: MaxSenderAction,
    opts?: { timeoutMs?: number; retryAttempts?: number; signal?: AbortSignal },
  ): Promise<MaxSimpleResult> {
    return this.transport.request('POST', `/chats/${chatId}/actions`, undefined, { action }, opts);
  }

  // ── Callbacks ──

  async answerCallback(
    callbackId: string,
    body?: { message?: MaxNewMessageBody; notification?: string },
  ): Promise<MaxSimpleResult> {
    return this.transport.request('POST', '/answers', { callback_id: callbackId }, body, {
      answer: true,
    });
  }

  // ── Updates (long polling) ──

  async getUpdates(params?: {
    limit?: number;
    timeout?: number;
    marker?: number | null;
    types?: MaxUpdateType[];
    /** Channel stop signal — aborts the in-flight long poll immediately. */
    signal?: AbortSignal;
  }): Promise<MaxUpdatesResponse> {
    const qp: Record<string, string | number> = {};
    if (params?.limit) qp.limit = params.limit;
    if (params?.timeout != null) qp.timeout = params.timeout;
    if (params?.marker != null) qp.marker = params.marker;
    if (params?.types?.length) qp.types = params.types.join(',');

    // Long polling needs a longer timeout; the polling loop owns retries
    const pollTimeout = ((params?.timeout ?? 30) + 5) * 1000;
    return this.transport.request('GET', '/updates', qp, undefined, {
      timeoutMs: pollTimeout,
      retryAttempts: 0,
      signal: params?.signal,
    });
  }

  // ── Videos ──

  /** Playback info for an inbound video attachment (GET /videos/{videoToken}). */
  async getVideoInfo(videoToken: string): Promise<MaxVideoInfo> {
    return this.transport.request('GET', `/videos/${encodeURIComponent(videoToken)}`);
  }

  // ── Subscriptions (webhooks) ──

  async getSubscriptions(): Promise<MaxSubscriptionsResponse> {
    return this.transport.request('GET', '/subscriptions');
  }

  async subscribe(params: {
    url: string;
    update_types?: string[];
    secret?: string;
  }): Promise<MaxSimpleResult> {
    return this.transport.request('POST', '/subscriptions', undefined, params);
  }

  async unsubscribe(subscriptionUrl: string): Promise<MaxSimpleResult> {
    return this.transport.request('DELETE', '/subscriptions', { url: subscriptionUrl });
  }

  // ── Commands ──

  /**
   * Replace the bot command list (PATCH /me/commands; PATCH /me answers 404).
   * Limits: 32 commands, name ≤ 64 chars (no leading slash), description ≤ 128 chars.
   */
  async setMyCommands(commands: MaxBotCommand[]): Promise<MaxBotCommandsInfo> {
    const normalized = commands
      .map((cmd) => ({
        name: cmd.name.replace(/^\//, '').slice(0, 64),
        ...(cmd.description ? { description: cmd.description.slice(0, 128) } : {}),
      }))
      .filter((cmd) => cmd.name.length > 0)
      .slice(0, 32);
    return this.transport.request<MaxBotCommandsInfo>('PATCH', '/me/commands', undefined, {
      commands: normalized,
    });
  }

  // ── Upload ──

  async getUploadUrl(type: 'image' | 'video' | 'audio' | 'file'): Promise<MaxUploadUrlResponse> {
    return this.transport.request('POST', `/uploads`, { type });
  }

  /**
   * Upload media bytes to MAX.
   * MAX upload requires multipart/form-data with field "data".
   * Response contains a token (in photos/videos/etc) to use in attachments.
   * Takes bytes only: local files are read by the callers through the host
   * media access policy (allowed roots, host reader), never by path here.
   *
   * @param type Media type (image, video, audio, file)
   * @param data File contents
   * @param contentType MIME type (default application/octet-stream)
   * @param fileName File name for the multipart part (default "file")
   * @returns Upload result with token (for use in attachment payload)
   */
  async uploadMedia(
    type: 'image' | 'video' | 'audio' | 'file',
    data: Buffer | Uint8Array,
    contentType?: string,
    fileName = 'file',
  ): Promise<{ token: string; url?: string }> {
    // Step 1: Get upload URL and attachment token.
    // MAX returns the attachment token together with the upload URL. The
    // following upload host may answer with XML like `<retval>1</retval>` and
    // does not repeat that token.
    const uploadInfo = await this.getUploadUrl(type);
    return uploadToMax(uploadInfo, this.transport, data, contentType, fileName);
  }
}
