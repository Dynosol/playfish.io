import { BotLevel, BotMove, BotView, Random } from './model';
import { infer, publicKnowledge } from './knowledge';
import { choices, knownOwners } from './policy';
import { search } from './search';

export type { BotLevel, BotMove, BotView } from './model';

export function isBotLevel(value: unknown): value is BotLevel {
  return value === 'easy' || value === 'medium' || value === 'hard' || value === 'expert';
}

/** Returns only proven assignments, including during a challenge. */
export function knownDeclaration(view: BotView, level: BotLevel, halfSuit: number): number[] | null {
  if (!view.active.includes(halfSuit)) return null;
  const k = infer(view, publicKnowledge(view), level === 'hard' || level === 'expert');
  return knownOwners(view, k, halfSuit);
}

export function decide(view: BotView, level: BotLevel, random: Random = Math.random): BotMove {
  if (!view.active.length) throw new Error('Cannot choose a move after the last declaration');
  const shared = publicKnowledge(view);
  const k = infer(view, shared, level === 'hard' || level === 'expert');
  const moves = choices(view, shared, k, level, random);
  return level === 'expert' && moves.length > 1 ? search(view, k, moves, random) : moves[0];
}
