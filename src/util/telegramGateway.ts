import type { ApiUpdateGatewayClosed } from '../api/types';

import { GATEWAY_ALLOWED_ORIGINS, IS_GATEWAY } from '../config';
import { GATEWAY_CLOSE_ACCESS_REVOKED, GATEWAY_CLOSE_UNAUTHORIZED } from './gatewayClosePolicy';
import { logGateway, logGatewayError } from './gatewayLog';
import { GATEWAY_ACCOUNT } from './multiaccount';
import { debounce } from './schedulers';
import { createSignal } from './signals';

// Handshake between the fork (inside the platform iframe) and the platform parent,
// which brokers a short-lived gateway token. See `telegram-fork-spec.md` §A.
// All messages carry `source: GATEWAY_SOURCE`; everything else is ignored.

const GATEWAY_SOURCE = 'fanbeast-tg';
// Route memory contract: longer routes must not reach the platform's `localStorage`
const MAX_ROUTE_LENGTH = 512;
const ROUTE_CHANGE_DEBOUNCE_MS = 300;
// Terminal closes that mean the access itself is gone, as opposed to an account not being serviceable
const ACCESS_REVOKED_CLOSE_CODES = new Set([GATEWAY_CLOSE_UNAUTHORIZED, GATEWAY_CLOSE_ACCESS_REVOKED]);

export type GatewayAuth = {
  token: string;
  gatewayUrl: string;
};

// A terminal stop of the gateway; until one happens the fork is connecting or connected
export type GatewayStopReason = 'revoked' | 'error';

// Protocol v2 adds `tgAccount` and `requestId`, echoed from `request-auth`; the old platform sends neither
type AuthMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'auth';
  token: string;
  gatewayUrl: string;
  tgAccount?: string;
  requestId?: string;
};

// Sent for every WS close the fork could not replay silently (see `telegram-fork-tasks-09.md` §C).
// `reason` is the gateway's machine string verbatim — the platform maps it to a user-facing text
// itself; `retrying` tells it to show "reconnecting" rather than a dead end.
type AuthErrorMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'auth-error';
  code: number;
  reason: string;
  retrying: boolean;
  accountId?: string;
  tgAccount?: string;
  message?: string;
};

// Per-user role flags (see `telegram-fork-roles.md` §1). Absent block or field → fail-open
// (feature visible), matching the pre-load moment and the old platform. `createPosting` gates
// sending picked content to the platform's post form (`telegram-fork-tasks-09.md` §D).
export type GatewayPermissions = {
  search: boolean;
  viewUsernames: boolean;
  viewAvatars: boolean;
  forwardMessages: boolean;
  createPosting: boolean;
  viewBlockedUsers: boolean;
};

// Per-user platform settings pushed right after `auth` and on every toggle change.
// Named `settings` (not `blur`) so future user settings ride the same channel.
type SettingsMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'settings';
  blurImages?: boolean;
  permissions?: GatewayPermissions;
  // Private chats led by the platform's SFS bot, marked in the chat list
  sfsBotChatIds?: string[];
};

// Route memory (see `telegram-fork-route-memory.md`): the platform stores `route` verbatim
// per account and echoes it back in `navigate` after `ready`. The route is our own message
// list hash serialization (`createLocationHash`); `accountId` guards against races on
// account switch.
type RouteChangeMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'route-change';
  accountId: string;
  tgAccount?: string;
  route: string;
};

type NavigateMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'navigate';
  accountId: string;
  route: string;
};

// The chat on screen, reported by every tab. The platform shows its SFS bot bar for it and
// re-reads the bot's state when `lastMessageId` moves
export type GatewayOpenChat = {
  id: string;
  type: FormContentChatType;
  isBot?: true;
  isSelf?: true;
  lastMessageId?: number;
};

type ChatChangeMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'chat-change';
  tgAccount?: string;
  chat?: GatewayOpenChat;
};

