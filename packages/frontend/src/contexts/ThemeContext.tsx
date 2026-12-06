import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';

type Theme = 'light' | 'dark';
export type ThemePreference = Theme | 'system';
const STORAGE_KEY = 'plexus-theme';
const SYSTEM_QUERY = '(prefers-color-scheme: dark)';

function readPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    // Storage can be unavailable in restricted browser contexts.
  }
  return 'system';
}

const ThemeContext = createContext<{
  theme: Theme;
  preference: ThemePreference;
  setPreference: (value: ThemePreference) => void;
}>({ theme: 'dark', preference: 'system', setPreference: () => {} });

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState(readPreference);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(SYSTEM_QUERY).matches);
  const systemTheme: Theme = systemDark ? 'dark' : 'light';
  const theme: Theme = preference === 'system' ? systemTheme : preference;

  useEffect(() => {
    const media = window.matchMedia(SYSTEM_QUERY);
    const sync = () => setSystemDark(media.matches);
    media.addEventListener('change', sync);
    sync();
    return () => media.removeEventListener('change', sync);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, preference);
    } catch {
      // Keep the current preference in memory if it cannot be saved.
    }
  }, [preference]);

  return <ThemeContext value={{ theme, preference, setPreference }}>{children}</ThemeContext>;
}

export const useTheme = () => useContext(ThemeContext);
