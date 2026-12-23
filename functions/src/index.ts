import * as admin from 'firebase-admin';
import { setGlobalOptions } from 'firebase-functions/v2';

// Initialize Firebase Admin SDK
admin.initializeApp();

// Cap scale-out per function so a bug or abusive client can't run up the bill.
// Must run before the handler modules below define their functions.
setGlobalOptions({ maxInstances: 10 });

// Export all handlers
export { sendMessage } from './handlers/chat';

export { submitFeedback } from './handlers/feedback';

export {
  createOrUpdateUser,
  updateUsername
} from './handlers/user';

export {
  manageLobbyBot,
  createLobby,
  joinLobby,
  leaveLobby,
  deleteLobby,
  joinTeam,
  leaveTeam,
  swapPlayerTeam,
  randomizeTeams,
  updateLobbySettings,
  startLobby,
  returnToLobby,
  checkInactiveLobbies
} from './handlers/lobby';

export {
  advanceBot,
  askForCard,
  passTurnToTeammate,
  startDeclaration,
  abortDeclaration,
  selectDeclarationHalfSuit,
  selectDeclarationTeam,
  finishDeclaration,
  voteForReplay,
  leaveGame,
  returnToGame,
  forfeitGame,
  checkInactiveGames,
  startChallenge,
  abortChallenge,
  respondToChallenge,
  resolveChallengeTimeout
} from './handlers/game';