// A link on the platform leading into a chat. Unlike `navigate`, it reaches tabs without the connection
type OpenChatMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'open-chat';
  tgAccount?: string;
  chatId: string;
};

export type FormContentUsername = {
  username: string;
  isActive?: boolean;
};

type FormContentChatType = 'private' | 'group' | 'channel';

export type FormContentChat = {
  type: FormContentChatType;
  id: string;
  title?: string;
  usernames?: FormContentUsername[];
};

export type FormContentUser = {
  usernames?: FormContentUsername[];
};

// The author of the picked message — distinct from `user` (the manager's own account) and
// from `chat` (the conversation). In a channel/group the author is neither, so it needs its
// own slot. `kind: 'channel'` means the message was posted as the channel (anonymous admin
// or broadcast), where the individual author has no public profile.
export type FormContentSender = {
  kind: 'user' | 'channel';
  id: string;
  title?: string;
  usernames?: FormContentUsername[];
  isSelf?: boolean;
};

// A video clip carried as raw bytes: `postMessage` structured-clones the `Blob` as a handle
// (no serialization), unlike images which travel as data-URLs. See `telegram-fork-video.md`.
export type FormContentVideo = {
  blob: Blob;
  name?: string;
};

// Content selected in a chat, forwarded to the platform's post-creation form. See
// `telegram-fork-form-content.md`. Carries conversation data, so it is only sent to a
// verified platform origin (never `'*'`), unlike the token-less handshake messages.
type FormContentMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'form-content';
  image?: string;
  video?: FormContentVideo;
  text?: string;
  chat: FormContentChat;
  user?: FormContentUser;
  sender?: FormContentSender;
  tgAccount?: string;
  // Echoed back in `form-content-result`
  requestId: string;
};

// One pick of a batch: the media and text of one future post
export type FormContentBatchItem = {
  image?: string;
  video?: FormContentVideo;
  text?: string;
  // No post: the "Reset time" command — the platform starts the schedule over after it
  resetTime?: true;
};

// Several picks sent at once from the message selection. The platform opens one form for all of
// them and answers each item's `requestId` with the usual `form-content-result`
type FormContentBatchMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'form-content-batch';
  items: (FormContentBatchItem & { requestId: string })[];
  chat: FormContentChat;
  user?: FormContentUser;
  sender?: FormContentSender;
  tgAccount?: string;
};

export type FormContentResultStatus = 'posted' | 'cancelled' | 'failed';

// The platform's verdict on a `form-content`: the post was published, the form was closed
// without posting, or posting failed. The old platform sends none
type FormContentResultMessage = {
  source: typeof GATEWAY_SOURCE;
  type: 'form-content-result';
  requestId: string;
  status: FormContentResultStatus;
};

// `0` means blur is off. Each enable produces a new monotonic generation, so media
// revealed with the per-media eye control get hidden again on re-enable.
const [getBlurImagesGeneration, setBlurImagesGeneration] = createSignal(0);
export { getBlurImagesGeneration };

// Undefined until the platform pushes `permissions` — until then, fail-open (all allowed).
const [getGatewayPermissions, setGatewayPermissions] = createSignal<GatewayPermissions | undefined>(undefined);
export { getGatewayPermissions };

const [getSfsBotChatIds, setSfsBotChatIds] = createSignal<ReadonlySet<string> | undefined>(undefined);
export { getSfsBotChatIds };

let blurGenerationCounter = 0;

let authHandler: ((auth: GatewayAuth) => void) | undefined;
let navigateHandler: ((route: string) => void) | undefined;
let openChatHandler: ((chatId: string) => void) | undefined;
// The request an `auth` must answer in protocol v2; a reply to anything else is stale
let pendingAuthRequestId: string | undefined;
let authRequestCounter = 0;
let formContentRequestCounter = 0;
const formContentResultHandlers = new Map<string, (status: FormContentResultStatus) => void>();
let isBridgeInited = false;
// The account announced to the parent in the last `ready`; stamps outgoing `route-change`
// and fences off `navigate` from a stale account during a switch
let currentAccountId: string | undefined;
// Set when a reconnect (same account, expired/revoked token) is in flight, so the next `auth`
// is treated as an in-place reconnect rather than an account switch.
let isReconnectPending = false;
// Backoff pause before the next token request (see `gatewayClosePolicy.ts`)
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
// The platform origin confirmed during the auth handshake; private-data messages
// (`form-content`, `route-change`) are posted only here.
let verifiedParentOrigin: string | undefined;

