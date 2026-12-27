import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import type { SubscriptionPool } from '../components/quota/pool-types';

const POOLS_KEY = 'plexus_sidebar_pools';

function isPool(value: unknown): value is SubscriptionPool {
  const pool = value as Partial<SubscriptionPool> | null;
  return (
    typeof pool?.id === 'string' &&
    typeof pool.name === 'string' &&
    typeof pool.expanded === 'boolean' &&
    Array.isArray(pool.members) &&
    pool.members.every(
      (member) =>
        typeof member?.checkerId === 'string' && Number.isFinite(member.weight) && member.weight > 0
    )
  );
}

/** Stored preferences are untrusted; malformed pools are dropped. */
function readPools(): SubscriptionPool[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(POOLS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter(isPool) : [];
  } catch {
    return [];
  }
}

export interface SidebarContextType {
  pools: SubscriptionPool[];
  /** Applies `update` to the latest stored pools, so other tabs' changes survive. */
  savePools: (update: (current: SubscriptionPool[]) => SubscriptionPool[]) => void;
  /** Desktop collapsed state (icon-only rail). Persisted to localStorage. */
  isCollapsed: boolean;
  toggleSidebar: () => void;
  /** Mobile drawer open state. Ephemeral — not persisted. */
  isMobileOpen: boolean;
  openMobile: () => void;
  closeMobile: () => void;
}

const SidebarContext = createContext<SidebarContextType | undefined>(undefined);

export const SidebarProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(false);
  const [isMobileOpen, setIsMobileOpen] = useState<boolean>(false);
  const [pools, setPools] = useState<SubscriptionPool[]>(readPools);
  const savePools = useCallback((update: (current: SubscriptionPool[]) => SubscriptionPool[]) => {
    const next = update(readPools());
    localStorage.setItem(POOLS_KEY, JSON.stringify(next));
    setPools(next);
  }, []);

  useEffect(() => {
    const syncPools = (event: StorageEvent) => {
      // A null key means another tab cleared all of storage.
      if (event.key === POOLS_KEY || event.key === null) setPools(readPools());
    };
    window.addEventListener('storage', syncPools);
    return () => window.removeEventListener('storage', syncPools);
  }, []);

  useEffect(() => {
    const stored = localStorage.getItem('plexus_sidebar_collapsed');
    if (stored !== null) {
      setIsCollapsed(stored === 'true');
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setIsCollapsed((prev) => {
      const newState = !prev;
      localStorage.setItem('plexus_sidebar_collapsed', String(newState));
      return newState;
    });
  }, []);

  const openMobile = useCallback(() => setIsMobileOpen(true), []);
  const closeMobile = useCallback(() => setIsMobileOpen(false), []);

  return (
    <SidebarContext.Provider
      value={{
        isCollapsed,
        toggleSidebar,
        isMobileOpen,
        openMobile,
        closeMobile,
        pools,
        savePools,
      }}
    >
      {children}
    </SidebarContext.Provider>
  );
};

export const useSidebar = () => {
  const context = useContext(SidebarContext);
  if (context === undefined) {
    throw new Error('useSidebar must be used within a SidebarProvider');
  }
  return context;
};
