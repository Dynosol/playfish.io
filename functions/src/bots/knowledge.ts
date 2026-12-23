import { BotView, GROUPS, MEMBERS } from './model';

export interface Knowledge {
  possible: number[]; // one bit per eligible owner, indexed by card
  minimum: number[]; // lower bound per half-suit and player, indexed by s * n + p
}

// Replay only live sets. Transfers move a particular card and also adjust
// the number of cards each party must still have in that half-suit.
export function publicKnowledge(view: BotView): Knowledge {
  const n = view.counts.length;
  const possible = Array<number>(48).fill(0);
  const minimum = Array<number>(8 * n).fill(0);
  for (const s of view.active) possible.fill((1 << n) - 1, 6 * s, 6 * s + 6);
  for (const { asker, target, card, success } of view.turns) {
    if (!possible[card]) continue;
    const base = Math.floor(card / 6) * n;
    minimum[base + asker] = Math.max(1, minimum[base + asker]);
    if (success) {
      possible[card] = 1 << asker;
      minimum[base + asker]++;
      minimum[base + target] = Math.max(0, minimum[base + target] - 1);
    } else {
      possible[card] &= ~(1 << target);
      if (!view.bluffQuestions) possible[card] &= ~(1 << asker);
    }
  }
  return { possible, minimum };
}

export function infer(view: BotView, shared: Knowledge, deep: boolean): Knowledge {
  const { seat, counts, active } = view;
  const n = counts.length;
  const others = counts.reduce((m, count, p) => count && p !== seat ? m | (1 << p) : m, 0);
  const possible = shared.possible.map(mask => mask & others);
  const minimum = shared.minimum.slice();
  for (const s of active) minimum[s * n + seat] = 0;
  for (const card of view.hand) {
    possible[card] = 1 << seat;
    minimum[Math.floor(card / 6) * n + seat]++;
  }
  if (deep) propagate(view, possible, minimum);
  return { possible, minimum };
}

// Each pass removes possible owners or stops. Reserve enough slots for all
// required cards before using the remaining capacity of a hand or half-suit.
function propagate(view: BotView, possible: number[], minimum: number[]): void {
  const n = view.counts.length;
  let changed = true;
  while (changed) {
    changed = false;
    const known = Array<number>(n * 8).fill(0);
    const options = Array<number>(n * 8).fill(0);
    const total = Array<number>(n).fill(0);
    const freeHand = view.counts.slice();
    const freeSuit = Array<number>(8).fill(6);
    for (const s of view.active) {
      for (const c of GROUPS[s]) {
        const seats = MEMBERS[possible[c]];
        for (const p of seats) {
          total[p]++;
          if (seats.length === 1) known[s * n + p]++;
          else options[s * n + p]++;
        }
      }
      for (let p = 0; p < n; p++) {
        const i = s * n + p;
        minimum[i] = Math.max(minimum[i], known[i]);
        freeHand[p] -= minimum[i];
        freeSuit[s] -= minimum[i];
      }
    }
    for (const s of view.active) {
      for (const c of GROUPS[s]) {
        const mask = possible[c];
        if (MEMBERS[mask].length <= 1) continue;
        for (const p of MEMBERS[mask]) {
          const i = s * n + p;
          const need = minimum[i] - known[i];
          if (total[p] === view.counts[p] || need === options[i]) {
            possible[c] = 1 << p;
            break;
          }
          if (!need && (!freeHand[p] || !freeSuit[s])) possible[c] &= ~(1 << p);
        }
        if (possible[c] !== mask) changed = true;
      }
    }
  }
}
