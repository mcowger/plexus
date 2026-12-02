import { formatMsToMinSec, INDEFINITE_COOLDOWN_THRESHOLD_MS } from '@plexus/shared';
import { AlertTriangle } from 'lucide-react';
import React from 'react';

import type { Cooldown } from '../../lib/api';
import { Card } from '../ui/Card';

interface ServiceAlertsCardProps {
  cooldowns: Cooldown[];
  onClearAll: () => void;
}

export const ServiceAlertsCard: React.FC<ServiceAlertsCardProps> = ({ cooldowns, onClearAll }) => {
  if (cooldowns.length === 0) {
    return null;
  }

  // Group cooldowns by provider+model
  const groupedCooldowns = cooldowns.reduce(
    (acc, c) => {
      const key = `${c.provider}:${c.model}`;
      if (!acc[key]) {
        acc[key] = [];
      }
      acc[key].push(c);
      return acc;
    },
    {} as Record<string, Cooldown[]>
  );

  return (
    <Card
      title="Service Alerts"
      className="alert-card"
      style={{ borderColor: 'var(--color-warning)' }}
      extra={
        <button
          className="text-text border-0 bg-transparent px-3.5! py-1.5! text-xs! hover:bg-amber-500/10"
          onClick={onClearAll}
          style={{ color: 'var(--color-warning)' }}
        >
          Clear All
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {Object.entries(groupedCooldowns).map(([key, modelCooldowns]) => {
          const sep = key.indexOf(':');
          const provider = sep === -1 ? key : key.slice(0, sep);
          const model = sep === -1 ? '' : key.slice(sep + 1);
          const hasAccountId = modelCooldowns.some((c) => c.accountId);
          const maxTime = Math.max(...modelCooldowns.map((c) => c.timeRemainingMs));
          const representative = modelCooldowns.reduce((a, b) =>
            a.timeRemainingMs >= b.timeRemainingMs ? a : b
          );
          const timeDisplay = formatMsToMinSec(maxTime, representative.lastError);
          const isIndefinite = maxTime >= INDEFINITE_COOLDOWN_THRESHOLD_MS;
          const prep = isIndefinite ? ' ' : ' for ';

          let statusText: string;
          const modelDisplay = model || 'all models';

          if (hasAccountId && modelCooldowns.length > 1) {
            statusText = `${modelDisplay} has ${modelCooldowns.length} accounts on cooldown${prep}up to ${timeDisplay}`;
          } else if (hasAccountId && modelCooldowns.length === 1) {
            statusText = `${modelDisplay} has 1 account on cooldown${prep}${timeDisplay}`;
          } else {
            statusText = `${modelDisplay} is on cooldown${prep}${timeDisplay}`;
          }

          return (
            <div
              key={key}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '8px',
                backgroundColor: 'rgba(255, 171, 0, 0.1)',
                borderRadius: '4px',
              }}
            >
              <AlertTriangle size={16} color="var(--color-warning)" />
              <span style={{ fontWeight: 500 }}>{provider}</span>
              <span style={{ color: 'var(--color-text-secondary)' }}>{statusText}</span>
            </div>
          );
        })}
      </div>
    </Card>
  );
};
