// Game-mechanics regression tests. They call the real handlers (compiled to functions/lib) against
// the Firestore emulator, so no Firebase project or billing is involved. From functions/:
//   pnpm run build && pnpm test
// Optional argument: a directory whose index.js exports the handlers (defaults to ../lib).
const path = require('path');
const libDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'lib'));
const fns = require(path.join(libDir, 'index.js'));
const gameLog = require(path.join(__dirname, '..', 'lib', 'utils', 'gameLog.js'));
const admin = require('firebase-admin');
const db = admin.firestore();

let failures = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ''}`);
  if (!ok) failures++;
};

const call = async (fn, uid, data) => {
  // Rate limits are per user per minute; tests make far more calls than a human would
  const rl = await db.collection('rateLimits').get();
  await Promise.all(rl.docs.map(d => d.ref.delete()));
  return fns[fn].run({ data, auth: { uid, token: {} }, rawRequest: { headers: {} } });
};
const callErr = async (fn, uid, data) => {
  try { await call(fn, uid, data); return null; } catch (e) { return e.code || String(e); }
};
const get = async (p) => (await db.doc(p).get()).data();
const exists = async (p) => (await db.doc(p).get()).exists;

const RANKS_LOW = ['2', '3', '4', '5', '6', '7'];
const card = (rank, suit) => ({ suit, rank, halfSuit: `${RANKS_LOW.includes(rank) ? 'low' : 'high'}-${suit}` });
const C = (s) => { // "2S" -> card
  const suit = { S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' }[s.slice(-1)];
  return card(s.slice(0, -1), suit);
};
const ALL_HS = ['spades', 'hearts', 'diamonds', 'clubs'].flatMap(s => [`low-${s}`, `high-${s}`]);

// A 2v2 game with explicit hands. Seats: A(0) B(1) Cc(0) D(1)
const setupGame = async (id, { hands, currentTurn = 'A', completed = [], scores = { 0: 0, 1: 0 }, lobbyId = `lobby-${id}`, legacy = false, ...rest }) => {
  const players = ['A', 'B', 'Cc', 'D'];
  const teams = { A: 0, B: 1, Cc: 0, D: 1 };
  const parsed = Object.fromEntries(players.map(p => [p, (hands[p] || []).map(C)]));
  const doc = {
    uuid: `uuid-${id}`, lobbyUuid: `lu-${lobbyId}`, gameId: lobbyId, players, teams, currentTurn, turnOrder: players, turns: [],
    scores, completedHalfsuits: completed, declarations: [], declarePhase: null, gameOver: null, replayVotes: [],
    leftPlayer: null, createdAt: new Date(), lastActivityAt: Date.now(), challengeMode: false, turnActed: false,
    challengePhase: null, bluffQuestions: false, declarationMode: 'own-turn', harshDeclarations: true, highSuitsDouble: false,
    ...rest
  };
  if (legacy) doc.playerHands = parsed;
  else doc.handCounts = Object.fromEntries(players.map(p => [p, parsed[p].length]));
  await db.doc(`games/${id}`).set(doc);
  if (!legacy) await Promise.all(players.map(p => db.doc(`games/${id}/hands/${p}`).set({ cards: parsed[p] })));
  await db.doc(`lobbies/${lobbyId}`).set({
    name: lobbyId, uuid: `lu-${lobbyId}`, players, teams, maxPlayers: 4, status: 'playing', createdBy: 'A',
    createdAt: new Date(), onGoingGame: id, historicalScores: { 0: 0, 1: 0 }, lastActivityAt: Date.now(), stale: false
  });
};
const hand = async (gameId, p) => ((await get(`games/${gameId}/hands/${p}`))?.cards || []).map(c => c.rank + c.suit[0].toUpperCase()).sort();
const declare = async (gameId, uid, halfSuit, assignments, team) => {
  await call('startDeclaration', uid, { gameDocId: gameId });
  await call('selectDeclarationHalfSuit', uid, { gameDocId: gameId, halfSuit });
  const g = await get(`games/${gameId}`);
  return call('finishDeclaration', uid, { gameDocId: gameId, halfSuit, team: team ?? g.declarePhase.selectedTeam, assignments });
};
const assign = (pairs) => Object.fromEntries(pairs.map(([c, p]) => { const k = C(c); return [`${k.suit}-${k.rank}`, p]; }));

(async () => {
  // ───────── Lobby → game creation ─────────
  const { lobbyId } = await call('createLobby', 'h', { name: 'Test Lobby', maxPlayers: 6 });
  check('createLobby returns an id', typeof lobbyId === 'string');
  const MIN = 60 * 1000, HOUR = 60 * MIN;
  const created = await get(`lobbies/${lobbyId}`);
  check('new lobby is due for a stale check in 30 min', created.nextCheckAt === created.lastActivityAt + 30 * MIN);
  check('maxPlayers 8 allowed', (await callErr('createLobby', 'x8', { maxPlayers: 8 })) === null);
  check('maxPlayers 5 rejected', (await callErr('createLobby', 'x5', { maxPlayers: 5 })) === 'invalid-argument');
  check('maxPlayers 2 rejected (4/6/8 only)', (await callErr('createLobby', 'x2', { maxPlayers: 2 })) === 'invalid-argument');
  check('profane lobby name rejected server-side', (await callErr('createLobby', 'xp', { maxPlayers: 4, name: 'crap lobby' })) === 'invalid-argument');
  for (const p of ['p2', 'p3', 'p4', 'p5', 'p6']) await call('joinLobby', p, { lobbyId });
  check('7th player rejected (full)', (await callErr('joinLobby', 'p7', { lobbyId })) === 'failed-precondition');
  check('joined players recorded', (await get(`lobbies/${lobbyId}`)).players.length === 6);
  check('user currentLobbyId set on join', (await get('users/p4')).currentLobbyId === lobbyId);
  for (const [p, t] of [['h', 0], ['p2', 0], ['p3', 0], ['p4', 1], ['p5', 1], ['p6', 1]]) await call('joinTeam', p, { lobbyId, team: t });
  check('non-host cannot start', (await callErr('startLobby', 'p2', { lobbyId })) === 'permission-denied');
  const { gameDocId } = await call('startLobby', 'h', { lobbyId });
  const started = await get(`lobbies/${lobbyId}`);
  check('playing lobby is next checked in 24h', started.nextCheckAt === started.lastActivityAt + 24 * HOUR);
  check('double start rejected', (await callErr('startLobby', 'h', { lobbyId })) === 'failed-precondition');
  const g0 = await get(`games/${gameDocId}`);
  check('game doc has no public hands', g0.playerHands === undefined);
  check('teams alternate around the table', g0.players.every((p, i) => g0.teams[p] === i % 2));
  check('everyone dealt 8 (handCounts)', Object.values(g0.handCounts).every(n => n === 8));
  const allCards = (await Promise.all(g0.players.map(p => get(`games/${gameDocId}/hands/${p}`)))).flatMap(h => h.cards);
  check('48 distinct cards, no 8s', allCards.length === 48 && new Set(allCards.map(c => c.suit + c.rank)).size === 48 && !allCards.some(c => c.rank === '8'));
  check('lobby points at the game', (await get(`lobbies/${lobbyId}`)).onGoingGame === gameDocId);
  const dealDoc = await get(`gameDeals/${gameDocId}`);
  check('initial deal stored privately (48 seats, 8 each)', dealDoc && dealDoc.deal.length === 48 &&
    [0, 1, 2, 3, 4, 5].every(seat => dealDoc.deal.split('').filter(c => c === String(seat)).length === 8) && g0.deal === undefined);
  const decodedDeal = gameLog.decodeDeal(dealDoc.deal, dealDoc.players);
  const realHand = (await get(`games/${gameDocId}/hands/${g0.players[0]}`)).cards.map(c => c.suit + c.rank).sort();
  check('deal decodes back to the real hands', JSON.stringify(decodedDeal[g0.players[0]].map(c => c.suit + c.rank).sort()) === JSON.stringify(realHand));
  const lobbyNow = await get(`lobbies/${lobbyId}`);
  const lobbyEvents = gameLog.decodeLobbyLog(lobbyNow.log, lobbyNow.logT0, lobbyNow.logUsers).map(e => e.event);
  check('lobby log records create, joins, teams and start', lobbyEvents[0] === 'created' &&
    lobbyEvents.filter(e => e === 'joined').length === 5 && lobbyEvents.filter(e => e === 'team').length === 6 && lobbyEvents.at(-1) === 'gameStarted');
  check('leaving lobby mid-game rejected', (await callErr('leaveLobby', 'p2', { lobbyId })) === 'failed-precondition');
  check('creating another lobby mid-game rejected', (await callErr('createLobby', 'p3', { maxPlayers: 4 })) === 'failed-precondition');
  check('non-host cannot end a running game', (await callErr('returnToLobby', 'p2', { lobbyId })) === 'permission-denied');
  await call('returnToLobby', 'h', { lobbyId });
  check('host return-all archives running game as unfinished', !(await exists(`games/${gameDocId}`)) && (await get(`unfinishedGames/${gameDocId}`))?.endReason === 'abandoned');
  check('...and its hands', (await db.collection(`games/${gameDocId}/hands`).get()).empty);
  check('lobby back to waiting', (await get(`lobbies/${lobbyId}`)).status === 'waiting');
  const returned = await get(`lobbies/${lobbyId}`);
  check('back in the lobby: stale check due in 30 min again', returned.nextCheckAt === returned.lastActivityAt + 30 * MIN);

  // Fewer than 4 players can't start
  const { lobbyId: tiny } = await call('createLobby', 't1', { maxPlayers: 4 });
  await call('joinLobby', 't2', { lobbyId: tiny });
  await call('joinTeam', 't1', { lobbyId: tiny, team: 0 });
  await call('joinTeam', 't2', { lobbyId: tiny, team: 1 });
  check('1v1 cannot start', (await callErr('startLobby', 't1', { lobbyId: tiny })) === 'failed-precondition');

  // Switching lobbies is all-or-nothing
  const { lobbyId: full } = await call('createLobby', 'f1', { maxPlayers: 4 });
  for (const p of ['f2', 'f3', 'f4']) await call('joinLobby', p, { lobbyId: full });
  check('joining a full lobby fails…', (await callErr('joinLobby', 't2', { lobbyId: full })) === 'failed-precondition');
  check('…and keeps your old seat', (await get(`lobbies/${tiny}`)).players.includes('t2') && (await get('users/t2')).currentLobbyId === tiny);
  const { lobbyId: other } = await call('createLobby', 'o1', { maxPlayers: 4 });
  await call('joinLobby', 't2', { lobbyId: other });
  check('switching lobbies moves you in one step', !(await get(`lobbies/${tiny}`)).players.includes('t2') &&
    (await get(`lobbies/${other}`)).players.includes('t2') && (await get('users/t2')).currentLobbyId === other);
  await call('createLobby', 't1', { maxPlayers: 4 });
  check('creating a lobby from an emptied one archives the old one', !(await exists(`lobbies/${tiny}`)));

  // ───────── Asking ─────────
  await setupGame('ask', { hands: { A: ['2S', '9H'], B: ['3S', 'QH'], Cc: ['4S'], D: ['5S', 'KH'] } });
  check('not your turn', (await callErr('askForCard', 'B', { gameDocId: 'ask', targetId: 'A', card: C('2S') })) === 'failed-precondition');
  check('cannot ask a teammate', (await callErr('askForCard', 'A', { gameDocId: 'ask', targetId: 'Cc', card: C('4S') })) === 'failed-precondition');
  check('must hold the half-suit', (await callErr('askForCard', 'A', { gameDocId: 'ask', targetId: 'B', card: C('2D') })) === 'failed-precondition');
  check('cannot ask for own card', (await callErr('askForCard', 'A', { gameDocId: 'ask', targetId: 'B', card: C('2S') })) === 'failed-precondition');
  check('forged halfSuit is ignored', (await callErr('askForCard', 'A', { gameDocId: 'ask', targetId: 'B', card: { suit: 'diamonds', rank: '3', halfSuit: 'low-spades' } })) === 'failed-precondition');
  check('rank 8 rejected', (await callErr('askForCard', 'A', { gameDocId: 'ask', targetId: 'B', card: { suit: 'spades', rank: '8' } })) === 'invalid-argument');
  await call('askForCard', 'A', { gameDocId: 'ask', targetId: 'B', card: C('3S') });
  let g = await get('games/ask');
  check('hit: card moves', JSON.stringify(await hand('ask', 'A')) === JSON.stringify(['2S', '3S', '9H']) && JSON.stringify(await hand('ask', 'B')) === JSON.stringify(['QH']));
  check('hit: counts update', g.handCounts.A === 3 && g.handCounts.B === 1);
  check('hit: asker keeps turn', g.currentTurn === 'A' && g.turns.length === 1 && g.turns[0].success === true);
  await call('askForCard', 'A', { gameDocId: 'ask', targetId: 'D', card: C('7S') });
  g = await get('games/ask');
  check('miss: turn passes to target', g.currentTurn === 'D' && g.turnActed === false && g.turns[1].success === false);
  check('miss: hands unchanged', g.handCounts.D === 2);
  const askEvents = gameLog.decodeGameLog(g.log, g.logT0, g.players);
  check('asks are logged with player, target, card and result', askEvents.length === 2 &&
    askEvents[0].event === 'ask' && askEvents[0].player === 'A' && askEvents[0].target === 'B' &&
    askEvents[0].card.rank === '3' && askEvents[0].card.suit === 'spades' && askEvents[0].success === true &&
    askEvents[1].success === false && askEvents[1].at >= askEvents[0].at && Math.abs(askEvents[1].at - Date.now()) < 60000);
  check('deadlineAt tracks the next hour of inactivity', Math.abs(g.deadlineAt - (g.lastActivityAt + 3600000)) < 5);

  // Legacy game (hands on the game doc) migrates on first write
  await setupGame('legacy', { legacy: true, hands: { A: ['2S'], B: ['3S'], Cc: ['4S'], D: ['5S'] } });
  await call('askForCard', 'A', { gameDocId: 'legacy', targetId: 'B', card: C('3S') });
  g = await get('games/legacy');
  check('legacy game: hands moved off the game doc', g.playerHands === undefined && g.handCounts.A === 2 && g.handCounts.B === 0);
  check('legacy game: private hands written', JSON.stringify(await hand('legacy', 'A')) === JSON.stringify(['2S', '3S']));
  check('cannot ask a player with no cards', (await callErr('askForCard', 'A', { gameDocId: 'legacy', targetId: 'B', card: C('4S') })) === 'failed-precondition');

  // ───────── Declarations ─────────
  const sixLowSpades = { A: ['2S', '3S', '4S'], Cc: ['5S', '6S', '7S'], B: ['9S'], D: ['10S'] };
  await setupGame('decl', { hands: sixLowSpades });
  await call('startDeclaration', 'A', { gameDocId: 'decl' });
  await call('selectDeclarationHalfSuit', 'A', { gameDocId: 'decl', halfSuit: 'low-spades' });
  g = await get('games/decl');
  check('selecting a half-suit also fixes your own team', g.declarePhase.selectedTeam === 0);
  check('cannot declare for the other team', (await callErr('finishDeclaration', 'A', { gameDocId: 'decl', halfSuit: 'low-spades', team: 1, assignments: {} })) === 'failed-precondition');
  check('cannot swap the half-suit at finish', (await callErr('finishDeclaration', 'A', { gameDocId: 'decl', halfSuit: 'high-spades', team: 0, assignments: assign([['9S', 'A'], ['10S', 'A'], ['JS', 'A'], ['QS', 'A'], ['KS', 'A'], ['AS', 'A']]) })) === 'failed-precondition');
  check('bogus half-suit rejected', (await callErr('finishDeclaration', 'A', { gameDocId: 'decl', halfSuit: 'low-foo', team: 0, assignments: {} })) === 'invalid-argument');
  await call('finishDeclaration', 'A', { gameDocId: 'decl', halfSuit: 'low-spades', team: 0, assignments: assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]) });
  g = await get('games/decl');
  check('correct declaration scores for declarer', g.scores[0] === 1 && g.scores[1] === 0 && g.declarations[0].correct === true);
  check('declared cards leave play', g.handCounts.A === 0 && g.handCounts.Cc === 0 && g.completedHalfsuits.includes('low-spades'));
  check('declarer keeps the turn', g.currentTurn === 'A');

  // Paused games: no declaring while someone else has left; an inactive player resumes only within 60s
  await setupGame('pausedDecl', { hands: sixLowSpades, declarationMode: 'anytime' });
  await call('startDeclaration', 'A', { gameDocId: 'pausedDecl' });
  await call('selectDeclarationHalfSuit', 'A', { gameDocId: 'pausedDecl', halfSuit: 'low-spades' });
  await db.doc('games/pausedDecl').update({ leftPlayer: { odId: 'B', odAt: Date.now(), reason: 'left' } });
  check('cannot finish a declaration while the game is paused for someone else',
    (await callErr('finishDeclaration', 'A', { gameDocId: 'pausedDecl', halfSuit: 'low-spades', team: 0, assignments: assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]) })) === 'failed-precondition');
  await setupGame('lateResume', { hands: sixLowSpades, leftPlayer: { odId: 'A', odAt: Date.now() - 61000, reason: 'inactive' } });
  check('inactive player cannot resume after 60s', (await callErr('askForCard', 'A', { gameDocId: 'lateResume', targetId: 'B', card: C('5S') })) === 'failed-precondition');
  await db.doc('games/lateResume').update({ 'leftPlayer.odAt': Date.now() - 30000 });
  check('inactive player can resume within 60s', (await callErr('askForCard', 'A', { gameDocId: 'lateResume', targetId: 'B', card: C('5S') })) === null &&
    (await get('games/lateResume')).leftPlayer === null);

  // Turn passing with no cards
  await setupGame('pass', { hands: { A: [], Cc: ['2H'], B: ['3H'], D: ['4H'] }, currentTurn: 'A' });
  check('pass to opponent rejected while a teammate has cards', (await callErr('passTurnToTeammate', 'A', { gameDocId: 'pass', teammateId: 'B' })) === 'failed-precondition');
  await call('passTurnToTeammate', 'A', { gameDocId: 'pass', teammateId: 'Cc' });
  check('pass to teammate', (await get('games/pass')).currentTurn === 'Cc');
  await setupGame('pass2', { hands: { A: [], Cc: [], B: ['3H'], D: ['4H'] }, currentTurn: 'A' });
  check('cannot pass to a player without cards', (await callErr('passTurnToTeammate', 'A', { gameDocId: 'pass2', teammateId: 'Cc' })) === 'failed-precondition');
  await call('passTurnToTeammate', 'A', { gameDocId: 'pass2', teammateId: 'D' });
  check('team out of cards: pass to chosen opponent', (await get('games/pass2')).currentTurn === 'D');
  await setupGame('pass3', { hands: { A: ['2H'], Cc: [], B: ['3H'], D: [] } });
  check('cannot pass while holding cards', (await callErr('passTurnToTeammate', 'A', { gameDocId: 'pass3', teammateId: 'Cc' })) === 'failed-precondition');

  // Endgame (Pagat): opponents out of cards → the player on turn claims everything, alone
  await setupGame('endgame', { hands: { A: [], Cc: ['2S', '3S', '4S', '5S', '6S', '7S'], B: [], D: [] }, currentTurn: 'A', declarationMode: 'anytime' });
  check('endgame: no passing the turn away', (await callErr('passTurnToTeammate', 'A', { gameDocId: 'endgame', teammateId: 'Cc' })) === 'failed-precondition');
  check('endgame: only the player on turn may declare', (await callErr('startDeclaration', 'Cc', { gameDocId: 'endgame' })) === 'failed-precondition');
  await declare('endgame', 'A', 'low-spades', assign([['2S', 'Cc'], ['3S', 'Cc'], ['4S', 'Cc'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  check('endgame: player on turn declares even with no cards', (await get('games/endgame')).scores[0] === 1);

  // Wrong distribution (harsh on → opponents score)
  await setupGame('harsh', { hands: sixLowSpades });
  await declare('harsh', 'A', 'low-spades', assign([['2S', 'Cc'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  g = await get('games/harsh');
  check('harsh: wrong holder → opponents score', g.scores[1] === 1 && g.scores[0] === 0 && g.declarations[0].forfeit === false);
  // Harsh off → cancelled
  await setupGame('soft', { hands: sixLowSpades, harshDeclarations: false });
  await declare('soft', 'A', 'low-spades', assign([['2S', 'Cc'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  g = await get('games/soft');
  check('non-harsh: wrong holder → cancelled', g.scores[0] === 0 && g.scores[1] === 0 && g.declarations[0].forfeit === true && g.completedHalfsuits.length === 1);
  // Opponent holds a card → opponents score even in soft mode
  await setupGame('opp', { hands: { A: ['2S', '3S', '4S'], Cc: ['5S', '6S'], B: ['7S'], D: ['9S'] }, harshDeclarations: false });
  await declare('opp', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  g = await get('games/opp');
  check('opponent holds a card → opponents score', g.scores[1] === 1 && g.handCounts.B === 0);

  // Game end: tie when all eight are claimed at 4-4
  const sevenDone = ALL_HS.filter(h => h !== 'low-spades');
  await setupGame('tie', { hands: sixLowSpades, completed: sevenDone, scores: { 0: 3, 1: 4 }, lobbyId: 'tieLobby' });
  await declare('tie', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  g = await get('games/tie');
  check('4-4 after all half-suits → game over as a tie', g.gameOver && g.gameOver.winner === null, g.gameOver);
  const tieEvents = gameLog.decodeGameLog(g.log, g.logT0, g.players);
  check('declaration and game end are logged', tieEvents.map(e => e.event).join() === 'declareStart,declareHalfSuit,declare,gameOver' &&
    tieEvents[2].outcome === 'correct' && tieEvents[2].halfSuit === 'low-spades' && tieEvents[2].claimedHolders.join() === 'A,A,A,Cc,Cc,Cc' && tieEvents[3].winner === null);
  check('tie does not bump lobby score', JSON.stringify((await get('lobbies/tieLobby')).historicalScores) === JSON.stringify({ 0: 0, 1: 0 }));
  // Cancelled suit: 4-3 with one cancelled still ends
  await setupGame('endCancelled', { hands: sixLowSpades, completed: sevenDone, scores: { 0: 4, 1: 3 }, harshDeclarations: false, lobbyId: 'ecLobby' });
  await declare('endCancelled', 'A', 'low-spades', assign([['2S', 'Cc'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  g = await get('games/endCancelled');
  check('last suit cancelled at 4-3 → higher score wins', g.gameOver?.winner === 0, g.gameOver);
  check('win bumps lobby score once', (await get('lobbies/ecLobby')).historicalScores[0] === 1);
  // Clinch at 5
  await setupGame('clinch', { hands: sixLowSpades, completed: ['low-hearts', 'high-hearts', 'low-clubs', 'high-clubs'], scores: { 0: 4, 1: 0 } });
  await declare('clinch', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  check('majority (5) ends the game early', (await get('games/clinch')).gameOver?.winner === 0);
  check('no asking after game over', (await callErr('askForCard', 'A', { gameDocId: 'clinch', targetId: 'B', card: C('JS') })) === 'failed-precondition');
  // High suits double
  await setupGame('double', { hands: { A: ['9S', '10S', 'JS'], Cc: ['QS', 'KS', 'AS'], B: ['2S'], D: ['3S'] }, highSuitsDouble: true, scores: { 0: 4, 1: 0 } });
  await declare('double', 'A', 'high-spades', assign([['9S', 'A'], ['10S', 'A'], ['JS', 'A'], ['QS', 'Cc'], ['KS', 'Cc'], ['AS', 'Cc']]));
  g = await get('games/double');
  check('high suits double: worth 2', g.scores[0] === 6);
  check('high suits double: 6 is not yet a win (needs 7)', g.gameOver === null);

  // Declaration modes
  await setupGame('modes', { hands: sixLowSpades, currentTurn: 'B' });
  check('own-turn: off-turn declaration rejected', (await callErr('startDeclaration', 'A', { gameDocId: 'modes' })) === 'failed-precondition');
  await setupGame('modes2', { hands: sixLowSpades, currentTurn: 'B', declarationMode: 'anytime' });
  check('anytime: off-turn declaration allowed', (await callErr('startDeclaration', 'A', { gameDocId: 'modes2' })) === null);
  await setupGame('modes3', { hands: sixLowSpades, currentTurn: 'Cc', declarationMode: 'team-turn' });
  check('team-turn: teammate may declare', (await callErr('startDeclaration', 'A', { gameDocId: 'modes3' })) === null);

  // ───────── Challenges ─────────
  await setupGame('chal', { hands: { A: ['2S', '3S'], Cc: [], B: ['4S'], D: ['5S'] }, currentTurn: 'A', challengeMode: true });
  check('teammate of the player on turn cannot challenge', (await callErr('startChallenge', 'Cc', { gameDocId: 'chal', halfSuit: 'low-spades' })) === 'failed-precondition');
  await call('startChallenge', 'B', { gameDocId: 'chal', halfSuit: 'low-spades' });
  g = await get('games/chal');
  check('challenged player without cards auto-passes', g.challengePhase.responses.Cc === 'pass' && g.challengePhase.responses.A === null);
  check('timeout cannot be forced early', (await callErr('resolveChallengeTimeout', 'D', { gameDocId: 'chal' })) === 'failed-precondition');
  check('open challenge sets a 30s deadline', (await get('games/chal')).deadlineAt === (await get('games/chal')).challengePhase.startedAt + 30000);
  await db.doc('games/chal').update({ 'challengePhase.startedAt': Date.now() - 31000 });
  await call('resolveChallengeTimeout', 'D', { gameDocId: 'chal' });
  g = await get('games/chal');
  check('timeout: everyone passed → challenger must declare', g.challengePhase.challengerMustDeclare === true && g.declarePhase.declareeId === 'B' && g.declarePhase.selectedTeam === 0);
  // challenger declares the challenged team's cards (they don't hold all → challenged team scores)
  await call('finishDeclaration', 'B', { gameDocId: 'chal', halfSuit: 'low-spades', team: 0, assignments: assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'A'], ['6S', 'A'], ['7S', 'A']]) });
  g = await get('games/chal');
  check('failed challenge → challenged team scores', g.scores[0] === 1 && g.challengePhase === null);

  // Declaring on your turn counts as acting: the other team can't challenge until the turn changes
  await setupGame('declActed', { hands: { A: ['2S', '3S', '4S', '9H'], Cc: ['5S', '6S', '7S'], B: ['10H'], D: ['JH'] }, currentTurn: 'A', challengeMode: true });
  await declare('declActed', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  check('a declaration does not reopen the challenge window', (await callErr('startChallenge', 'B', { gameDocId: 'declActed', halfSuit: 'high-hearts' })) === 'failed-precondition');

  // Lenient rules: a challenger who misplaces the challenged team's cards still loses the suit to them
  // A response after the 30s window closes the challenge instead of counting
  await setupGame('chalLate', { hands: { A: ['2S', '3S'], Cc: ['4S'], B: ['5S'], D: ['6S'] }, currentTurn: 'A', challengeMode: true });
  await call('startChallenge', 'B', { gameDocId: 'chalLate', halfSuit: 'low-spades' });
  await db.doc('games/chalLate').update({ 'challengePhase.startedAt': Date.now() - 30500 });
  const late = await call('respondToChallenge', 'A', { gameDocId: 'chalLate', response: 'declare' });
  g = await get('games/chalLate');
  check('late response is refused and the challenge times out', late.success === false && g.challengePhase.challengerMustDeclare === true && g.declarePhase.declareeId === 'B');

  await setupGame('chalSoft', { hands: { A: ['2S', '3S', '4S'], Cc: ['5S', '6S', '7S'], B: ['9S'], D: ['10S'] }, currentTurn: 'A', challengeMode: true, harshDeclarations: false });
  await call('startChallenge', 'B', { gameDocId: 'chalSoft', halfSuit: 'low-spades' });
  await call('respondToChallenge', 'A', { gameDocId: 'chalSoft', response: 'pass' });
  await call('respondToChallenge', 'Cc', { gameDocId: 'chalSoft', response: 'pass' });
  await call('finishDeclaration', 'B', { gameDocId: 'chalSoft', halfSuit: 'low-spades', team: 0, assignments: assign([['2S', 'Cc'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]) });
  g = await get('games/chalSoft');
  check('lenient rules: failed challenger still gives the suit to the challenged team', g.scores[0] === 1 && g.declarations[0].forfeit === false);

  // Abandoned declaration: the inactivity countdown targets the declaree
  await setupGame('abandonDecl', { hands: sixLowSpades, currentTurn: 'B', declarationMode: 'anytime' });
  await call('startDeclaration', 'A', { gameDocId: 'abandonDecl' });
  const idleSince = Date.now() - 2 * 60 * 60 * 1000; // deadlineAt follows lastActivityAt in real games
  await db.doc('games/abandonDecl').update({ lastActivityAt: idleSince, deadlineAt: idleSince + 60 * 60 * 1000 });
  await fns.checkInactiveGames.run({});
  check('abandoned declaration starts the countdown for the declaree', (await get('games/abandonDecl')).leftPlayer?.odId === 'A');
  await call('selectDeclarationHalfSuit', 'A', { gameDocId: 'abandonDecl', halfSuit: 'low-spades' });
  check('declaree carrying on resumes the game', (await get('games/abandonDecl')).leftPlayer === null);

  // ───────── Leaving / forfeit / replay ─────────
  await setupGame('ff', { hands: sixLowSpades, lobbyId: 'ffLobby' });
  await call('leaveGame', 'B', { gameDocId: 'ff' });
  g = await get('games/ff');
  check('leaving sets a 60s deadline', g.deadlineAt === g.leftPlayer.odAt + 60000);
  await db.doc('games/ff').update({ 'leftPlayer.odAt': Date.now() - 59000 });
  check('no forfeit at 59s', (await callErr('forfeitGame', 'A', { gameDocId: 'ff' })) === 'failed-precondition');
  check('forfeit before the countdown ends is refused', (await callErr('forfeitGame', 'A', { gameDocId: 'ff' })) === 'failed-precondition');
  await db.doc('games/ff').update({ 'leftPlayer.odAt': Date.now() - 61000 });
  check('outsider cannot forfeit', (await callErr('forfeitGame', 'zz', { gameDocId: 'ff' })) === 'permission-denied');
  await call('forfeitGame', 'A', { gameDocId: 'ff' });
  g = await get('games/ff');
  check('forfeit ends game, keeps doc, other team wins', g && g.gameOver?.winner === 0 && g.endReason === 'forfeit' && g.leftPlayer === null);
  check('second client forfeit call is harmless', (await callErr('forfeitGame', 'Cc', { gameDocId: 'ff' })) === null);
  check('forfeit bumps lobby score once', (await get('lobbies/ffLobby')).historicalScores[0] === 1);

  // Automatic abandonment (scheduler) doesn't count as activity
  await setupGame('abandoned', { hands: sixLowSpades, lastActivityAt: Date.now() - 3 * 60 * 60 * 1000 });
  const before = (await get('games/abandoned')).lastActivityAt;
  await db.doc('games/abandoned').update({ leftPlayer: { odId: 'B', odAt: Date.now() - 61000, reason: 'inactive' }, deadlineAt: Date.now() - 1000 });
  await fns.checkInactiveGames.run({});
  const abandonedGame = await get('games/abandoned');
  check('abandonment forfeit keeps the old lastActivityAt', abandonedGame.endReason === 'abandoned' && abandonedGame.lastActivityAt === before);
  check('finished game has no deadline', g.deadlineAt === undefined);

  check('spectator cannot vote for replay', (await callErr('voteForReplay', 'zz', { gameDocId: 'ff' })) === 'permission-denied');
  for (const p of ['B', 'Cc']) await call('voteForReplay', p, { gameDocId: 'ff' });
  check('no replay until every non-host votes', (await get('lobbies/ffLobby')).onGoingGame === 'ff');
  const r = await call('voteForReplay', 'D', { gameDocId: 'ff' });
  const lob = await get('lobbies/ffLobby');
  check('last vote starts a new game', r.shouldReplay === true && lob.onGoingGame !== 'ff' && await exists(`games/${lob.onGoingGame}`));
  check('forfeited game archived as unfinished', !(await exists('games/ff')) && (await get('unfinishedGames/ff'))?.endReason === 'forfeit');
  const ffArchive = await get('unfinishedGames/ff');
  check('game without a stored deal is archived in full, plus its log', Array.isArray(ffArchive.turns) &&
    ffArchive.playerHands && ffArchive.handCounts !== undefined &&
    gameLog.decodeGameLog(ffArchive.log, ffArchive.logT0, ffArchive.players).map(e => e.event).join() === 'left,forfeit,replayVote,replayVote,replayVote');

  // A legacy game (from before logs and deals existed) that later gets a logged event keeps its history
  await setupGame('legacyArchive', { hands: { A: ['2S'], B: ['3S'], Cc: ['4S'], D: ['5S'] }, lobbyId: 'legacyArchiveLobby',
    turns: [{ askerId: 'A', targetId: 'B', card: C('9S'), success: false, timestamp: new Date() }],
    declarations: [{ declareeId: 'B', halfSuit: 'high-spades', team: 1, assignments: {}, correct: true, forfeit: false, timestamp: new Date() }] });
  await call('leaveGame', 'B', { gameDocId: 'legacyArchive' });
  await db.doc('games/legacyArchive').update({ 'leftPlayer.odAt': Date.now() - 61000 });
  await call('forfeitGame', 'A', { gameDocId: 'legacyArchive' });
  await call('returnToLobby', 'A', { lobbyId: 'legacyArchiveLobby' });
  const legacyArchive = await get('unfinishedGames/legacyArchive');
  check('legacy game archive keeps its turns, declarations and hands alongside the new log',
    legacyArchive?.turns?.length === 1 && legacyArchive.declarations?.length === 1 &&
    legacyArchive.playerHands?.A?.length === 1 && Array.isArray(legacyArchive.log) && legacyArchive.log.length === 2);
  check('late vote does not start another game', (await call('voteForReplay', 'A', { gameDocId: lob.onGoingGame }).catch(e => e.code)) === 'failed-precondition');

  // Rematch needs the lobby's current roster to be complete and even
  await setupGame('left', { hands: {}, lobbyId: 'leftLobby', gameOver: { winner: 0 } });
  await call('leaveLobby', 'D', { lobbyId: 'leftLobby' });
  for (const p of ['B', 'Cc']) await call('voteForReplay', p, { gameDocId: 'left' });
  check('no automatic rematch after a player left (teams uneven)', (await get('lobbies/leftLobby')).onGoingGame === 'left');

  // A detached old game (lobby moved on) can't score for the lobby
  await setupGame('detached', { hands: sixLowSpades, completed: ALL_HS.filter(h => h !== 'low-spades'), scores: { 0: 4, 1: 3 }, lobbyId: 'detachedLobby' });
  await db.doc('lobbies/detachedLobby').update({ onGoingGame: 'someNewerGame' });
  await declare('detached', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  check('detached game ends without crediting the lobby', (await get('games/detached')).gameOver?.winner === 0 &&
    (await get('lobbies/detachedLobby')).historicalScores[0] === 0);

  // A reused room code must not get credit for an old game's result
  await setupGame('oldRoom', { hands: sixLowSpades, completed: ALL_HS.filter(h => h !== 'low-spades'), scores: { 0: 4, 1: 3 }, lobbyId: 'reusedRoom' });
  await db.doc('lobbies/reusedRoom').update({ uuid: 'a-different-lobby' });
  await declare('oldRoom', 'A', 'low-spades', assign([['2S', 'A'], ['3S', 'A'], ['4S', 'A'], ['5S', 'Cc'], ['6S', 'Cc'], ['7S', 'Cc']]));
  check('win not credited to a different lobby that reused the code', (await get('lobbies/reusedRoom')).historicalScores[0] === 0);

  // Host rematch straight from the game-over screen
  await setupGame('done', { hands: {}, lobbyId: 'doneLobby', gameOver: { winner: 1 } });
  const staleReplay = await call('startLobby', 'A', { lobbyId: 'doneLobby', fromGameId: 'an-older-game' });
  check('a rematch request for a game the lobby has moved on from is ignored', staleReplay.ignored === true &&
    (await get('lobbies/doneLobby')).onGoingGame === 'done');
  const { gameDocId: rematch } = await call('startLobby', 'A', { lobbyId: 'doneLobby', fromGameId: 'done' });
  check('rematch has its private deal', (await get(`gameDeals/${rematch}`))?.deal?.length === 48);
  check('host rematch from game-over starts a new game', (await get('lobbies/doneLobby')).onGoingGame === rematch && (await get(`completedGames/done`)) !== undefined);
  await call('returnToLobby', 'A', { lobbyId: 'doneLobby', gameDocId: 'done' });
  check('stale "back to lobby" from the old game does not end the rematch', (await get('lobbies/doneLobby')).onGoingGame === rematch && await exists(`games/${rematch}`));
  await call('returnToLobby', 'A', { lobbyId: 'doneLobby', gameDocId: rematch });
  const rematchArchive = await get(`unfinishedGames/${rematch}`);
  check('archive carries the deal and the deal doc is removed', rematchArchive?.deal?.length === 48 && !(await exists(`gameDeals/${rematch}`)));
  check('game with deal + log is archived compactly', Array.isArray(rematchArchive.log) && rematchArchive.turns === undefined &&
    rematchArchive.declarations === undefined && rematchArchive.handCounts === undefined && rematchArchive.playerHands === undefined);

  // ───────── Chat / lobby cleanup ─────────
  check('chat to a missing lobby rejected', (await callErr('sendMessage', 'A', { chatId: 'no-such-lobby', message: 'hi' })) === 'not-found');
  check('chat id with a slash rejected', (await callErr('sendMessage', 'A', { chatId: 'a/b', message: 'hi' })) === 'invalid-argument');
  await call('sendMessage', 'h', { chatId: lobbyId, message: 'hello' });
  check('lobby chat works', (await db.collection(`chats/${lobbyId}/messages`).get()).size === 1);
  check('global chat works', (await callErr('sendMessage', 'h', { chatId: 'global', message: 'hey' })) === null);
  const lobbyUuidBefore = (await get(`lobbies/${lobbyId}`)).uuid;
  check('chat messages are tagged with the lobby uuid', (await db.collection(`chats/${lobbyId}/messages`).get()).docs[0].data().lobbyUuid === lobbyUuidBefore);
  await call('deleteLobby', 'h', { lobbyId });
  check('deleting a lobby keeps its chat for the record', (await db.collection(`chats/${lobbyId}/messages`).get()).size === 1);
  const deletedArchive = (await db.collection('deletedLobbies').where('lobbyId', '==', lobbyId).get()).docs[0]?.data();
  check('deleted lobby archive keeps its full event log', deletedArchive &&
    gameLog.decodeLobbyLog(deletedArchive.log, deletedArchive.logT0, deletedArchive.logUsers).at(-1).event === 'deleted');
  check('deleting a lobby clears members\' pointers', (await get('users/p5')).currentLobbyId === null);

  // ───────── Renaming a lobby ─────────
  const { lobbyId: renameId } = await call('createLobby', 'rh', { maxPlayers: 4 });
  await call('joinLobby', 'rg', { lobbyId: renameId });
  await call('updateLobbySettings', 'rh', { lobbyId: renameId, name: '  Friday   Night  ' });
  const renamed = await get(`lobbies/${renameId}`);
  check('host renames the lobby (whitespace tidied)', renamed.name === 'Friday Night', renamed.name);
  check('rename is logged', gameLog.decodeLobbyLog(renamed.log, renamed.logT0, renamed.logUsers)
    .some(e => e.event === 'renamed' && e.name === 'Friday Night'));
  check('non-host cannot rename', (await callErr('updateLobbySettings', 'rg', { lobbyId: renameId, name: 'Mine now' })) === 'permission-denied');
  check('blank lobby name rejected', (await callErr('updateLobbySettings', 'rh', { lobbyId: renameId, name: '   ' })) === 'invalid-argument');
  check('too-long lobby name rejected', (await callErr('updateLobbySettings', 'rh', { lobbyId: renameId, name: 'x'.repeat(31) })) === 'invalid-argument');
  check('profane lobby rename rejected', (await callErr('updateLobbySettings', 'rh', { lobbyId: renameId, name: 'crap lobby' })) === 'invalid-argument');
  check('rejected renames leave the name alone', (await get(`lobbies/${renameId}`)).name === 'Friday Night');

  // createOrUpdateUser must not clobber a lobby pointer written first
  await db.doc('users/fresh').set({ uid: 'fresh', currentLobbyId: 'someLobby' }, { merge: true });
  await call('createOrUpdateUser', 'fresh', {});
  check('createOrUpdateUser keeps existing currentLobbyId', (await get('users/fresh')).currentLobbyId === 'someLobby');

  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
