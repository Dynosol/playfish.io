// Shared by the lobby UI and game server. Keep this module free of Firebase and UI dependencies.
import type { BotLevel } from '../bots/model';

export type { BotLevel };
export type BotRoster = Record<string, { name: string; level: BotLevel; slot?: number }>;

// Keep bots in the rows the host picked. Humans and any unpinned bots fill
// the gaps in join order, including temporary extra rows during a team swap.
export const arrangeSeats = (members: string[], bots?: BotRoster, capacity = 0): (string | null)[] => {
  const size = Math.max(capacity, members.length, ...members.map(id => (bots?.[id]?.slot ?? -1) + 1));
  const seats = Array<string | null>(size).fill(null);
  const floating: string[] = [];
  for (const id of members) {
    const slot = bots?.[id]?.slot;
    if (slot !== undefined && seats[slot] === null) seats[slot] = id;
    else floating.push(id);
  }
  return seats.map(id => id ?? floating.shift() ?? null);
};
