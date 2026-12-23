// Call the real compiled server handlers against a disposable Firestore emulator.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
assert(process.env.FIRESTORE_EMULATOR_HOST, 'This test needs the Firestore emulator');
const fns = require('../lib/index.js');
const { HALF_SUITS, decodeGameLog } = require('../lib/utils/gameLog.js');
const db = require('firebase-admin').firestore();
const call = (name, uid, data) => fns[name].run({
  data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { headers: {} }
});
const read = async ref => (await ref.get()).data();
const high = ['9', '10', 'J', 'Q', 'K', 'A'].map(rank => ({ rank, suit: 'spades', halfSuit: 'high-spades' }));
const low = ['2', '3', '4', '5', '6', '7'].map(rank => ({ rank, suit: 'spades', halfSuit: 'low-spades' }));
const events = game => decodeGameLog(game.log, game.logT0, game.players);

// Alternating seats. The two humans are teammates, as are the two bots.
async function setup({ challengeMode = false, hands = [high.slice(0, 5), high.slice(5), [], []] } = {}) {
  const game = db.collection('games').doc();
  const lobby = db.collection('lobbies').doc();
  const players = ['bot', 'host', 'bot', 'guest'].map(prefix => `${prefix}_${randomUUID()}`);
  const [bot, host, partner, guest] = players;
  const teams = { [bot]: 0, [host]: 1, [partner]: 0, [guest]: 1 };
  const bots = { [bot]: { name: 'Minnow', level: 'expert' }, [partner]: { name: 'Guppy', level: 'medium' } };
  const roster = { players, teams, bots };
  const lobbyUuid = randomUUID();
  const active = new Set(hands.flat().map(c => c.halfSuit));
  const batch = db.batch();
  batch.set(lobby, {
    ...roster, uuid: lobbyUuid, createdBy: host, status: 'playing', onGoingGame: game.id,
    historicalScores: { 0: 0, 1: 0 }, maxPlayers: 4, createdAt: new Date()
  });
  batch.set(game, {
    ...roster, uuid: randomUUID(), gameId: lobby.id, lobbyUuid, currentTurn: bot, turnOrder: players,
    handCounts: Object.fromEntries(players.map((id, i) => [id, hands[i].length])),
    completedHalfsuits: HALF_SUITS.filter(s => !active.has(s)), scores: { 0: 5 - active.size, 1: 3 },
    challengeMode, bluffQuestions: false, declarationMode: 'own-turn', harshDeclarations: true,
    highSuitsDouble: false, gameOver: null, turnActed: false, leftPlayer: null, declarePhase: null,
    challengePhase: null, turns: [], declarations: [], replayVotes: [], log: [], logT0: Date.now(),
    createdAt: new Date(), lastActivityAt: 0
  });
  players.forEach((id, i) => batch.set(game.collection('hands').doc(id), { cards: hands[i] }));
  await batch.commit();
  const invoke = (name, uid, data = {}) => call(name, uid, { gameDocId: game.id, ...data });
  const advance = (expectedLogLength, uid = host) => invoke('advanceBot', uid, { expectedLogLength });
  return { game, lobby, bot, host, partner, guest, bots, invoke, advance };
}

