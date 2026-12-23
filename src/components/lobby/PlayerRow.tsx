import React from 'react';
import { Bot, ChevronDown, Crown, Loader2, X } from 'lucide-react';
import swapIcon from '@/assets/swap.png';
import type { LobbyBotChange } from '@/firebase/lobbyService';
import type { BotLevel, BotRoster } from '@/types/bots';

const levelLabels: Record<BotLevel, string> = {
  easy: 'Easy', medium: 'Medium', hard: 'Hard', expert: 'Expert'
};

const seatButton = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-gray-500 transition-colors enabled:hover:bg-gray-100 focus-visible:outline-purple-500 disabled:opacity-40 disabled:cursor-not-allowed';

interface PlayerRowProps {
  playerId: string;
  index: number;
  isCurrentUser: boolean;
  isHost: boolean;
  isPlayerHost: boolean;
  bot?: BotRoster[string];
  onBotChange: (change: LobbyBotChange) => void;
  pendingBotChange: LobbyBotChange | null;
  showSwap?: boolean;
  onSwapTeam?: (playerId: string) => void;
  getUsername: (playerId: string) => string;
  getUserColor: (playerId: string) => string;
}

const PlayerRow: React.FC<PlayerRowProps> = ({
  playerId,
  index,
  isCurrentUser,
  isHost,
  isPlayerHost,
  bot,
  onBotChange,
  pendingBotChange,
  showSwap = false,
  onSwapTeam,
  getUsername,
  getUserColor,
}) => {
  const pending = pendingBotChange && pendingBotChange.action !== 'add' && pendingBotChange.botId === playerId
    ? pendingBotChange : null;
  const name = isCurrentUser ? 'You' : getUsername(playerId);
  return (
    <tr>
      <td className="py-2 pr-2 text-base text-black font-bold w-6">{index + 1}</td>
      <td className="py-2" colSpan={2}>
        <div className="flex items-center justify-between gap-1">
          <div className={`inline-flex min-w-0 items-center bg-white py-2 rounded shadow-sm ${bot ? 'px-2 sm:px-3' : 'px-3'}`}>
            {bot && <Bot className="mr-1.5 h-4 w-4 shrink-0 text-gray-500" role="img" aria-label="Bot" />}
            <span title={name} className={`truncate text-base font-semibold ${isCurrentUser ? 'italic' : ''}`} style={{ color: getUserColor(playerId) }}>
              {name}
            </span>
            {isPlayerHost && (
              <Crown className="h-3.5 w-3.5 shrink-0 text-yellow-400 ml-1.5" />
            )}
            {showSwap && isHost && !isCurrentUser && onSwapTeam && (
              <button
                type="button"
                aria-label={`Swap ${name} to the other team`}
                disabled={!!pendingBotChange}
                onClick={() => onSwapTeam(playerId)}
                className="shrink-0 p-1 hover:bg-gray-100 transition-colors ml-1.5 rounded"
              >
                <img src={swapIcon} alt="Swap" className="h-4 w-4" />
              </button>
            )}
          </div>
          {bot && (isHost ? (
            <div className="flex shrink-0 items-center gap-1">
              <div className="relative">
                <select
                  aria-label={`Difficulty for ${name}`}
                  aria-busy={pending?.action === 'level'}
                  className="h-8 cursor-pointer appearance-none rounded bg-transparent pl-1.5 pr-5 text-sm text-gray-600 hover:bg-gray-100 focus-visible:outline-purple-500 disabled:opacity-60"
                  value={pending?.action === 'level' ? pending.level : bot.level}
                  disabled={!!pendingBotChange}
                  onChange={event => onBotChange({ action: 'level', botId: playerId, level: event.target.value as BotLevel })}
                >
                  {Object.entries(levelLabels).map(([level, label]) => (
                    <option key={level} value={level}>{label}</option>
                  ))}
                </select>
                <ChevronDown aria-hidden className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400" />
              </div>
              <button
                type="button"
                title={`Remove ${name}`}
                aria-label={`Remove bot ${name}`}
                aria-busy={pending?.action === 'remove'}
                className={`${seatButton} enabled:hover:text-destructive`}
                disabled={!!pendingBotChange}
                onClick={() => onBotChange({ action: 'remove', botId: playerId })}
              >
                {pending?.action === 'remove' ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> : <X className="h-4 w-4" />}
              </button>
            </div>
          ) : (
            <span className="shrink-0 text-sm text-gray-500">{levelLabels[bot.level]}</span>
          ))}
        </div>
      </td>
    </tr>
  );
};

interface EmptyRowProps {
  index: number;
  teamName: string;
  full: boolean;
  disabled: boolean;
  pending: boolean;
  onAdd?: () => void;
}

export const EmptyRow: React.FC<EmptyRowProps> = ({ index, teamName, full, disabled, pending, onAdd }) => {
  const label = `Add bot to ${teamName}, seat ${index + 1}`;
  return (
    <tr className="border-b border-gray-100 last:border-b-0">
      <td className="py-2 pr-2 text-base text-black font-bold w-6">{index + 1}</td>
      <td className="py-2" colSpan={2}>
        <div className="flex h-10 items-center justify-between">
          <span className="text-base text-gray-300 italic">Empty</span>
          {onAdd && (
            <button
              type="button"
              className={`${seatButton} enabled:hover:text-black`}
              title={full ? 'Lobby full, including unassigned players' : 'Add bot'}
              aria-label={full ? `${label} (lobby full)` : label}
              aria-busy={pending}
              disabled={disabled || full}
              onClick={onAdd}
            >
              {pending ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> : <Bot className="h-5 w-5" />}
            </button>
          )}
        </div>
      </td>
    </tr>
  );
};

export default PlayerRow;
