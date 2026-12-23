import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { subscribeToActiveLobbies, joinLobby } from '../firebase/lobbyService';
import type { Lobby } from '../firebase/lobbyService';
import { useAuth } from '../contexts/AuthContext';
import SEO from '@/components/SEO';

const JoinGamePage: React.FC = () => {
  const [lobbies, setLobbies] = useState<Lobby[]>([]);
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState<string | null>(null);
  const navigate = useNavigate();
  const { user } = useAuth();

  // Wait for sign-in: the security rules reject listeners opened before it
  const uid = user?.uid;
  useEffect(() => {
    if (!uid) return;
    const unsubscribe = subscribeToActiveLobbies((lobbiesList) => {
      setLobbies(lobbiesList);
      setLoading(false);
    });

    return unsubscribe;
  }, [uid]);

  const handleJoinGame = async (lobbyId: string) => {
    if (!user) return;
    
    setJoining(lobbyId);
    try {
      await joinLobby(lobbyId);
      navigate(`/lobby/${lobbyId}`);
    } catch (error) {
      console.error('Failed to join lobby:', error);
      setJoining(null);
    }
  };

  const handleSpectate = (lobbyId: string) => {
    navigate(`/game/${lobbyId}`);
  };

  return (
    <div>
      <SEO
        title="Join Game"
        description="Join an active Fish card game lobby. Find open games, join teams, and start playing the classic team deduction card game online."
        canonical="/join"
      />
      <h1>Join Lobby</h1>
      <Link to="/">Back to Home</Link>
      
      {loading ? (
        <p>Loading lobbies...</p>
      ) : lobbies.length === 0 ? (
        <p>No active lobbies found. <Link to="/create">Create a new lobby</Link></p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Lobby Name</th>
              <th>Players</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {lobbies.map(lobby => {
              const isFull = (lobby.players?.length || 0) >= (lobby.maxPlayers || 4);
              const canJoin = !isFull && lobby.status === 'waiting';
              
              return (
                <tr key={lobby.id}>
                  <td>{lobby.name}</td>
                  <td>{lobby.players?.length || 0}/{lobby.maxPlayers || 4}</td>
                  <td>{lobby.status}</td>
                  <td>
                    {canJoin ? (
                      <button 
                        onClick={() => handleJoinGame(lobby.id)}
                        disabled={joining === lobby.id}
                      >
                        {joining === lobby.id ? 'Joining...' : 'Join'}
                      </button>
                    ) : lobby.status === 'playing' ? (
                      <button
                        onClick={() => handleSpectate(lobby.id)}
                      >
                        Spectate
                      </button>
                    ) : (
                      <span>Full</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
};

export default JoinGamePage;
