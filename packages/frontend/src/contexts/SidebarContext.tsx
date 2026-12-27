import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import type { SubscriptionPool } from '../components/quota/pool-types';

const POOLS_KEY = 'plexus_sidebar_pools';

interface SidebarContextType {
  pools: SubscriptionPool[];
  savePools: (pools: SubscriptionPool[]) => void;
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
  const [pools, setPools] = useState<SubscriptionPool[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(POOLS_KEY) ?? '[]');
    } catch {
      return [];
    }
  });
  const savePools = useCallback((next: SubscriptionPool[]) => {
    localStorage.setItem(POOLS_KEY, JSON.stringify(next));
    setPools(next);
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
