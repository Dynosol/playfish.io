// Compact, append-only event logs, kept so past games and lobbies can be analysed and replayed.
//
// Every entry is one short string:  <ms since t0, base36><TYPE><payload>
//   - the time is lowercase base36 ([0-9a-z]) and the type is one uppercase letter, so the split
//     between them is unambiguous;
//   - games refer to players by seat (index into game.players, one char '0'-'7'); lobbies refer
//     to people by their index in lobby.logUsers (two base36 chars);
//   - a card is one character (CARD_CHARS), a half-suit one digit (index into HALF_SUITS).
//
// The initial deal (secret while the game runs) is stored separately as 48 seat characters, one per
// card in CARD_CHARS order, and joined to the game's archive when it ends. decodeGameLog /
// decodeLobbyLog turn entries back into readable objects (see functions/scripts/export-logs.js).

export const LOG_VERSION = 1;

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'] as const;
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '9', '10', 'J', 'Q', 'K'] as const;
const CARD_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuv'; // 48, suit-major
export const HALF_SUITS = SUITS.flatMap(suit => [`low-${suit}`, `high-${suit}`]);

type LogCard = { suit: string; rank: string };

// ── Game events ─────────────────────────────────────────────────────────────────────────────
//   A seat target card hit(1/0)                 ask
//   P seat to                                   pass the turn (no cards left)
//   S seat                                      start declaring
//   X seat                                      abort declaring
//   H seat halfSuit                             pick the half-suit to declare
//   D seat halfSuit team outcome holders×6      declaration finished; outcome c=correct,
//                                               o=opponents scored, x=cancelled; holders are the
//                                               claimed seats for the half-suit's cards in order
//   C seat halfSuit                             challenge
//   R seat p|d                                  challenge response (pass / declare)
//   T                                           challenge timed out (unanswered players passed)
//   L seat / B seat / I seat                    left / came back / marked inactive
//   F winner f|a                                ended by forfeit / abandonment
//   E winner|t                                  game over (t = tie)
//   V seat                                      voted for a rematch
export const GAME_EVENT_TYPES = {
  A: 'ask', P: 'pass', S: 'declareStart', X: 'declareAbort', H: 'declareHalfSuit', D: 'declare',
  C: 'challenge', R: 'challengeResponse', T: 'challengeTimeout', L: 'left', B: 'returned',
  I: 'inactive', F: 'forfeit', E: 'gameOver', V: 'replayVote'
} as const;
export type GameEventType = keyof typeof GAME_EVENT_TYPES;

// ── Lobby events ────────────────────────────────────────────────────────────────────────────
//   N user           created          J user        joined          Q user        left
//   H user           became host      T user 0|1|-  joined team / left team
//   W actor user 0|1 host moved a player     Z actor (user team)…  host randomised teams
//   O actor key value  setting changed: c challenge, b bluff, h harsh, x high-suits-double (1/0),
//                      d declaration mode (o own-turn, t team-turn, a anytime)
//   G actor gameId   game started     M gameId      rematch by vote
//   K actor          everyone sent back to the lobby       Y actor   lobby deleted
//   R actor name     lobby renamed (the new name is the rest of the entry)
//   B actor bot team slot level:name  bot added       D actor bot  bot removed
//   L actor bot level                bot difficulty changed
export const LOBBY_EVENT_TYPES = {
  N: 'created', J: 'joined', Q: 'left', H: 'hostChanged', T: 'team', W: 'hostMovedPlayer',
  Z: 'randomizedTeams', O: 'setting', G: 'gameStarted', M: 'rematch', K: 'returnedToLobby', Y: 'deleted',
  R: 'renamed', B: 'botAdded', D: 'botRemoved', L: 'botLevelChanged'
} as const;
export type LobbyEventType = keyof typeof LOBBY_EVENT_TYPES;

