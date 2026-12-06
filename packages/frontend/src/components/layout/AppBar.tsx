import { Menu } from 'lucide-react';
import React from 'react';

import { useSidebar } from '../../contexts/SidebarContext';
import { PlexusMark } from './PlexusMark';
import { ThemeSelect } from './ThemeSelect';

export const AppBar: React.FC = () => {
  const { openMobile } = useSidebar();

  return (
    <header className="plexus-app-bar border-border sticky top-0 z-[200] flex h-[var(--app-bar-height)] items-center gap-3 border-b px-4">
      <button
        type="button"
        onClick={openMobile}
        aria-label="Open navigation"
        className="text-text-secondary hover:bg-bg-hover hover:text-text -ml-2 rounded-md p-2 transition-colors md:hidden"
      >
        <Menu size={20} />
      </button>
      <div className="flex items-center gap-2">
        <PlexusMark size={20} />
        <span className="font-heading text-sm font-semibold">Plexus</span>
      </div>
      <div className="ml-auto">
        <ThemeSelect />
      </div>
    </header>
  );
};