// The parent (cross-origin) does not know when the iframe is ready, so the fork
// asks first; the parent replies with a freshly minted token (lives ~2 min).
export function requestGatewayAuth() {
  authRequestCounter += 1;
  pendingAuthRequestId = `${Date.now()}-${authRequestCounter}`;
  postToParent({ type: 'request-auth', tgAccount: GATEWAY_ACCOUNT, requestId: pendingAuthRequestId });
}

// Every tab asks, not only the one holding the connection, so role limits and blur apply everywhere
export function requestGatewaySettings() {
  postToParent({ type: 'request-settings', tgAccount: GATEWAY_ACCOUNT });
}

// Registers the handler invoked for every valid `auth` — both the initial token
// and later ones pushed when the manager switches account in the platform switcher.
export function setGatewayAuthHandler(handler: (auth: GatewayAuth) => void) {
  authHandler = handler;
}

export function notifyGatewayReady(accountId: string) {
  currentAccountId = accountId;
  postToParent({ type: 'ready', accountId, tgAccount: GATEWAY_ACCOUNT });
}

// The account already announced via `ready`, if any — lets callers avoid duplicate announces
export function getGatewayAnnouncedAccountId() {
  return currentAccountId;
}

// Registers the handler invoked for every valid `navigate` addressed to the current account
export function setGatewayNavigateHandler(handler: (route: string) => void) {
  navigateHandler = handler;
}

// Debounced so rapid chat hopping produces one message; the trailing call guarantees
// the final state is sent
export const reportGatewayRouteChange = debounce(postRouteChangeToParent, ROUTE_CHANGE_DEBOUNCE_MS, false);

// Sent strictly to the verified platform origin (never `'*'`) — `route` contains private chat ids
function postRouteChangeToParent(route: string) {
  // Boot reports an empty route before `ready` is announced, and the platform answers `ready`
  // with the route it remembers — sending this one would erase it. Dropping is the correct
  // outcome, not a failure.
  if (!currentAccountId) {
    return;
  }
  if (route.length > MAX_ROUTE_LENGTH) {
    logGatewayError('route-change dropped: route exceeds', MAX_ROUTE_LENGTH, 'chars');
    return;
  }

  const message: RouteChangeMessage = {
    source: GATEWAY_SOURCE, type: 'route-change', accountId: currentAccountId, tgAccount: GATEWAY_ACCOUNT, route,
  };
  if (!postToTrustedParent(message)) {
    logGatewayError('route-change dropped: no trusted platform origin known');
  }
}

// Registers the handler invoked for every valid `open-chat` addressed to this account
export function setGatewayOpenChatHandler(handler?: (chatId: string) => void) {
  openChatHandler = handler;
}

export const reportGatewayChatChange = debounce(postChatChangeToParent, ROUTE_CHANGE_DEBOUNCE_MS, false);

// Sent strictly to the verified platform origin (never `'*'`) — it names a private chat
function postChatChangeToParent(chat?: GatewayOpenChat) {
  const message: ChatChangeMessage = {
    source: GATEWAY_SOURCE, type: 'chat-change', tgAccount: GATEWAY_ACCOUNT, chat,
  };
  if (!postToTrustedParent(message)) {
    logGatewayError('chat-change dropped: no trusted platform origin known');
  }
}

