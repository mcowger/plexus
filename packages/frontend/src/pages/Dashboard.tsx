import { Activity, BarChart3, Gauge, LayoutDashboard, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { LiveTab } from '../components/dashboard/tabs/LiveTab';
import { OverallTab } from '../components/dashboard/tabs/OverallTab';
import { PerformanceTab } from '../components/dashboard/tabs/PerformanceTab';
import { RuntimeTab } from '../components/dashboard/tabs/RuntimeTab';
import { UsageTab } from '../components/dashboard/tabs/UsageTab';
import { Tabs } from '../components/ui/Tabs';
import { useAuth } from '../contexts/AuthContext';
import type { CustomDateRange } from '../lib/date';

type TabId = 'overall' | 'live' | 'usage' | 'performance' | 'runtime';
type TimeRange = 'hour' | 'day' | 'week' | 'month' | 'custom';
type LiveWindowPeriod = 5 | 15 | 30 | 1440 | 10080 | 43200;

const BASE_TABS = [
  {
    value: 'live' as const,
    label: (
      <span className="inline-flex items-center gap-2">
        <Zap size={14} /> Live Metrics
      </span>
    ),
  },
  {
    value: 'usage' as const,
    label: (
      <span className="inline-flex items-center gap-2">
        <BarChart3 size={14} /> Usage Analytics
      </span>
    ),
  },
  {
    value: 'performance' as const,
    label: (
      <span className="inline-flex items-center gap-2">
        <Gauge size={14} /> Performance
      </span>
    ),
  },
];

const OVERALL_TAB = {
  value: 'overall' as const,
  label: (
    <span className="inline-flex items-center gap-2">
      <LayoutDashboard size={14} /> Overall
    </span>
  ),
};

const DEFAULT_POLL_INTERVAL = 10000;
const DEFAULT_LIVE_WINDOW: LiveWindowPeriod = 5;

export const Dashboard = () => {
  const { isLimited } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab') as TabId | null;

  const tabs = useMemo(
    () =>
      isLimited
        ? [OVERALL_TAB, ...BASE_TABS]
        : [
            ...BASE_TABS,
            {
              value: 'runtime' as const,
              label: (
                <span className="inline-flex items-center gap-2">
                  <Activity size={14} /> Runtime
                </span>
              ),
            },
          ],
    [isLimited]
  );

  const defaultTabId: TabId = isLimited ? 'overall' : 'live';
  const activeTab: TabId =
    tabParam && tabs.some((t) => t.value === tabParam) ? tabParam : defaultTabId;

  const [usageTimeRange, setUsageTimeRange] = useState<TimeRange>('day');
  const [customDateRange, setCustomDateRange] = useState<CustomDateRange | null>(null);
  const [pollInterval, setPollInterval] = useState<number>(DEFAULT_POLL_INTERVAL);
  const [liveWindowPeriod, setLiveWindowPeriod] = useState<LiveWindowPeriod>(DEFAULT_LIVE_WINDOW);

  const setTab = (id: TabId) => {
    const updated = new URLSearchParams(searchParams);
    if (id === defaultTabId) updated.delete('tab');
    else updated.set('tab', id);
    setSearchParams(updated);
  };

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeTab]);

  return (
    <div className="flex min-h-full flex-col">
      <div className="bg-bg-surface border-border sticky top-[var(--app-bar-height)] z-20 border-b">
        <div className="px-[var(--page-gutter)] pt-3 sm:pt-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-3 sm:mb-3">
            <div>
              <h1 className="font-heading m-0 text-[22px] leading-tight font-semibold tracking-tight">
                Dashboard
              </h1>
              <p className="text-text-secondary mt-0.5 text-[13px]">
                Real-time gateway traffic across all providers
              </p>
            </div>
          </div>
          <Tabs<TabId>
            value={activeTab}
            onChange={setTab}
            items={tabs}
            variant="underline"
            className="-mx-3 px-3 sm:mx-0 sm:px-0"
            aria-label="Dashboard sections"
          />
        </div>
      </div>

      {/* No padding here — each tab component (LiveTab/UsageTab/PerformanceTab/
          OverallTab) provides its own page padding so we don't double-pad on mobile. */}
      <div className="flex-1">
        {activeTab === 'overall' && isLimited && <OverallTab />}
        {activeTab === 'live' && (
          <LiveTab
            pollInterval={pollInterval}
            onPollIntervalChange={setPollInterval}
            liveWindowPeriod={liveWindowPeriod}
            onLiveWindowPeriodChange={(period: number) =>
              setLiveWindowPeriod(period as LiveWindowPeriod)
            }
          />
        )}
        {activeTab === 'usage' && (
          <UsageTab
            timeRange={usageTimeRange}
            onTimeRangeChange={setUsageTimeRange}
            customDateRange={customDateRange}
            onCustomDateRangeChange={setCustomDateRange}
          />
        )}
        {activeTab === 'performance' && <PerformanceTab />}
        {activeTab === 'runtime' && !isLimited && <RuntimeTab />}
      </div>
    </div>
  );
};