async function testEndgame() {
  const { game, lobby, bot, host, guest, bots, invoke, advance } = await setup();
  await assert.rejects(advance(0, null), { code: 'unauthenticated' });
  await assert.rejects(advance(0, 'spectator'), { code: 'permission-denied' });
  await game.update({ leftPlayer: { odId: guest, odAt: Date.now(), reason: 'left' } });
  assert.equal((await advance(0)).advanced, false);
  await game.update({ leftPlayer: null, declarePhase: { active: true, declareeId: guest } });
  assert.equal((await advance(0)).advanced, false);
  // A future timestamp keeps this check independent of emulator speed.
  await game.update({ declarePhase: null, lastActivityAt: Date.now() + 10000 });
  const early = await advance(0);
  assert(!early.advanced && early.retryAfterMs > 0);
  assert.deepEqual((await read(game)).log, []);
  await game.update({ lastActivityAt: 0 });
  const race = await Promise.all([advance(0, host), advance(0, guest)]);
  assert.equal(race.filter(r => r.advanced).length, 1);
  const after = await read(game);
  assert.equal(after.currentTurn, bot);
  assert.equal(after.turns.length, 1);
  assert.deepEqual(after.turns[0].card, high[5]);
  assert.equal(after.turns[0].targetId, host);
  assert.equal(after.handCounts[bot], 6);
  assert.equal(after.handCounts[host], 0);
  assert.equal(after.playerHands, undefined);
  assert.deepEqual((await read(game.collection('hands').doc(host))).cards, []);
  assert.deepEqual((await read(game.collection('hands').doc(bot))).cards, high);

  // The successful asker still holds the turn. Replaying the old request
  // must not advance to the declaration even after the pacing delay.
  await game.update({ lastActivityAt: 0 });
  assert.equal((await advance(0)).advanced, false);
  assert.equal((await advance(after.log.length)).advanced, true);
  const won = await read(game);
  assert.deepEqual(won.gameOver, { winner: 0 });
  assert.deepEqual(won.scores, { 0: 5, 1: 3 });
  assert.equal(won.declarations.length, 1);
  assert.equal(won.declarations[0].correct, true);
  assert.equal(won.declarePhase, null);
  assert.equal(won.handCounts[bot], 0);
  assert.deepEqual(events(won).filter(e => ['ask', 'declare', 'gameOver'].includes(e.event))
    .map(e => e.event), ['ask', 'declare', 'gameOver']);
  assert.equal((await advance(won.log.length)).advanced, false);
  assert.deepEqual((await read(lobby)).historicalScores, { 0: 1, 1: 0 });

  // Only one non-host human. No bot votes arrive.
  assert.equal((await invoke('voteForReplay', guest)).shouldReplay, true);
  const nextId = (await read(lobby)).onGoingGame;
  assert.notEqual(nextId, game.id);
  const rematch = await read(db.collection('games').doc(nextId));
  assert.deepEqual(rematch.bots, bots);
  assert.equal(rematch.handCounts[bot], 12);
  assert.deepEqual(rematch.replayVotes, []);
}

async function testChallenges() {
  const pass = await setup({ challengeMode: true });
  await pass.invoke('startChallenge', pass.host, { halfSuit: 'high-spades' });
  await pass.game.update({ lastActivityAt: 0 });
  assert.equal((await pass.advance(1)).advanced, true);
  const waiting = await read(pass.game);
  assert.equal(waiting.challengePhase.responses[pass.bot], 'pass');
  assert.equal(waiting.challengePhase.challengerMustDeclare, true);
  assert.equal(waiting.declarePhase.declareeId, pass.host);
  assert.equal(waiting.turns.length, 0);

  // The challenged bot with a complete set is off turn. Its empty-handed
  // teammate passes automatically, leaving the bot to answer the challenge.
  const claim = await setup({ challengeMode: true, hands: [[], low, high, []] });
  await claim.invoke('startChallenge', claim.host, { halfSuit: 'high-spades' });
  await claim.game.update({ lastActivityAt: 0 });
  assert.equal((await claim.advance(1)).advanced, true);
  const resolved = await read(claim.game);
  assert.equal(resolved.challengePhase, null);
  assert.equal(resolved.declarePhase, null);
  assert.equal(resolved.declarations[0].declareeId, claim.partner);
  assert.equal(resolved.declarations[0].correct, true);
  assert.equal(resolved.scores[0], 4);
  assert.equal(resolved.currentTurn, claim.bot);
  assert.equal(resolved.turnActed, false);
  assert(events(resolved).some(e => e.event === 'challengeResponse' && e.response === 'declare'));

  await claim.game.update({ lastActivityAt: 0 });
  assert.equal((await claim.advance(resolved.log.length)).advanced, true);
  const passed = await read(claim.game);
  assert.equal(passed.currentTurn, claim.host);
  assert.equal(events(passed).at(-1).event, 'pass');
  await claim.game.update({ lastActivityAt: 0 });
  assert.equal((await claim.advance(passed.log.length)).advanced, false);
}

testEndgame().then(testChallenges).then(() => {
  console.log('PASS bot actions, pacing, concurrent calls, challenges and rematches');
  process.exit(0);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
