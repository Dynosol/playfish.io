// Run in the Firestore emulator after compiling functions/src.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
assert(process.env.FIRESTORE_EMULATOR_HOST, 'This test needs the Firestore emulator');
const fns = require('../lib/index.js');
const { decodeLobbyLog } = require('../lib/utils/gameLog.js');
const db = require('firebase-admin').firestore();

const call = (name, uid, data) => fns[name].run({
  data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { headers: {} }
});
const get = async path => (await db.doc(path).get()).data();
const user = () => `human_${randomUUID()}`;

async function testLobby() {
  const host = user(), guest = user();
  const { lobbyId } = await call('createLobby', host, { maxPlayers: 4 });
  const lobby = () => get(`lobbies/${lobbyId}`);
  const lobbyUuid = (await lobby()).uuid;
  const manage = (data, uid = host) => call('manageLobbyBot', uid, { lobbyId, lobbyUuid, ...data });
  const add = { action: 'add', team: 0, slot: 1 };
  await call('joinTeam', host, { lobbyId, team: 0 });
  await assert.rejects(manage(add, null), { code: 'unauthenticated' });
  await assert.rejects(manage({ ...add, lobbyUuid: 'reused-code' }), { code: 'failed-precondition' });
  for (const invalid of [{ team: 2 }, { slot: -1 }, { slot: 2 }, { slot: 0.5 }, { level: 'nope' }]) {
    await assert.rejects(manage({ ...add, ...invalid }), { code: 'invalid-argument' });
  }
  await assert.rejects(manage({ ...add, slot: 0 }), { code: 'failed-precondition' });
  const { botId, success } = await manage(add);
  assert(success && botId);
  const bot = (await lobby()).bots[botId];
  assert(bot.name && bot.level === 'medium' && bot.slot === 1);
  assert.equal(await get(`users/${botId}`), undefined);
  await call('joinLobby', guest, { lobbyId });
  for (const action of [add, { action: 'level', botId, level: 'easy' }, { action: 'remove', botId }]) {
    await assert.rejects(manage(action, guest), { code: 'permission-denied' });
  }
  await assert.rejects(manage({ action: 'remove', botId: guest }), { code: 'not-found' });
  await assert.rejects(manage({ action: 'level', botId }), { code: 'invalid-argument' });
  await manage({ action: 'level', botId, level: 'hard' });
  assert.deepEqual((await lobby()).bots[botId], { ...bot, level: 'hard' });
  await call('swapPlayerTeam', host, { lobbyId, playerId: botId });
  assert.equal((await lobby()).teams[botId], 1);
  assert.equal((await lobby()).bots[botId].slot, 0);

  // Concurrent clicks on one seat can create at most one bot.
  const seat = { action: 'add', team: 1, slot: 1, level: 'expert' };
  const results = await Promise.allSettled([manage(seat), manage(seat)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'failed-precondition');
  const second = results.find(r => r.status === 'fulfilled').value.botId;
  assert.equal((await lobby()).bots[second].level, 'expert');
  // An unassigned human still occupies a place in this room.
  await assert.rejects(manage(add), { code: 'failed-precondition' });
  await assert.rejects(call('joinLobby', user(), { lobbyId }), { code: 'failed-precondition' });
  await manage({ action: 'remove', botId: second });
  const removed = await lobby();
  assert(!removed.players.includes(second) && !removed.teams[second] && !removed.bots[second]);
  const events = decodeLobbyLog(removed.log, removed.logT0, removed.logUsers);
  assert(events.some(e => e.event === 'botAdded' && e.by === host && e.botId === botId &&
    e.team === 0 && e.slot === 1 && e.level === 'medium' && e.name === bot.name));
  assert(events.some(e => e.event === 'botLevelChanged' && e.botId === botId && e.level === 'hard'));
  assert(events.some(e => e.event === 'botRemoved' && e.botId === second));

  await manage(seat);
  await call('randomizeTeams', host, { lobbyId });
  const ready = await lobby();
  const positions = Object.entries(ready.bots).map(([id, b]) => [ready.teams[id], b.slot].join('/'));
  assert.equal(new Set(positions).size, 2);
  const { gameDocId } = await call('startLobby', host, { lobbyId });
  const game = await get(`games/${gameDocId}`);
  assert.deepEqual(game.bots, ready.bots);
  for (const [id, bot] of Object.entries(ready.bots)) {
    assert.equal(game.players[bot.slot * 2 + ready.teams[id]], id);
  }
  assert(game.players.every((id, i) => game.teams[id] === i % 2 && game.handCounts[id] === 12));
  await assert.rejects(manage({ action: 'remove', botId }), { code: 'failed-precondition' });
  await call('returnToLobby', host, { lobbyId, gameDocId });
  await call('leaveLobby', host, { lobbyId });
  assert.equal((await lobby()).createdBy, guest); // first remaining seat was a bot
  await call('leaveLobby', guest, { lobbyId });
  assert.equal(await lobby(), undefined);
  assert((await get(`deletedLobbies/${lobbyId}_${lobbyUuid}`)).bots[botId]);
}

async function testFullTable() {
  const host = user();
  const { lobbyId } = await call('createLobby', host, { maxPlayers: 8 });
  const lobbyUuid = (await get(`lobbies/${lobbyId}`)).uuid;
  await call('updateUsername', host, { username: 'guppy' });
  await call('joinTeam', host, { lobbyId, team: 0 });
  for (let i = 1; i < 8; i++) {
    await call('manageLobbyBot', host, { lobbyId, lobbyUuid, action: 'add', team: i % 2 });
  }
  const { bots } = await get(`lobbies/${lobbyId}`);
  assert.equal(new Set(['guppy', ...Object.values(bots).map(bot => bot.name.toLowerCase())]).size, 8);
  await call('deleteLobby', host, { lobbyId });
  for (const id of Object.keys(bots)) assert.equal(await get(`users/${id}`), undefined);
}

testLobby().then(testFullTable).then(() => {
  console.log('PASS lobby bots, seat ownership, capacity, log, lifecycle and game creation');
  process.exit(0);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
