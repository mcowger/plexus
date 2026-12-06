import { Monitor, Moon, Sun } from 'lucide-react';

import { useTheme } from '../../contexts/ThemeContext';

const THEME_ICONS = { system: Monitor, light: Sun, dark: Moon } as const;

export function ThemeSelect() {
  const { preference, setPreference } = useTheme();
  const Icon = THEME_ICONS[preference];

  return (
    <div className="relative">
      <Icon
        size={14}
        aria-hidden="true"
        className="text-text-muted pointer-events-none absolute top-1/2 left-2 -translate-y-1/2"
      />
      <select
        aria-label="Color theme"
        value={preference}
        onChange={({ currentTarget }) => {
          const { value } = currentTarget;
          if (value === 'system' || value === 'light' || value === 'dark') setPreference(value);
        }}
        className="bg-bg-surface border-border text-text-secondary h-8 cursor-pointer rounded-md border pr-2 pl-7 text-xs"
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </div>
  );
}