export const encodeCard = (card: LogCard): string =>
  CARD_CHARS[SUITS.indexOf(card.suit as typeof SUITS[number]) * RANKS.length + RANKS.indexOf(card.rank as typeof RANKS[number])];

export const decodeCard = (char: string): { suit: string; rank: string } => {
  const index = CARD_CHARS.indexOf(char);
  return { suit: SUITS[Math.floor(index / RANKS.length)], rank: RANKS[index % RANKS.length] };
};

export const encodeHalfSuit = (halfSuit: string): string => String(HALF_SUITS.indexOf(halfSuit));

const toBase36 = (n: number): string => Math.max(0, Math.round(n)).toString(36);

export const logEntry = (t0: number, type: string, payload = ''): string =>
  `${toBase36(Date.now() - t0)}${type}${payload}`;

// Who holds which card at the start: 48 seat characters in CARD_CHARS order
export const encodeDeal = (seats: string[], hands: { [playerId: string]: LogCard[] }): string => {
  const deal = new Array<string>(CARD_CHARS.length).fill('-');
  seats.forEach((playerId, seat) => {
    for (const card of hands[playerId] ?? []) deal[CARD_CHARS.indexOf(encodeCard(card))] = seat.toString(36);
  });
  return deal.join('');
};

// Lobby people are referenced by their index in lobby.logUsers (two base36 chars).
// Returns the index plus the updated list when the uid is new.
export const lobbyUserRef = (logUsers: string[] | undefined, uid: string): { ref: string; logUsers: string[] } => {
  const users = logUsers ?? [];
  let index = users.indexOf(uid);
  const next = index === -1 ? [...users, uid] : users;
  if (index === -1) index = users.length;
  return { ref: index.toString(36).padStart(2, '0'), logUsers: next };
};

// ── Decoding (for analysis scripts) ─────────────────────────────────────────────────────────

const splitEntry = (entry: string): { t: number; type: string; payload: string } => {
  const match = /^([0-9a-z]*)([A-Z])(.*)$/.exec(entry);
  if (!match) return { t: NaN, type: '?', payload: entry };
  return { t: parseInt(match[1] || '0', 36), type: match[2], payload: match[3] };
};

export interface DecodedEvent {
  at: number; // epoch ms
  event: string;
  [key: string]: unknown;
}

export const decodeGameLog = (log: string[], t0: number, players: string[]): DecodedEvent[] =>
  log.map(entry => {
    const { t, type, payload } = splitEntry(entry);
    const at = t0 + t;
    const player = (c: string | undefined) => (c === undefined ? undefined : players[parseInt(c, 36)]);
    const base = { at, event: GAME_EVENT_TYPES[type as GameEventType] ?? type };
    switch (type) {
      case 'A': return { ...base, player: player(payload[0]), target: player(payload[1]), card: decodeCard(payload[2]), success: payload[3] === '1' };
      case 'P': return { ...base, player: player(payload[0]), to: player(payload[1]) };
      case 'S': case 'X': case 'L': case 'B': case 'I': case 'V': return { ...base, player: player(payload[0]) };
      case 'H': return { ...base, player: player(payload[0]), halfSuit: HALF_SUITS[Number(payload[1])] };
      case 'D': return {
        ...base, player: player(payload[0]), halfSuit: HALF_SUITS[Number(payload[1])], team: Number(payload[2]),
        outcome: { c: 'correct', o: 'opponentsScored', x: 'cancelled' }[payload[3]] ?? payload[3],
        claimedHolders: payload.slice(4).split('').map(player)
      };
      case 'C': return { ...base, player: player(payload[0]), halfSuit: HALF_SUITS[Number(payload[1])] };
      case 'R': return { ...base, player: player(payload[0]), response: payload[1] === 'd' ? 'declare' : 'pass' };
      case 'F': return { ...base, winner: Number(payload[0]), reason: payload[1] === 'a' ? 'abandoned' : 'forfeit' };
      case 'E': return { ...base, winner: payload[0] === 't' ? null : Number(payload[0]) };
      default: return { ...base, raw: entry };
    }
  });

