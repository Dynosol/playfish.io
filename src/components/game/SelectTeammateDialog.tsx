import React from 'react';
import { Button } from "@/components/ui/button";
import type { BotRoster } from '@/types/bots';
import PlayerIcon from './PlayerIcon';
import { cn } from "@/lib/utils";

interface SelectTeammateDialogProps {
  teammates: string[];
  // Your whole team is out of cards, so the turn goes to an opponent instead
  passToOpponent?: boolean;
  bots?: BotRoster;
  teams: { [playerId: string]: 0 | 1 };
  handCounts: { [playerId: string]: number };
  onSelectTeammate: (playerId: string) => void;
  onCancel: () => void;
  getUsername: (playerId: string) => string;
  getUserColor: (playerId: string) => string;
}

const SelectTeammateDialog: React.FC<SelectTeammateDialogProps> = ({
  teammates,
  passToOpponent = false,
  bots,
  teams,
  handCounts,
  onSelectTeammate,
  onCancel,
  getUsername,
  getUserColor,
}) => {
  return (
    <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center">
      <div className="w-80 max-h-[calc(100dvh-2rem)] bg-white rounded-lg shadow-xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="bg-gray-700 px-4 py-3">
          <h2 className="text-white font-semibold">PASS TURN TO {passToOpponent ? 'OPPONENT' : 'TEAMMATE'}</h2>
        </div>

        {/* Content */}
        <div className="p-4 space-y-2 overflow-y-auto min-h-0">
          <p className="text-sm text-gray-600 mb-3">You have no cards. Choose {passToOpponent ? 'an opponent' : 'a teammate'} to pass the turn to:</p>

          {teammates.map((playerId) => {
            const handSize = handCounts[playerId] ?? 0;
            const teamColor = teams[playerId] === 0 ? '#ef4444' : '#3b82f6';
            const teamName = teams[playerId] === 0 ? 'Red' : 'Blue';
            const hasNoCards = handSize === 0;

            return (
              <button
                key={playerId}
                onClick={() => !hasNoCards && onSelectTeammate(playerId)}
                disabled={hasNoCards}
                className={cn(
                  "w-full p-3 rounded-lg border-2 flex items-center gap-3 text-left transition-all",
                  hasNoCards
                    ? "opacity-50 cursor-not-allowed bg-gray-100"
                    : "hover:bg-gray-50 active:bg-gray-100"
                )}
                style={{ borderColor: hasNoCards ? '#9ca3af' : teamColor }}
              >
                {/* Avatar */}
                <div
                  className="w-10 h-10 rounded-full bg-muted flex items-center justify-center shrink-0"
                  style={{ borderColor: teamColor }}
                >
                  <PlayerIcon bot={bots?.[playerId]} className="h-5 w-5 text-muted-foreground" />
                </div>

                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className="font-semibold" style={{ color: getUserColor(playerId) }}>
                    {getUsername(playerId)}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    <span style={{ color: hasNoCards ? '#9ca3af' : teamColor }}>{teamName} Team</span>
                    {' · '}
                    {hasNoCards ? 'No cards' : `${handSize} card${handSize !== 1 ? 's' : ''}`}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t bg-gray-50">
          <Button
            onClick={onCancel}
            variant="outline"
            size="sm"
            className="w-full rounded"
          >
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
};

export default SelectTeammateDialog;
