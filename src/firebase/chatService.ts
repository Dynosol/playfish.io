import {
  collection,
  query,
  orderBy,
  limitToLast,
  where,
  onSnapshot,
  Timestamp,
  QueryConstraint
} from 'firebase/firestore';
import { db } from './config';
import { callSendMessage } from './functionsClient';

export const GLOBAL_CHAT_ID = 'global';

export interface ChatMessage {
  id: string;
  userId: string;
  userName: string;
  message: string;
  timestamp: Date;
}

const getMessagesRef = (chatId: string) => {
  return collection(db, 'chats', chatId, 'messages');
};

// The sender's id and name are taken from their auth token server-side
export const sendMessage = async (chatId: string, message: string): Promise<void> => {
  await callSendMessage({ chatId, message });
};

export const subscribeToMessages = (
  chatId: string,
  callback: (messages: ChatMessage[]) => void,
  options: { messageLimit?: number; maxAgeHours?: number; since?: Date } = {}
): (() => void) => {
  const { messageLimit = 100, maxAgeHours, since } = options;
  const messagesRef = getMessagesRef(chatId);

  // Newest `messageLimit` messages, oldest first
  const queryConstraints: QueryConstraint[] = [
    orderBy('timestamp', 'asc'),
    limitToLast(messageLimit)
  ];

  // Only messages newer than both the age limit and `since` (lobby ids get reused, so a
  // lobby's chat starts when the lobby was created)
  const cutoffs = [
    maxAgeHours !== undefined ? Date.now() - maxAgeHours * 60 * 60 * 1000 : 0,
    since ? since.getTime() : 0
  ];
  const cutoff = Math.max(...cutoffs);
  if (cutoff > 0) {
    queryConstraints.unshift(where('timestamp', '>=', Timestamp.fromMillis(cutoff)));
  }

  const messagesQuery = query(messagesRef, ...queryConstraints);

  return onSnapshot(
    messagesQuery,
    (snapshot) => {
      const messages = snapshot.docs.map(doc => {
        const data = doc.data({ serverTimestamps: 'estimate' });
        const timestamp = data.timestamp instanceof Timestamp
          ? data.timestamp.toDate()
          : data.timestamp?.toDate?.() ?? new Date();

        return {
          id: doc.id,
          userId: data.userId,
          userName: data.userName || `User ${data.userId?.slice(0, 16) ?? 'Unknown'}`,
          message: data.message,
          timestamp
        } as ChatMessage;
      });

      callback(messages);
    },
    (error) => {
      console.error(`Error subscribing to chat ${chatId}:`, error);
    }
  );
};
