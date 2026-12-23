#!/usr/bin/env node
// Exports everything stored about past play as readable JSON Lines for analysis:
//   games.jsonl    one line per game (finished, unfinished and live): players, teams, options,
//                  result, the initial hands and every event with its timestamp
//   lobbies.jsonl  one line per lobby (live and deleted) with its event history
//   chat.jsonl     one line per chat message (global and per lobby, tagged with the lobby uuid)
//   users.jsonl    one line per user, with their username history
//
// From functions/:   pnpm run build && node scripts/export-logs.js [outDir]
// Credentials: `gcloud auth application-default login` with access to the project, or set
// FIRESTORE_EMULATOR_HOST to export from the emulator. Every document read counts towards the
// Firestore read quota (50k/day free), so run it occasionally rather than in a loop.
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { decodeGameLog, decodeDeal, decodeLobbyLog } = require('../lib/utils/gameLog.js');

admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'fish2-7f7d2' });
const db = admin.firestore();
const outDir = path.resolve(process.argv[2] || 'exports');

const toMs = (value) => {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return null;
};

const writer = (name) => {
  const stream = fs.createWriteStream(path.join(outDir, name));
  let count = 0;
  return {
    write: (record) => { stream.write(JSON.stringify(record) + '\n'); count++; },
    close: () => new Promise(resolve => stream.end(() => resolve(count)))
  };
};

// Games from before the event log existed only kept asks and declarations
const legacyGameEvents = (game) => [
  ...(game.turns || []).map(t => ({
    at: toMs(t.timestamp), event: 'ask', player: t.askerId, target: t.targetId,
    card: { suit: t.card?.suit, rank: t.card?.rank }, success: t.success
  })),
  ...(game.declarations || []).map(d => ({
    at: toMs(d.timestamp), event: 'declare', player: d.declareeId, halfSuit: d.halfSuit, team: d.team,
    outcome: d.correct ? 'correct' : d.forfeit ? 'cancelled' : 'opponentsScored', claimedAssignments: d.assignments
  }))
].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

const exportGames = async () => {
  const out = writer('games.jsonl');
  for (const source of ['completedGames', 'unfinishedGames', 'games']) {
    const snapshot = await db.collection(source).get();
    for (const doc of snapshot.docs) {
      const game = doc.data();
      let deal = game.deal;
      if (!deal && source === 'games') deal = (await db.collection('gameDeals').doc(doc.id).get()).data()?.deal;
      const hasLog = Array.isArray(game.log);
      out.write({
        id: doc.id,
        status: source === 'completedGames' ? 'finished' : source === 'unfinishedGames' ? (game.endReason || 'unfinished') : 'live',
        lobbyId: game.gameId,
        lobbyUuid: game.lobbyUuid,
        players: game.players,
        teams: game.teams,
        bots: game.bots || {}, // distinguish bot decisions from human play
        options: {
          challengeMode: !!game.challengeMode, bluffQuestions: !!game.bluffQuestions,
          declarationMode: game.declarationMode || 'own-turn', harshDeclarations: game.harshDeclarations !== false,
          highSuitsDouble: !!game.highSuitsDouble
        },
        startedAt: game.logT0 ?? toMs(game.createdAt),
        lastActivityAt: game.lastActivityAt ?? null,
        archivedAt: toMs(game.archivedAt),
        scores: game.scores,
        winner: game.gameOver ? game.gameOver.winner : undefined, // null = tie
        endReason: game.endReason ?? null,
        initialHands: deal ? decodeDeal(deal, game.players) : null,
        // Older games can have both: asks/declarations from before the log existed, then a partial log
        events: [
          ...legacyGameEvents(game),
          ...(hasLog ? decodeGameLog(game.log, game.logT0, game.players) : [])
        ].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      });
    }
  }
  return out.close();
};

const exportLobbies = async () => {
  const out = writer('lobbies.jsonl');
  for (const source of ['lobbies', 'deletedLobbies']) {
    const snapshot = await db.collection(source).get();
    for (const doc of snapshot.docs) {
      const lobby = doc.data();
      const t0 = lobby.logT0 ?? toMs(lobby.createdAt);
      out.write({
        id: lobby.lobbyId || doc.id,
        uuid: lobby.uuid ?? null,
        deleted: source === 'deletedLobbies',
        name: lobby.name,
        createdAt: toMs(lobby.createdAt),
        deletedAt: toMs(lobby.deletedAt),
        players: lobby.players,
        bots: lobby.bots || {},
        host: lobby.createdBy,
        historicalScores: lobby.historicalScores,
        events: Array.isArray(lobby.log) ? decodeLobbyLog(lobby.log, t0, lobby.logUsers || []) : []
      });
    }
  }
  return out.close();
};

const exportChat = async () => {
  const out = writer('chat.jsonl');
  for (const chatRef of await db.collection('chats').listDocuments()) {
    const messages = await chatRef.collection('messages').get();
    for (const doc of messages.docs) {
      const message = doc.data();
      out.write({
        chat: chatRef.id,
        lobbyUuid: message.lobbyUuid ?? null,
        at: toMs(message.timestamp),
        userId: message.userId,
        userName: message.userName,
        message: message.message
      });
    }
  }
  return out.close();
};

const exportUsers = async () => {
  const out = writer('users.jsonl');
  const [users, userLogs] = await Promise.all([db.collection('users').get(), db.collection('userLogs').get()]);
  const logsByUser = new Map(userLogs.docs.map(doc => [doc.id, doc.data()]));
  for (const doc of users.docs) {
    const user = doc.data();
    out.write({
      uid: doc.id,
      username: user.username,
      color: user.color,
      createdAt: toMs(user.createdAt),
      updatedAt: toMs(user.updatedAt),
      currentLobbyId: user.currentLobbyId ?? null,
      userLog: logsByUser.get(doc.id) ?? null
    });
  }
  return out.close();
};

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const [games, lobbies, chat, users] = [await exportGames(), await exportLobbies(), await exportChat(), await exportUsers()];
  console.log(`Wrote ${games} games, ${lobbies} lobbies, ${chat} chat messages and ${users} users to ${outDir}`);
  process.exit(0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
