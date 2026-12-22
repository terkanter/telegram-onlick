import { getSfsBotChatIds } from '../util/telegramGateway';
import useDerivedState from './useDerivedState';

// Whether the platform's SFS bot leads the chat. Live-updates as the platform pushes a new list.
export default function useSfsBotChat(chatId: string) {
  return Boolean(useDerivedState(getSfsBotChatIds)?.has(chatId));
}
