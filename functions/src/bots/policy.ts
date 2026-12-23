import type { Knowledge } from './knowledge';
import { BotLevel, BotMove, BotView, GROUPS, MEMBERS, Random, pick, points, shuffle, teamMask } from './model';
import { sampler } from './sampling';

export const SAMPLES = 8;
const WIDTH = 3;
const SURE = 16; // higher than any focus score

export function knownOwners(v: BotView, k: Knowledge, s: number): number[] | null {
  const team = teamMask(v.seat);
  const owners = [];
  for (const c of GROUPS[s]) {
    const mask = k.possible[c];
    if (!(mask & team) || MEMBERS[mask].length !== 1) return null;
    owners.push(MEMBERS[mask][0]);
  }
  return owners;
}

export function misses(v: BotView): number {
  if (v.stall !== undefined) return v.stall;
  let i = v.turns.length;
  while (i > 0 && !v.turns[i - 1].success) i--;
  return v.turns.length - i;
}

type Buckets = Map<number, BotMove[]>;

function ask(buckets: Buckets, rank: number, target: number, card: number): void {
  let list = buckets.get(rank);
  if (!list) buckets.set(rank, list = []);
  list.push({ kind: 'ask', target, card });
}

/** A singleton result means play immediately. Expert may compare several asks. */
export function choices(v: BotView, shared: Knowledge, k: Knowledge, level: BotLevel, rng: Random): BotMove[] {
  const live = v.counts.reduce((mask, size, p) => size ? mask | (1 << p) : mask, 0);
  const team = teamMask(v.seat);
  const foes = live & ~team;
  if (!v.hand.length && foes) {
    return [{ kind: 'pass', target: pick(MEMBERS[live & team || live], rng) }];
  }

  const buckets: Buckets = new Map();
  const located = Array<number>(8).fill(0);
  for (const s of v.active) {
    const owners = knownOwners(v, k, s);
    if (owners) return [{ kind: 'declare', halfSuit: s, owners }];
    for (const c of GROUPS[s]) {
      const mask = k.possible[c];
      if ((mask & team) && MEMBERS[mask].length === 1) located[s]++;
    }
    if (!GROUPS[s].some(c => k.possible[c] === 1 << v.seat)) continue;
    const focus = level === 'easy' ? 0 : 2 * located[s] + points(v, s);
    for (const c of GROUPS[s]) {
      const mask = k.possible[c];
      const rank = focus + (MEMBERS[mask].length === 1 ? SURE : 0);
      for (const target of MEMBERS[mask & foes]) ask(buckets, rank, target, c);
    }
  }
  const sure = [...buckets.keys()].some(rank => rank >= SURE);
  if (!buckets.size && foes) signal(v, shared, foes, buckets);
  if (!buckets.size) {
    // If opponents are out, even an empty-handed player must finish the claims.
    return [guess(v, k, located, !foes && level === 'expert', rng)];
  }

  const ranks = [...buckets.keys()].sort((a, b) => b - a);
  if (level !== 'expert') return [pick(buckets.get(ranks[0])!, rng)];
  const shortlist: BotMove[] = [];
  for (const rank of ranks) {
    if (sure && rank < SURE) break;
    const group = buckets.get(rank)!;
    shuffle(group, rng);
    shortlist.push(...group.slice(0, WIDTH - shortlist.length));
    if (shortlist.length === WIDTH) break;
  }
  return shortlist;
}

// A deliberate miss can rule out a holder for a teammate. Prefer new clues
// and avoid repeatedly handing control to the same opponent.
function signal(v: BotView, shared: Knowledge, foes: number, buckets: Buckets): void {
  const stall = misses(v);
  const n = v.counts.length;
  if (stall >= Math.max(24, n * n)) return;
  const visits = Array<number>(n).fill(0);
  for (let i = Math.max(0, v.turns.length - stall); i < v.turns.length; i++) {
    visits[v.turns[i].target]++;
  }
  const me = v.bluffQuestions ? 0 : 1 << v.seat;
  for (const s of v.active) {
    if (!GROUPS[s].some(c => v.hand.includes(c))) continue;
    const newSuit = !shared.minimum[s * n + v.seat];
    for (const c of GROUPS[s]) {
      if (v.hand.includes(c)) continue;
      for (const p of MEMBERS[foes]) {
        const clue = newSuit || (shared.possible[c] & (me | (1 << p)));
        ask(buckets, (clue ? stall + 1 : 0) - visits[p], p, c);
      }
    }
  }
}

// Place all six cards jointly. Individual guesses can overfill a teammate's
// hand or use a slot already needed to satisfy another half-suit.
function guess(v: BotView, k: Knowledge, located: number[], vote: boolean, rng: Random): BotMove {
  const team = teamMask(v.seat);
  const order = v.active.slice().sort((a, b) => located[b] - located[a]);
  if (vote) {
    const sample = sampler(v, k);
    const votes = new Map<string, number>();
    let best: BotMove | undefined;
    let most = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const deal = sample(rng);
      if (!deal) break;
      for (const halfSuit of order) {
        const owners = GROUPS[halfSuit].map(c => deal[c]);
        const key = halfSuit + owners.join('');
        const count = (votes.get(key) ?? 0) + 1;
        votes.set(key, count);
        if (count > most) {
          most = count;
          best = { kind: 'declare', halfSuit, owners };
        }
      }
    }
    if (best) return best;
  }
  for (const halfSuit of order) {
    const possible = k.possible.slice();
    for (const c of GROUPS[halfSuit]) possible[c] &= team;
    const deal = sampler(v, { possible, minimum: k.minimum })(rng);
    if (deal) return { kind: 'declare', halfSuit, owners: GROUPS[halfSuit].map(c => deal[c]) };
  }
  // If nobody can prove a claim and the table keeps stalling, concede one set.
  const halfSuit = order[0];
  const owners = GROUPS[halfSuit].map(c => {
    const eligible = MEMBERS[k.possible[c] & team];
    return eligible.length ? pick(eligible, rng) : v.seat;
  });
  return { kind: 'declare', halfSuit, owners };
}
