import type { Knowledge } from './knowledge';
import { BotView, MEMBERS, Random, shuffle } from './model';

interface Slot {
  seat: number;
  cards: number[];
}

/**
 * Match every hidden card to a slot in a hand. A seat's first slots are
 * reserved for half-suit minima. Augmenting paths repair greedy choices.
 * Randomized matching samples feasible deals, not necessarily uniformly.
 */
export function sampler(view: BotView, k: Knowledge): (rng: Random) => number[] | null {
  const fixed = Array<number>(48).fill(-1);
  const free = view.counts.slice();
  const need = k.minimum.slice();
  const n = free.length;
  const unknown: number[] = [];
  for (let c = 0; c < 48; c++) {
    const seats = MEMBERS[k.possible[c]];
    if (seats.length === 1) {
      const p = seats[0];
      fixed[c] = p;
      free[p]--;
      need[Math.floor(c / 6) * n + p]--;
    } else if (seats.length) {
      unknown.push(c);
    } else if (view.active.includes(Math.floor(c / 6))) {
      return () => null;
    }
  }
  const slots: Slot[] = [];
  for (let p = 0; p < n; p++) {
    const eligible = unknown.filter(c => k.possible[c] & (1 << p));
    for (const s of view.active) {
      const count = need[s * n + p];
      if (count <= 0) continue;
      const cards = eligible.filter(c => Math.floor(c / 6) === s);
      if (count > cards.length) return () => null;
      for (let i = 0; i < count; i++) slots.push({ seat: p, cards });
      free[p] -= count;
    }
    if (free[p] < 0 || free[p] > eligible.length) return () => null;
    for (let i = 0; i < free[p]; i++) slots.push({ seat: p, cards: eligible });
  }
  if (slots.length !== unknown.length) return () => null;
  slots.sort((a, b) => a.cards.length - b.cards.length);
  const lists = new Set(slots.map(slot => slot.cards));
  return rng => {
    for (const list of lists) shuffle(list, rng);
    const taken = Array<number>(48).fill(-1);
    const seen = Array<number>(slots.length).fill(-1);
    function place(slot: number, attempt: number): boolean {
      if (seen[slot] === attempt) return false;
      seen[slot] = attempt;
      for (const card of slots[slot].cards) {
        if (taken[card] === -1) {
          taken[card] = slot;
          return true;
        }
      }
      for (const card of slots[slot].cards) {
        if (place(taken[card], attempt)) {
          taken[card] = slot;
          return true;
        }
      }
      return false;
    }
    for (let i = 0; i < slots.length; i++) if (!place(i, i)) return null;
    const owners = fixed.slice();
    for (const c of unknown) owners[c] = slots[taken[c]].seat;
    return owners;
  };
}