// Applies the worker's verdict on a WS close (`gatewayClosePolicy.ts`): tells the platform what
// happened unless the close is being replayed silently, then either waits out the backoff before
// asking for a fresh token or parks the app on the terminal screen. See `telegram-fork-tasks-09.md` §A–C.
// Returns the stop reason when the gateway will not be retried.
export function handleGatewayClose({
  code, reason, closeClass, retrying, delayMs, isSilent, accountId,
}: Omit<ApiUpdateGatewayClosed, '@type'>): GatewayStopReason | undefined {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  if (!isSilent) {
    postAuthErrorToParent({
      code, reason, retrying, accountId,
    });
  }

  if (!retrying) {
    const isAccessRevoked = closeClass === 'stop' && ACCESS_REVOKED_CLOSE_CODES.has(code);
    logGateway('gateway stopped', { code, reason, isAccessRevoked });
    return isAccessRevoked ? 'revoked' : 'error';
  }

  if (!delayMs) {
    markGatewayReconnect();
    return undefined;
  }

  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    markGatewayReconnect();
  }, delayMs);
  return undefined;
}

// Strictly to the platform origin (never `'*'`) like the rest of the post-`auth` protocol
function postAuthErrorToParent({
  code, reason, retrying, accountId,
}: Pick<AuthErrorMessage, 'code' | 'reason' | 'retrying' | 'accountId'>) {
  const message: AuthErrorMessage = {
    source: GATEWAY_SOURCE,
    type: 'auth-error',
    code,
    reason,
    retrying,
    accountId,
    tgAccount: GATEWAY_ACCOUNT,
    message: reason ? `Gateway closed (${code}): ${reason}` : `Gateway closed (${code})`,
  };
  if (!postToTrustedParent(message)) {
    logGatewayError('auth-error dropped: no trusted platform origin known');
  }
}

// Re-request a token after the WS closed; the next `auth` reconnects the same account in place.
// Always a fresh token — the old one is never reused for a new socket.
function markGatewayReconnect() {
  isReconnectPending = true;
  requestGatewayAuth();
}

// A tab that stops being the master no longer owns the connection: a pending backoff or token request
// must not reconnect the socket the new master now holds
export function resetGatewayAuthFlow() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  isReconnectPending = false;
  pendingAuthRequestId = undefined;
  authHandler = undefined;
}

// Reads and clears the reconnect flag — true means "reconnect", false means "account switch".
export function consumeGatewayReconnect() {
  const wasReconnect = isReconnectPending;
  isReconnectPending = false;
  return wasReconnect;
}

// Installs the single `message` listener. Idempotent; safe to call on every init.
export function initGatewayBridge() {
  if (!IS_GATEWAY || isBridgeInited) return;
  isBridgeInited = true;

  window.addEventListener('message', handleParentMessage);
}

function handleParentMessage(event: MessageEvent) {
  const data = event.data as { source?: unknown; type?: unknown } | undefined;
  // Only our own messages are handled, unrelated postMessage traffic is ignored
  if (data?.source !== 'fanbeast-tg') return;

  if (!isTrustedOrigin(event.origin)) {
    logGatewayError('rejected message from untrusted origin', event.origin, '(allowed:', GATEWAY_ALLOWED_ORIGINS, ')');
    return;
  }
  if (isSettingsMessage(event.data)) {
    verifiedParentOrigin = event.origin;
    handleSettingsMessage(event.data);
    return;
  }
  if (isNavigateMessage(event.data)) {
    handleNavigateMessage(event.data);
    return;
  }
  if (isOpenChatMessage(event.data)) {
    if (event.data.tgAccount === GATEWAY_ACCOUNT) openChatHandler?.(event.data.chatId);
    return;
  }
  if (isFormContentResultMessage(event.data)) {
    formContentResultHandlers.get(event.data.requestId)?.(event.data.status);
    return;
  }
  if (!isAuthMessage(event.data)) {
    logGatewayError('ignored malformed message from', event.origin, 'type:', data?.type);
    return;
  }

  if (!checkIsAuthExpected(event.data)) return;

  verifiedParentOrigin = event.origin;
  // The bridge starts before `initApi` registers the handler, which then requests a fresh token itself;
  // an earlier `auth` is an unsolicited push and applying it too would cost a second token and a reload
  if (!authHandler) {
    logGateway('auth ignored: the tab has not requested one');
    return;
  }

  pendingAuthRequestId = undefined;
  authHandler({ token: event.data.token, gatewayUrl: event.data.gatewayUrl });
}

