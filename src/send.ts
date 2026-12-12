/** Public outbound operations. Keep callers (including adapter test doubles) on this facade. */
export {
  type MaxSendDefaults,
  type MaxSendOptions,
  readMaxChannelSendOptions,
  resolveMaxSendFlags,
} from './outbound/body.js';
export {
  MAX_SEND_BUTTON_TYPES,
  type MaxSendButton,
  readMaxChannelButtons,
  readMaxSendButtons,
} from './outbound/buttons.js';
export { sendMaxMediaGroup, sendMaxMediaMessage } from './outbound/media.js';
export {
  describeMaxMediaSource,
  detectMaxMediaType,
  groupMaxMedia,
  MAX_VISUAL_MEDIA_PER_MESSAGE,
  type MaxInlineMedia,
  type MaxLocalMediaAccess,
  type MaxMediaSendOptions,
  type MaxMediaSource,
} from './outbound/media-source.js';
export {
  answerMaxCallback,
  deleteMaxMessage,
  editMaxMessage,
  MAX_PIN_DIALOG_REASON,
  type MaxPinOutcome,
  pinMaxMessage,
  sendMaxContact,
  sendMaxLocation,
  sendMaxMessage,
  sendMaxShare,
  sendMaxSticker,
  unpinMaxMessage,
} from './outbound/messages.js';
export { isChatNotFound, isMaxFormatRejection } from './outbound/refusals.js';
export type { MaxSendOutcome } from './outbound/request.js';
export { type MaxSendTarget, resolveMaxTarget } from './outbound/target.js';