export const decodeDeal = (deal: string, players: string[]): { [playerId: string]: { suit: string; rank: string }[] } => {
  const hands: { [playerId: string]: { suit: string; rank: string }[] } = {};
  players.forEach(p => { hands[p] = []; });
  deal.split('').forEach((seatChar, index) => {
    const playerId = players[parseInt(seatChar, 36)];
    if (playerId) hands[playerId].push(decodeCard(CARD_CHARS[index]));
  });
  return hands;
};

export const decodeLobbyLog = (log: string[], t0: number, logUsers: string[]): DecodedEvent[] =>
  log.map(entry => {
    const { t, type, payload } = splitEntry(entry);
    const at = t0 + t;
    const user = (ref: string) => logUsers[parseInt(ref, 36)];
    const base = { at, event: LOBBY_EVENT_TYPES[type as LobbyEventType] ?? type };
    const u0 = user(payload.slice(0, 2));
    switch (type) {
      case 'N': case 'J': case 'Q': case 'H': case 'K': case 'Y': return { ...base, user: u0 };
      case 'T': return { ...base, user: u0, team: payload[2] === '-' ? null : Number(payload[2]) };
      case 'W': return { ...base, by: u0, user: user(payload.slice(2, 4)), team: Number(payload[4]) };
      case 'Z': {
        const teams: { [uid: string]: number } = {};
        for (let i = 2; i + 3 <= payload.length; i += 3) teams[user(payload.slice(i, i + 2))] = Number(payload[i + 2]);
        return { ...base, by: u0, teams };
      }
      case 'O': {
        const key = { c: 'challengeMode', b: 'bluffQuestions', h: 'harshDeclarations', x: 'highSuitsDouble', d: 'declarationMode' }[payload[2]] ?? payload[2];
        const raw = payload.slice(3);
        const value = key === 'declarationMode' ? ({ o: 'own-turn', t: 'team-turn', a: 'anytime' }[raw] ?? raw) : raw === '1';
        return { ...base, by: u0, setting: key, value };
      }
      case 'G': return { ...base, by: u0, gameId: payload.slice(2) };
      case 'M': return { ...base, gameId: payload };
      case 'R': return { ...base, by: u0, name: payload.slice(2) };
      case 'B': {
        const [level, name] = payload.slice(6).split(':');
        return { ...base, by: u0, botId: user(payload.slice(2, 4)), team: Number(payload[4]), slot: Number(payload[5]), level, name };
      }
      case 'D': return { ...base, by: u0, botId: user(payload.slice(2, 4)) };
      case 'L': return { ...base, by: u0, botId: user(payload.slice(2, 4)), level: payload.slice(4) };
      default: return { ...base, raw: entry };
    }
  });

// ── Writing lobby events ────────────────────────────────────────────────────────────────────

const timestampMillis = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : (value as { toMillis?: () => number } | undefined)?.toMillis?.();

// Collects lobby events for one write. `fields()` returns what to merge into that lobby write.
export const lobbyLogger = (
  lobby: { log?: string[]; logUsers?: string[]; logT0?: number; createdAt?: unknown },
  t0Override?: number
) => {
  const t0 = lobby.logT0 ?? t0Override ?? timestampMillis(lobby.createdAt) ?? Date.now();
  let users = lobby.logUsers ?? [];
  const entries: string[] = [];
  return {
    ref(uid: string): string {
      const result = lobbyUserRef(users, uid);
      users = result.logUsers;
      return result.ref;
    },
    add(type: LobbyEventType, payload = ''): void {
      entries.push(logEntry(t0, type, payload));
    },
    fields(): { log: string[]; logUsers: string[]; logT0: number } {
      return { log: [...(lobby.log ?? []), ...entries], logUsers: users, logT0: t0 };
    }
  };
};
