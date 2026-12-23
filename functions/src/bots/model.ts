export type BotLevel = 'easy' | 'medium' | 'hard' | 'expert';
export type Random = () => number;

// Seats alternate teams. Six adjacent card IDs make one half-suit, low then
// high, in spades, hearts, diamonds, clubs order. No deal seed or other hands.
export interface BotView {
  seat: number;
  hand: number[];
  counts: number[];
  turns: { asker: number; target: number; card: number; success: boolean }[];
  active: number[];
  scores: [number, number];
  bluffQuestions: boolean;
  highSuitsDouble: boolean;
  harshDeclarations: boolean;
  stall?: number; // consecutive misses since a transfer or declaration
}

export type BotMove =
  | { kind: 'ask'; target: number; card: number }
  | { kind: 'pass'; target: number }
  | { kind: 'declare'; halfSuit: number; owners: number[] };

export const GROUPS = Array.from({ length: 8 }, (_, s) =>
  Array.from({ length: 6 }, (_, rank) => 6 * s + rank));
export const MEMBERS = Array.from({ length: 256 }, (_, mask) =>
  [0, 1, 2, 3, 4, 5, 6, 7].filter(p => mask & (1 << p)));

export const teamMask = (seat: number) => 0x55 << (seat % 2);
export const points = (v: BotView, s: number) => v.highSuitsDouble && s % 2 ? 2 : 1;
export const pick = <T>(items: T[], rng: Random): T => items[Math.floor(rng() * items.length)];

export function shuffle<T>(items: T[], rng: Random): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}
