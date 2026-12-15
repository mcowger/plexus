import React from 'react';

import { Input } from '../ui/Input';

export interface OpenCodeGoQuotaConfigProps {
  options: Record<string, unknown>;
  onChange: (options: Record<string, unknown>) => void;
}

export const OpenCodeGoQuotaConfig: React.FC<OpenCodeGoQuotaConfigProps> = ({
  options,
  onChange,
}) => {
  const handleChange = (key: string, value: string) => {
    onChange({ ...options, [key]: value });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-1">
        <label
          htmlFor="opencode-go-endpoint"
          className="font-body text-text-secondary text-[13px] font-medium"
        >
          Endpoint (optional)
        </label>
        <Input
          id="opencode-go-endpoint"
          value={(options.endpoint as string) ?? ''}
          onChange={(e) => handleChange('endpoint', e.target.value)}
          placeholder="https://opencode.ai/inference/go/v1/usage"
        />
        <span className="text-text-muted text-[10px]">
          Custom usage endpoint URL. Defaults to the OpenCode Go usage API and authenticates with
          the provider's API key.
        </span>
      </div>
    </div>
  );
};
