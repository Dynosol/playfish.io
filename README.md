<p align="center">
  <img src="readme-header.png" alt="playfish.io" width="350">
  <br><br>
  <strong>The classic team card game of deduction — now online.</strong>
  <br>
  <a href="https://playfish.io">playfish.io</a>
</p>

## What is Fish?

Fish is a strategic team card game for 4, 6, or 8 players. Teams compete to collect "half-suits" by asking opponents for specific cards and making deductions based on the questions asked. Not to be confused with Go Fish.

Built with React, TypeScript, Vite, Tailwind and shadcn/ui on the frontend. The game server runs on a Cloudflare Worker and stores everything in Firestore, which also streams live game state to players.

| Path | What's there |
|---|---|
| `src/` | The website (React) |
| `functions/src/` | The game server: every rule and action (`handlers/`), plus the compact event log codec (`utils/gameLog.ts`) |
| `worker/` | The Cloudflare Worker: serves the site and runs `functions/src` unchanged through small Firebase shims |
| `functions/test/` | Game-mechanics regression tests, run against the Firestore emulator |
| `functions/scripts/export-logs.js` | Exports every stored game, lobby, chat message and user as JSON Lines for analysis |
| `firestore.rules` | Who can read what (hands are private to their holder; everything is written by the server) |

## Rules

### The Deck

A standard deck with all 8s removed, leaving 48 cards. These form eight half-suits:

- **Low:** 2, 3, 4, 5, 6, 7 of each suit
- **High:** 9, 10, J, Q, K, A of each suit

Cards are dealt evenly. Players sit alternating by team.

### Taking a Turn

On your turn, ask any opponent for a specific card. Your question is valid only if:

- You hold at least one card from that half-suit
- You do not already have the card you're asking for

**If they have it:** They give it to you face-up. You ask again.

**If they don't:** The turn passes to them.

You may only ask opponents—never teammates.

### Making a Declaration

When you believe your team holds all six cards of a half-suit, you may declare it on your turn (lobbies can also allow declaring on your team's turn, or at any time). State exactly which teammate has which card.

- **If correct:** Your team claims that half-suit.
- **If incorrect:** The opposing team claims it—even if your team had all the cards but you named the wrong holder.

Only declare when you are certain. A wrong guess hands the half-suit to your opponents.

### Running Out of Cards

Players who lose all their cards cannot be asked questions, so the turn cannot pass to them.

If you have no cards on your turn, you pass it to a teammate who does. If your whole team is out of cards, you choose an opponent to take over.

When one team has no cards left, nobody can be asked anything: the player on turn must declare every remaining half-suit alone, without consulting their teammates.

### Winning

The team that declares the most half-suits wins. With eight half-suits total, you need five to win outright. Ties at four each are possible.

### House rules

Hosts can turn on a few variants in the lobby: **challenges** (make the other team declare a half-suit before they act), **bluff questions** (ask for a card you already hold), **lenient declarations** (a wrong holder cancels the half-suit instead of giving it away) and **high suits double** (9–A half-suits are worth two points).

## Development

Requires Node 22+ and pnpm. The Firestore emulator and the tests also need the Firebase CLI and a recent Java (firebase-tools 16 requires Java 25+).

```bash
pnpm install
pnpm --dir functions install
cp .env.example .env    # fill in your Firebase project's web config

pnpm dev                # website on http://localhost:5173
pnpm build              # type-check and build the site into dist/
pnpm lint
```

With `VITE_USE_EMULATOR=false` (the default), the local site uses the live game server and database: `pnpm dev` proxies `/api` to https://playfish.io, so lobbies you create are real.

For a fully local setup with throwaway data, set `VITE_USE_EMULATOR=true` in `.env` and run each of these in its own terminal:

```bash
pnpm emulators          # Firestore emulator on :8080
pnpm dev:worker         # game server (worker/) on :8787, using the emulator
pnpm dev                # website; /api now goes to the local game server
```

`API_PROXY_TARGET` in `.env` overrides where `/api` goes. The local game server can also use the real database with a service account key in `.dev.vars` (`FIREBASE_SERVICE_ACCOUNT=<key JSON>`, run `pnpm exec wrangler dev`). Never commit `.dev.vars` or a key file.

### Tests

```bash
pnpm --dir functions test    # builds the game server and runs the mechanics suite on the Firestore emulator
```

### Analysing past games

Every action is stored as a compact event, and each game keeps its initial deal (private until the game ends). To export everything as readable JSON Lines (`exports/` is git-ignored because it contains player data):

```bash
gcloud auth application-default login
pnpm --dir functions run export-logs
```

### Deploying

Pushing to `main` deploys automatically through GitHub Actions:

- `.github/workflows/deploy.yml` type-checks, runs the mechanics tests, builds the site and deploys the Worker with `wrangler deploy`. It needs the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets and the `VITE_FIREBASE_*` repository variables.
- `.github/workflows/deploy-firestore.yml` deploys `firestore.rules` and `firestore.indexes.json` when they change. It needs the `FIREBASE_SERVICE_ACCOUNT` secret.

To deploy by hand:

```bash
pnpm exec wrangler secret put FIREBASE_SERVICE_ACCOUNT   # once: the Firebase service account key JSON
pnpm run deploy                                         # build, then deploy site + game server + scheduled cleanup
firebase deploy --only firestore                    # rules and indexes
```

## Credits

Card artwork: [Vector Playing Cards](https://code.google.com/archive/p/vector-playing-cards/) by Byron Knoll (public domain).

## License

MIT, see [LICENSE](LICENSE).
