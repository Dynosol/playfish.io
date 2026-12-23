import type { BotRoster } from '@/types/bots';
import { getUserColorHex } from '@/utils/userColors';
import { useUsers } from './useUsername';

// Bots have a name in the roster and no Firebase user document.
export const usePlayers = (players: string[], bots?: BotRoster) => {
  const users = useUsers(players.filter(id => !bots?.[id]));

  const getUsername = (id: string) =>
    bots?.[id]?.name || users.get(id)?.username || `Player ${id.slice(0, 8)}`;
  const getUserColor = (id: string) => getUserColorHex(users.get(id)?.color || 'slate');

  return { getUsername, getUserColor };
};
