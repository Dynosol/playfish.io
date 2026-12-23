import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useParams } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { UserDocumentProvider } from './contexts/UserDocumentContext';
import { CurrentSessionProvider } from './contexts/CurrentSessionContext';
import { ChatProvider } from './contexts/ChatContext';
import StartPage from './pages/StartPage';
import LobbyPage from './pages/LobbyPage';
import GamePage from './pages/GamePage';
import ActiveGameBanner from './components/ActiveGameBanner';

// The play flow (home → lobby → game) ships in the main bundle; the content pages load on
// demand and are prefetched once the browser is idle, so navigating to them stays instant.
const loadJoinGamePage = () => import('./pages/JoinGamePage');
const loadCreateGamePage = () => import('./pages/CreateGamePage');
const loadSettingsPage = () => import('./pages/SettingsPage');
const loadRulesPage = () => import('./pages/RulesPage');
const loadAboutPage = () => import('./pages/AboutPage');
const loadFeedbackPage = () => import('./pages/FeedbackPage');

const JoinGamePage = lazy(loadJoinGamePage);
const CreateGamePage = lazy(loadCreateGamePage);
const SettingsPage = lazy(loadSettingsPage);
const RulesPage = lazy(loadRulesPage);
const AboutPage = lazy(loadAboutPage);
const FeedbackPage = lazy(loadFeedbackPage);

const prefetchPages = () => {
  [loadRulesPage, loadAboutPage, loadFeedbackPage, loadSettingsPage, loadJoinGamePage, loadCreateGamePage]
    .forEach(load => { load().catch(() => {}); });
};

// Remount when the room changes so state from the previous room never leaks into the next one
const LobbyRoute = () => {
  const { gameId } = useParams<{ gameId: string }>();
  return <LobbyPage key={gameId} />;
};
const GameRoute = () => {
  const { gameId } = useParams<{ gameId: string }>();
  return <GamePage key={gameId} />;
};

function App() {
  useEffect(() => {
    const whenIdle = window.requestIdleCallback ?? ((callback: () => void) => window.setTimeout(callback, 2000));
    whenIdle(prefetchPages);
  }, []);

  return (
    <AuthProvider>
      <UserDocumentProvider>
        <CurrentSessionProvider>
          <ChatProvider>
            <Router>
              <ActiveGameBanner />
              <Suspense fallback={null}>
              <Routes>
                <Route path="/" element={<StartPage />} />
                <Route path="/join" element={<JoinGamePage />} />
                <Route path="/create" element={<CreateGamePage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/lobby/:gameId" element={<LobbyRoute />} />
                <Route path="/game/:gameId" element={<GameRoute />} />
                <Route path="/rules" element={<RulesPage />} />
                <Route path="/about" element={<AboutPage />} />
                <Route path="/feedback" element={<FeedbackPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
              </Suspense>
            </Router>
          </ChatProvider>
        </CurrentSessionProvider>
      </UserDocumentProvider>
    </AuthProvider>
  )
}

export default App
