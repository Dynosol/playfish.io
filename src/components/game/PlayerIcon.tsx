import { Bot, User } from 'lucide-react';
import type { BotRoster } from '@/types/bots';

type PlayerIconProps = {
  bot?: BotRoster[string];
  className: string;
};

export default function PlayerIcon({ bot, className }: PlayerIconProps) {
  if (!bot) return <User className={className} />;
  const label = `${bot.level[0].toUpperCase()}${bot.level.slice(1)} bot`;
  return <Bot className={className} role="img" aria-label={label}><title>{label}</title></Bot>;
}
