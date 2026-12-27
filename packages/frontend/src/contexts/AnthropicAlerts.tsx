import { AlertTriangle, CircleAlert } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';

import { api } from '../lib/api';
import type { AnthropicLoginAlertData } from '../lib/api/settings';
import { useAuth } from './AuthContext';

const Alerts = createContext<ReadonlyMap<string, AnthropicLoginAlertData>>(new Map());
const Refresh = createContext<() => void>(() => {});
export const useRefreshAnthropicAlerts = () => useContext(Refresh);

export function AnthropicAlertsProvider({ children }: { children: ReactNode }) {
  const { isAdmin } = useAuth();
  const [alerts, setAlerts] = useState(new Map<string, AnthropicLoginAlertData>());
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    let timer: number;
    async function load() {
      try {
        const data = await api.getAnthropicLoginAlerts();
        if (!cancelled) setAlerts(new Map(data.map((alert) => [alert.accountId, alert])));
      } catch {
        // Keep the last known alerts until the next successful poll.
      } finally {
        if (!cancelled) timer = window.setTimeout(load, 60_000);
      }
    }
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isAdmin, revision]);

  return (
    <Refresh.Provider value={refresh}>
      <Alerts.Provider value={alerts}>{children}</Alerts.Provider>
    </Refresh.Provider>
  );
}

export function AnthropicLoginAlert({ accountId, label }: { accountId: string; label?: string }) {
  const alert = useContext(Alerts).get(accountId);
  if (!alert) return null;
  const { refreshFailed, reauthRequired } = alert;
  const Icon = reauthRequired ? CircleAlert : AlertTriangle;
  return (
    <span
      className={`flex items-center gap-1 text-xs ${reauthRequired ? 'text-danger font-semibold' : 'text-warning'}`}
      title={
        reauthRequired
          ? 'Anthropic rejected the refresh token. Sign in again from Providers.'
          : refreshFailed
            ? 'Token refresh failed. Plexus will retry after a delay.'
            : 'This sign-in may be nearing the Anthropic refresh limit.'
      }
    >
      <Icon size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        {label && `${label}: `}
        {reauthRequired ? 'Sign in again' : refreshFailed ? 'Refresh failed' : 'Re-login soon'}
      </span>
    </span>
  );
}
