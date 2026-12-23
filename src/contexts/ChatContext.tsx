import React, { createContext, useCallback, useContext, useState, useSyncExternalStore } from 'react';
import { subscribeToMessages } from '../firebase/chatService';
import type { ChatMessage } from '../firebase/chatService';

const EMPTY_MESSAGES: ChatMessage[] = [];

// Keep a chat's listener alive briefly after its last reader unmounts, so moving between
// pages that show the same chat (lobby → game) doesn't re-download it.
const RELEASE_DELAY_MS = 10_000;

interface ChatEntry {
  messages: ChatMessage[];
  listeners: Set<() => void>;
  unsubscribe: () => void;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

// One Firestore listener per chat, shared by every component showing that chat.
class ChatStore {
  private entries = new Map<string, ChatEntry>();

  subscribe(
    key: string,
    open: (push: (messages: ChatMessage[]) => void) => () => void,
    listener: () => void
  ): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      const created: ChatEntry = {
        messages: EMPTY_MESSAGES,
        listeners: new Set(),
        unsubscribe: () => {},
        releaseTimer: null,
      };
      this.entries.set(key, created);
      created.unsubscribe = open((messages) => {
        created.messages = messages;
        created.listeners.forEach(notify => notify());
      });
      entry = created;
    }

    const active = entry;
    if (active.releaseTimer) {
      clearTimeout(active.releaseTimer);
      active.releaseTimer = null;
    }
    active.listeners.add(listener);

    return () => {
      active.listeners.delete(listener);
      if (active.listeners.size > 0 || active.releaseTimer) return;
      active.releaseTimer = setTimeout(() => {
        if (active.listeners.size > 0) return;
        active.unsubscribe();
        this.entries.delete(key);
      }, RELEASE_DELAY_MS);
    };
  }

  getMessages(key: string): ChatMessage[] {
    return this.entries.get(key)?.messages ?? EMPTY_MESSAGES;
  }
}

const ChatContext = createContext<ChatStore | null>(null);

export const ChatProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [store] = useState(() => new ChatStore());
  return <ChatContext.Provider value={store}>{children}</ChatContext.Provider>;
};

interface ChatMessagesOptions {
  isGlobalChat?: boolean;
  // Ignore messages older than this (lobby chats start when the lobby was created)
  since?: Date | null;
}

// eslint-disable-next-line react-refresh/only-export-components
export const useChatMessages = (
  chatId: string,
  { isGlobalChat = false, since = null }: ChatMessagesOptions = {}
): ChatMessage[] => {
  const store = useContext(ChatContext);
  if (!store) {
    throw new Error('useChatMessages must be used within a ChatProvider');
  }

  const sinceMs = since && !isNaN(since.getTime()) ? since.getTime() : null;
  const key = `${chatId}|${isGlobalChat ? 'global' : ''}|${sinceMs ?? ''}`;

  const subscribe = useCallback((listener: () => void) => {
    if (!chatId) return () => {};
    return store.subscribe(
      key,
      (push) => subscribeToMessages(chatId, push, {
        maxAgeHours: isGlobalChat ? 24 : undefined,
        since: sinceMs !== null ? new Date(sinceMs) : undefined,
      }),
      listener
    );
  }, [store, key, chatId, isGlobalChat, sinceMs]);

  const getSnapshot = useCallback(() => store.getMessages(key), [store, key]);

  return useSyncExternalStore(subscribe, getSnapshot);
};
