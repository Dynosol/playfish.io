import React from 'react';
import PlayerRow, { EmptyRow } from './PlayerRow';
import { arrangeSeats } from '@/types/bots';
import { colors } from '@/utils/colors';
import type { Lobby, LobbyBotChange } from '@/firebase/lobbyService';

interface TeamPanelProps {
  team: 0 | 1;
  teamPlayers: string[];
  lobby: Lobby;
  userId: string | undefined;
  userTeam: 0 | 1 | null;
  isHost: boolean;
  isInThisLobby: boolean;
  onJoinTeam: (team: 0 | 1) => void;
  onSwapTeam: (playerId: string) => void;
  onBotChange: (change: LobbyBotChange) => void;
  pendingBotChange: LobbyBotChange | null;
  getUsername: (playerId: string) => string;
  getUserColor: (playerId: string) => string;
}

const TeamPanel: React.FC<TeamPanelProps> = ({
  team,
  teamPlayers,
  lobby,
  userId,
  userTeam,
  isHost,
  isInThisLobby,
  onJoinTeam,
  onSwapTeam,
  onBotChange,
  pendingBotChange,
  getUsername,
  getUserColor,
}) => {
  const teamColor = team === 0 ? colors.red : colors.blue;
  const teamName = team === 0 ? 'Red Team' : 'Blue Team';
  const maxTeamSize = lobby.maxPlayers / 2;
  const seats = arrangeSeats(teamPlayers, lobby.bots, maxTeamSize);
  const full = lobby.players.length >= lobby.maxPlayers;

  return (
    <div className="bg-gray-50 p-3 sm:p-4 pb-4 sm:pb-6 rounded shadow">
      <table aria-label={teamName} className="w-full table-fixed">
        <colgroup>
          <col className="w-6" />
          <col />
          <col className="w-10" />
        </colgroup>
        <thead>
          <tr style={{ borderBottom: `2px solid ${teamColor}` }}>
            <th className="py-2 text-left text-sm font-semibold" style={{ color: teamColor }} colSpan={2}>
              {teamName}
            </th>
            <th className="py-2 text-right">
              <span style={{ backgroundColor: teamColor, color: 'white', padding: '2px 8px', borderRadius: '9999px', fontSize: '12px' }}>
                {teamPlayers.length}/{maxTeamSize}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {seats.map((playerId, index) => (
            playerId ? (
              <PlayerRow
                key={playerId}
                playerId={playerId}
                bot={lobby.bots?.[playerId]}
                onBotChange={onBotChange}
                pendingBotChange={pendingBotChange}
                index={index}
                isCurrentUser={playerId === userId}
                isHost={isHost && isInThisLobby}
                isPlayerHost={playerId === lobby.createdBy}
                showSwap
                onSwapTeam={onSwapTeam}
                getUsername={getUsername}
                getUserColor={getUserColor}
              />
            ) : (
              <EmptyRow
                key={`empty-${team}-${index}`}
                index={index}
                teamName={teamName}
                full={full}
                pending={pendingBotChange?.action === 'add' && pendingBotChange.team === team && pendingBotChange.slot === index}
                disabled={!!pendingBotChange}
                onAdd={isHost && isInThisLobby ? () => onBotChange({ action: 'add', team, slot: index }) : undefined}
              />
            )
          ))}
        </tbody>
      </table>
      {userId && userTeam !== team && isInThisLobby && (
        <button
          onClick={() => onJoinTeam(team)}
          disabled={!!pendingBotChange}
          className="w-full mt-2 py-2 text-sm text-white font-medium transition-colors rounded hover:opacity-90 disabled:opacity-60"
          style={{ backgroundColor: teamColor }}
        >
          Join {teamName}
        </button>
      )}
    </div>
  );
};

export default TeamPanel;
