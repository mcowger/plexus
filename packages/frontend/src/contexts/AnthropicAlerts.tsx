import { AlertTriangle, CircleAlert } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';

import { api } from '../lib/api';
import { useAuth } from './AuthContext';

const Alerts = createContext<ReadonlyMap<string, boolean>>(new Map());
const Refresh = createContext<() => void>(() => {});
export const useRefreshAnthropicAlerts = () => useContext(Refresh);

export function AnthropicAlertsProvider({ children }: { children: ReactNode }) {
  const { isAdmin } = useAuth();
  const [alerts, setAlerts] = useState(new Map<string, boolean>());
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    let timer: number;
    async function load() {
      try {
        const data = await api.getAnthropicLoginAlerts();
        if (!cancelled)
          setAlerts(
            new Map(data.map(({ accountId, refreshFailed }) => [accountId, refreshFailed]))
          );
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

export function AnthropicLoginAlert({ accountId }: { accountId: string }) {
  const failed = useContext(Alerts).get(accountId);
  if (failed === undefined) return null;
  const Icon = failed ? CircleAlert : AlertTriangle;
  return (
    <span
      className={`flex items-center gap-1 text-xs ${failed ? 'text-danger font-semibold' : 'text-warning'}`}
      title={
        failed
          ? 'Sign in to Anthropic again from Providers.'
          : 'This Anthropic sign-in is at least 27 days old. Token refresh may stop working around day 30.'
      }
    >
      <Icon size={14} className="shrink-0" aria-hidden="true" />
      {failed ? 'Refresh failed' : 'Re-login soon'}
    </span>
  );
}
