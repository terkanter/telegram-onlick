import { memo, useEffect, useState } from '../../lib/teact/teact';
import { getActions, withGlobal } from '../../global';

import type { ApiChat } from '../../api/types';

import {
  selectChat, selectChatLastMessageId, selectCurrentMessageList, selectUser,
} from '../../global/selectors';
import { isLocalMessageId } from '../../util/keys/messageKey';
import { CHAT_TYPE_MAP } from '../../util/onlik-bridge';
import { reportGatewayChatChange, setGatewayOpenChatHandler } from '../../util/telegramGateway';

type StateProps = {
  chatId?: string;
  chatType?: ApiChat['type'];
  isBot?: boolean;
  isSelf?: boolean;
  lastMessageId?: number;
  isConnectionReady: boolean;
  isSynced?: boolean;
};

// Tells the platform parent which chat is open and opens the one it asks for
const GatewayChatBridge = ({
  chatId, chatType, isBot, isSelf, lastMessageId, isConnectionReady, isSynced,
}: StateProps) => {
  const { openChat } = getActions();

  const [requestedChatId, setRequestedChatId] = useState<string | undefined>();

  useEffect(() => {
    setGatewayOpenChatHandler(setRequestedChatId);
    return () => setGatewayOpenChatHandler(undefined);
  }, []);

  // A chat outside the cache is only known after the sync
  useEffect(() => {
    if (!requestedChatId || !isSynced) return;
    openChat({ id: requestedChatId, shouldReplaceHistory: true });
    setRequestedChatId(undefined);
  }, [isSynced, requestedChatId]);

  useEffect(() => {
    if (!isConnectionReady) return;
    reportGatewayChatChange(chatId && chatType ? {
      id: chatId,
      type: CHAT_TYPE_MAP[chatType],
      isBot: isBot || undefined,
      isSelf: isSelf || undefined,
      lastMessageId,
    } : undefined);
  }, [chatId, chatType, isBot, isSelf, lastMessageId, isConnectionReady]);

  return undefined;
};

export default memo(withGlobal(
  (global): Complete<StateProps> => {
    const chatId = selectCurrentMessageList(global)?.chatId;
    const user = chatId ? selectUser(global, chatId) : undefined;
    const lastMessageId = chatId ? selectChatLastMessageId(global, chatId) : undefined;

    return {
      chatId,
      chatType: chatId ? selectChat(global, chatId)?.type : undefined,
      isBot: user?.type === 'userTypeBot',
      isSelf: user?.isSelf,
      lastMessageId: lastMessageId && !isLocalMessageId(lastMessageId) ? lastMessageId : undefined,
      isConnectionReady: global.connectionState === 'connectionStateReady' && Boolean(global.currentUserId),
      isSynced: global.isSynced,
    };
  },
)(GatewayChatBridge));
