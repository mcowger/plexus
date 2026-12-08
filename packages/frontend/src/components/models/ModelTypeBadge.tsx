import React from 'react';

import { Alias } from '../../lib/api';
import { Badge as UIBadge } from '../ui/Badge';

interface ModelTypeBadgeProps {
  type?: Alias['type'];
  className?: string;
}

export const ModelTypeBadge: React.FC<ModelTypeBadgeProps> = ({ type, className }) => {
  const label = type || 'text';

  let status: 'connected' | 'disconnected' | 'connecting' | 'error' | 'neutral' | 'warning' =
    'neutral';
  let customClass = '';

  switch (type) {
    case 'embeddings':
      status = 'connected'; // green
      break;
    case 'transcriptions':
      customClass =
        'text-purple-400 [[data-theme=light]_&]:text-purple-700 border-purple-500/30 bg-purple-500/15'; // purple
      break;
    case 'speech':
      customClass =
        'text-orange-400 [[data-theme=light]_&]:text-orange-700 border-orange-500/30 bg-orange-500/15'; // orange
      break;
    case 'image':
      customClass =
        'text-pink-400 [[data-theme=light]_&]:text-pink-700 border-pink-500/30 bg-pink-500/15'; // pink
      break;
    case 'video':
      customClass =
        'text-amber-400 [[data-theme=light]_&]:text-amber-700 border-amber-500/30 bg-amber-500/15'; // amber
      break;
    case 'decisions':
      customClass =
        'text-sky-400 [[data-theme=light]_&]:text-sky-700 border-sky-500/30 bg-sky-500/15'; // sky
      break;
    default:
      customClass = 'text-text-secondary border-border-glass bg-bg-subtle';
  }

  return (
    <UIBadge
      status={status}
      className={`${customClass} ${className} gap-1 rounded px-2 py-0.5 text-[10px] tracking-wider uppercase`}
    >
      {label}
    </UIBadge>
  );
};