// A token for another account, or a reply to a request this tab is not waiting for, would reconnect
// it into the wrong session. Without `tgAccount` in the URL the platform is the old one and every `auth` counts.
function checkIsAuthExpected({ tgAccount, requestId }: AuthMessage) {
  if (!GATEWAY_ACCOUNT) return true;

  if (tgAccount && tgAccount !== GATEWAY_ACCOUNT) {
    logGatewayError('auth rejected: token for another account', { tgAccount, expected: GATEWAY_ACCOUNT });
    return false;
  }

  if (requestId && requestId !== pendingAuthRequestId) {
    logGatewayError('auth ignored: no pending request with this id', { requestId });
    return false;
  }

  return true;
}

// Posts selected chat content to the platform. Strictly targeted at the verified origin
// (falls back to the configured allow-list) — never `'*'`, since it carries conversation data.
// Returns the request id the platform echoes in `form-content-result`, or `undefined` when nothing was posted.
export function postFormContentToParent(content: Omit<FormContentMessage, 'source' | 'type' | 'requestId'>) {
  // The buttons are hidden by the same flag; this keeps any other path from posting without the right
  if (getGatewayPermissions()?.createPosting === false) {
    logGatewayError('form-content dropped: posting from Telegram is not permitted for this role');
    return undefined;
  }

  const requestId = createFormContentRequestId();
  const message: FormContentMessage = {
    source: GATEWAY_SOURCE, type: 'form-content', ...content, tgAccount: GATEWAY_ACCOUNT, requestId,
  };
  if (!postToTrustedParent(message)) {
    logGatewayError('form-content dropped: no trusted platform origin known');
    return undefined;
  }

  return requestId;
}

// Posts the picks of a message selection as one batch, under the same rules as a single pick.
// Returns the request ids in item order, or `undefined` when nothing was posted.
export function postFormContentBatchToParent(
  content: Omit<FormContentBatchMessage, 'source' | 'type' | 'items' | 'tgAccount'> & {
    items: FormContentBatchItem[];
  },
) {
  if (getGatewayPermissions()?.createPosting === false) {
    logGatewayError('form-content-batch dropped: posting from Telegram is not permitted for this role');
    return undefined;
  }

  const items = content.items.map((item) => ({ ...item, requestId: createFormContentRequestId() }));
  const message: FormContentBatchMessage = {
    source: GATEWAY_SOURCE, type: 'form-content-batch', ...content, items, tgAccount: GATEWAY_ACCOUNT,
  };
  if (!postToTrustedParent(message)) {
    logGatewayError('form-content-batch dropped: no trusted platform origin known');
    return undefined;
  }

  return items.map(({ requestId }) => requestId);
}

function createFormContentRequestId() {
  formContentRequestCounter += 1;
  return `${Date.now()}-${formContentRequestCounter}`;
}

// Returns the unsubscribe function
export function subscribeToFormContentResult(requestId: string, handler: (status: FormContentResultStatus) => void) {
  formContentResultHandlers.set(requestId, handler);

  return () => {
    formContentResultHandlers.delete(requestId);
  };
}

// Posts a private-data message strictly to the verified platform origin (falls back to the
// configured allow-list) — never `'*'`. Returns false when no trusted origin is known.
function postToTrustedParent(message: Record<string, unknown>) {
  const origins = verifiedParentOrigin ? [verifiedParentOrigin] : GATEWAY_ALLOWED_ORIGINS;
  if (!origins.length) {
    return false;
  }

  for (const origin of origins) {
    window.parent.postMessage(message, origin);
  }

  return true;
}

