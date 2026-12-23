// Run from functions/ after the TypeScript build. No Firebase emulator required.
const test = require('node:test');
const assert = require('node:assert/strict');
const { decide, isBotLevel, knownDeclaration } = require('../lib/bots');
const { publicKnowledge, infer } = require('../lib/bots/knowledge');
const { sampler } = require('../lib/bots/sampling');

const levels = ['easy', 'medium', 'hard', 'expert'];
const seeded = seed => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000);
const view = overrides => ({
  seat: 0, hand: [0, 1, 2, 3, 6], counts: [5, 2, 2, 3], active: [0, 1],
  scores: [0, 0], bluffQuestions: false, highSuitsDouble: false, harshDeclarations: true,
  turns: [], ...overrides,
});

test('levels, focus and deterministic search use only the observing seat', () => {
  for (const level of levels) assert.equal(isBotLevel(level), true);
  for (const value of ['random', 'Easy', {}, null, 1]) assert.equal(isBotLevel(value), false);
  const v = view();
  const original = structuredClone(v);
  const rng = seeded(3);
  const easySets = new Set();
  for (let i = 0; i < 50; i++) {
    easySets.add(Math.floor(decide(v, 'easy', rng).card / 6));
    assert.ok([4, 5].includes(decide(v, 'medium', rng).card));
  }
  assert.equal(easySets.size, 2);
  let draws = 0;
  const stream = seeded(77);
  const expert = decide(v, 'expert', () => { draws++; return stream(); });
  assert.ok(draws > 8);
  assert.deepEqual(expert, decide(v, 'expert', seeded(77)));
  assert.deepEqual(v, original);
});

test('all levels take a known card and follow later transfers', () => {
  const v = view({
    counts: [5, 3, 1, 3],
    turns: [
      { asker: 1, target: 2, card: 8, success: true },
      { asker: 1, target: 0, card: 9, success: false },
    ],
  });
  for (const level of levels) {
    assert.deepEqual(decide(v, level, seeded(1)), { kind: 'ask', target: 1, card: 8 });
  }
  v.turns.push({ asker: 2, target: 1, card: 8, success: true });
  const shared = publicKnowledge(v);
  assert.equal(shared.possible[8], 1 << 2);
  assert.equal(shared.minimum[4 + 1], 1);
  assert.equal(shared.minimum[4 + 2], 2);
});

test('deductions account for bluff questions and ignore retired sets', () => {
  for (const bluffQuestions of [false, true]) {
    const v = view({
      hand: [0, 1, 2, 3], counts: [4, 3, 2, 3], bluffQuestions,
      turns: [
        { asker: 2, target: 1, card: 37, success: true },
        { asker: 2, target: 3, card: 4, success: false },
      ],
    });
    const shared = publicKnowledge(v);
    assert.equal(shared.possible[37], 0);
    assert.equal(shared.minimum[6 * 4 + 2], 0);
    const k = infer(v, shared, true);
    assert.equal(k.possible[5] === 1 << 2, !bluffQuestions);
    assert.equal(shared.possible[5], 15);
  }
});

test('challenge answers require proof of the entire assignment', () => {
  const v = view({
    hand: [0, 1, 2, 3, 4], counts: [5, 3, 1, 3],
    turns: [{ asker: 2, target: 3, card: 3, success: false }],
  });
  assert.equal(knownDeclaration(v, 'medium', 0), null);
  assert.equal(knownDeclaration(v, 'expert', 7), null);
  const owners = [0, 0, 0, 0, 0, 2];
  for (const level of ['hard', 'expert']) {
    assert.deepEqual(knownDeclaration(v, level, 0), owners);
    assert.deepEqual(decide(v, level), { kind: 'declare', halfSuit: 0, owners });
  }
});

test('a feasible sample preserves capacities, public evidence and private cards', () => {
  const v = view({
    hand: [0, 6], counts: [2, 4, 3, 3],
    turns: [
      { asker: 1, target: 2, card: 4, success: true },
      { asker: 1, target: 0, card: 5, success: false },
    ],
  });
  const k = infer(v, publicKnowledge(v), true);
  const sample = sampler(v, k);
  const rng = seeded(9);
  for (let i = 0; i < 50; i++) {
    const deal = sample(rng);
    assert.deepEqual(v.counts.map((_, p) => deal.filter(x => x === p).length), v.counts);
    assert.equal(deal[0], 0);
    assert.equal(deal[6], 0);
    assert.equal(deal[4], 1);
    assert.notEqual(deal[5], 1);
    assert.ok(deal.slice(0, 6).filter(p => p === 1).length >= 2);
    assert.ok(deal.slice(12).every(p => p === -1));
  }
  k.possible[3] = 0;
  assert.equal(sampler(v, k)(rng), null);
});

test('passing and empty-handed final declarations obey turn rules', () => {
  for (const level of levels) {
    const v = view({ hand: [], counts: [0, 6, 6, 0] });
    assert.deepEqual(decide(v, level), { kind: 'pass', target: 2 });
    v.counts = [0, 0, 0, 12];
    assert.deepEqual(decide(v, level), { kind: 'pass', target: 3 });
    v.counts = [0, 0, 2, 0, 4, 0];
    v.active = [7];
    const move = decide(v, level, seeded(1));
    assert.equal(move.kind, 'declare');
    assert.equal(move.halfSuit, 7);
    assert.deepEqual(move.owners.sort(), [2, 2, 4, 4, 4, 4]);
  }
});

test('when no capture is possible, pass clues then break a stalled round', () => {
  const v = view({ hand: [0, 1], counts: [2, 2, 2, 2, 2, 2] });
  for (let i = 0; i < 18; i++) {
    const p = [1, 3, 5][i % 3];
    v.turns.push(
      { asker: 0, target: p, card: 2 + Math.floor(i / 3) % 4, success: false },
      { asker: p, target: 0, card: p === 1 ? 8 : 6, success: false },
    );
    if (i === 11) assert.equal(decide(v, 'hard', seeded(1)).kind, 'ask');
  }
  const move = decide(v, 'hard', seeded(1));
  assert.equal(move.halfSuit, 0);
  assert.deepEqual(move.owners.sort(), [0, 0, 2, 2, 4, 4]);
  assert.equal(decide({ ...v, stall: 0 }, 'hard', seeded(1)).kind, 'ask');
});
