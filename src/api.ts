/** Public MAX Bot API facade. Implementation modules never import from here. */
export {
  describeMaxErrorBody,
  MaxApiError,
  MaxApiResultError,
  MaxRequestTimeoutError,
} from './api/errors.js';
export { getMaxDispatcher, setMaxFetchForTests } from './api/http.js';
export {
  MAX_REQUESTS_PER_BOT_PER_SECOND,
  MAX_SENDS_PER_CHAT_PER_SECOND,
  MaxChatSendLimiter,
  resetMaxSendLimiterForTests,
} from './api/limits.js';
export { MaxApi, resetMaxBotUserIdsForTests } from './api/methods.js';
export type { MaxApiOptions, MaxDispatch } from './api/transport.js';
export type {
  MaxAttachment,
  MaxBotCommand,
  MaxBotCommandsInfo,
  MaxCallback,
  MaxChat,
  MaxChatMember,
  MaxInlineKeyboardAttachment,
  MaxInlineKeyboardButton,
  MaxLinkedMessage,
  MaxMessage,
  MaxMessageBody,
  MaxNewMessageBody,
  MaxRecipient,
  MaxSenderAction,
  MaxSendResult,
  MaxSimpleResult,
  MaxStickerAttachment,
  MaxSubscription,
  MaxSubscriptionsResponse,
  MaxUpdate,
  MaxUpdatesResponse,
  MaxUpdateType,
  MaxUploadResult,
  MaxUploadUrlResponse,
  MaxUser,
  MaxVideoInfo,
} from './types.js';
