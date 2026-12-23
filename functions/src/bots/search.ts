import { Knowledge, infer, publicKnowledge } from './knowledge';
import { BotMove, BotView, GROUPS, Random, points } from './model';
import { SAMPLES, choices, misses } from './policy';
import { sampler } from './sampling';

// Same short search and evaluation as simulator/fish/search.py. At most
// 8 shared deals x 3 questions x 4 moves, including the candidate itself.
const DEPTH = 4;
const CONTROL = [-0.85, -0.40, -0.16, 0, 0.16, 0.40, 0.85];

export function search(view: BotView, k: Knowledge, moves: BotMove[], rng: Random): BotMove {
  const sample = sampler(view, k);
  const totals = moves.map(() => 0);
  for (let trial = 0; trial < SAMPLES; trial++) {
    const deal = sample(rng);
    if (!deal) return moves[0];
    const seed = Math.floor(rng() * 0x100000000);
    for (let i = 0; i < moves.length; i++) {
      // Identical random tie breaks at the start of every branch of this deal.
      let state = seed;
      const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 0x100000000);
      totals[i] += rollout(view, deal.slice(), moves[i], next);
    }
  }
  return moves[totals.indexOf(Math.max(...totals))];
}

function rollout(root: BotView, owners: number[], first: BotMove, rng: Random): number {
  const team = root.seat % 2;
  const v: BotView = {
    ...root, turns: root.turns.slice(), stall: misses(root),
    counts: root.counts.slice(), scores: [...root.scores],
  };
  for (let depth = 0; depth < DEPTH; depth++) {
    let move = first;
    if (depth) {
      // A simulated seat gets only its own hand and the same public record.
      // Never reuse the root seat's deductions or the sampled deal as input.
      v.hand = [];
      for (let c = 0; c < owners.length; c++) if (owners[c] === v.seat) v.hand.push(c);
      const shared = publicKnowledge(v);
      move = choices(v, shared, infer(v, shared, false), 'medium', rng)[0];
    }
    advance(v, owners, move);
    if (!v.active.length || Math.max(...v.scores) >= (v.highSuitsDouble ? 7 : 5)) {
      return 16 * Math.sign(v.scores[team] - v.scores[1 - team]);
    }
  }

  let value = v.scores[team] - v.scores[1 - team];
  for (const s of v.active) {
    let count = 0;
    for (const c of GROUPS[s]) if (owners[c] % 2 === team) count++;
    value += points(v, s) * CONTROL[count];
  }
  return value + (v.seat % 2 === team ? 0.08 : -0.08);
}

/** Advance one hypothetical deal. Only this referee inspects hidden cards. */
function advance(v: BotView, owners: number[], move: BotMove): void {
  if (move.kind === 'pass') {
    v.seat = move.target;
  } else if (move.kind === 'ask') {
    const { target, card } = move;
    const success = owners[card] === target;
    v.turns.push({ asker: v.seat, target, card, success });
    if (success) {
      owners[card] = v.seat;
      v.counts[v.seat]++;
      v.counts[target]--;
      v.stall = 0;
    } else {
      v.seat = target;
      v.stall = (v.stall ?? 0) + 1;
    }
  } else {
    const team = v.seat % 2;
    const cards = GROUPS[move.halfSuit];
    if (cards.every((c, i) => owners[c] === move.owners[i])) {
      v.scores[team] += points(v, move.halfSuit);
    } else if (v.harshDeclarations || cards.some(c => owners[c] % 2 !== team)) {
      v.scores[1 - team] += points(v, move.halfSuit);
    }
    for (const c of cards) {
      v.counts[owners[c]]--;
      owners[c] = -1;
    }
    v.active = v.active.filter(s => s !== move.halfSuit);
    v.stall = 0;
  }
}