function isTrustedOrigin(origin: string) {
  return GATEWAY_ALLOWED_ORIGINS.includes(origin);
}

// Applies only known settings; unknown fields from newer platform versions are ignored.
// Each push replaces the previous state (incl. the permissions block appearing/disappearing).
function handleSettingsMessage(message: SettingsMessage) {
  applyBlurImagesSetting(message.blurImages);

  // Missing block → undefined → fail-open (see `getGatewayPermissions` consumers)
  setGatewayPermissions(message.permissions);

  applySfsBotChatIds(message.sfsBotChatIds);
}

// Every chat row subscribes, so a push with the same chats must not produce a new set
function applySfsBotChatIds(chatIds?: string[]) {
  const current = getSfsBotChatIds();
  if (!Array.isArray(chatIds)) {
    setSfsBotChatIds(undefined);
  } else if (current?.size !== chatIds.length || chatIds.some((id) => !current.has(id))) {
    setSfsBotChatIds(new Set(chatIds));
  }
}

// Re-enabling blur mints a fresh generation, duplicate `blurImages: true` is a no-op.
function applyBlurImagesSetting(blurImages?: boolean) {
  if (typeof blurImages !== 'boolean') return;

  if (!blurImages) {
    setBlurImagesGeneration(0);
  } else if (getBlurImagesGeneration() === 0) {
    blurGenerationCounter += 1;
    setBlurImagesGeneration(blurGenerationCounter);
  }
}

function isSettingsMessage(data: unknown): data is SettingsMessage {
  if (typeof data !== 'object' || !data) return false;
  const message = data as Partial<SettingsMessage>;
  return message.source === GATEWAY_SOURCE && message.type === 'settings';
}

// A `navigate` from a mismatched account is a race during account switch — ignore silently.
// Route validity is checked by the navigate handler; an unusable route keeps the default screen.
function handleNavigateMessage(message: NavigateMessage) {
  if (!currentAccountId || message.accountId !== currentAccountId) {
    return;
  }
  if (message.route.length > MAX_ROUTE_LENGTH) {
    logGatewayError('navigate ignored: route exceeds', MAX_ROUTE_LENGTH, 'chars');
    return;
  }

  navigateHandler?.(message.route);
}

function isNavigateMessage(data: unknown): data is NavigateMessage {
  if (typeof data !== 'object' || !data) return false;
  const message = data as Partial<NavigateMessage>;
  return message.source === GATEWAY_SOURCE
    && message.type === 'navigate'
    && typeof message.accountId === 'string'
    && typeof message.route === 'string';
}

function isOpenChatMessage(data: unknown): data is OpenChatMessage {
  if (typeof data !== 'object' || !data) return false;
  const message = data as Partial<OpenChatMessage>;
  return message.source === GATEWAY_SOURCE
    && message.type === 'open-chat'
    && typeof message.chatId === 'string';
}

function isFormContentResultMessage(data: unknown): data is FormContentResultMessage {
  if (typeof data !== 'object' || !data) return false;
  const message = data as Partial<FormContentResultMessage>;
  return message.source === GATEWAY_SOURCE
    && message.type === 'form-content-result'
    && typeof message.requestId === 'string'
    && (message.status === 'posted' || message.status === 'cancelled' || message.status === 'failed');
}

function isAuthMessage(data: unknown): data is AuthMessage {
  if (typeof data !== 'object' || !data) return false;
  const message = data as Partial<AuthMessage>;
  return message.source === GATEWAY_SOURCE
    && message.type === 'auth'
    && typeof message.token === 'string'
    && typeof message.gatewayUrl === 'string';
}

// Handshake messages are non-secret (`request-auth`/`ready` carry no token), so `'*'` is
// acceptable for sending; on receive we validate origin strictly.
function postToParent(message: Record<string, unknown>) {
  window.parent.postMessage({ source: GATEWAY_SOURCE, ...message }, '*');
}
