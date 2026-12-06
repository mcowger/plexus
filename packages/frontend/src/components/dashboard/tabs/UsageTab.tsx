/**
 * @fileoverview UsageTab -- Usage Analytics dashboard tab with concurrency visualization.
 *
 * This tab renders a responsive grid of analytics cards covering:
 *   - Request and token time-series charts (pre-existing)
 *   - Pie chart breakdowns by model, provider, and API key (pre-existing)
 *   - **Concurrency charts** (added in this PR): stacked area chart by provider
 *     and stacked bar chart by model, showing how many concurrent requests were
 *     in-flight at each sampled timestamp.
 *
 * All data is fetched once when the component mounts or when the user changes the
 * selected `timeRange`. There is no periodic polling -- the fetch fires inside a
 * `useEffect` whose sole dependency is `timeRange`.
 */

/**
 * `ConcurrencyData` is imported as a **type-only** import from the API layer.
 * Its shape is:
 * ```ts
 * interface ConcurrencyData {
 *   provider: string;   // e.g. "openai", "anthropic"
 *   model: string;      // e.g. "gpt-4o", "claude-opus-4-20250514"
 *   count: number;      // number of concurrent requests at this sample point
 *   timestamp: number;  // Unix-epoch millisecond timestamp of the sample
 * }
 * ```
 * Each record represents a single (provider, model, timestamp) data point returned
 * from the `GET /v0/management/concurrency?timeRange=...` endpoint.
 */
import { BarChart3, Loader2, PieChart as PieChartIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  api,
  type ConcurrencyData,
  PieChartDataPoint,
  UsageData,
  type UsageSummaryBreakdown,
} from '../../../lib/api';
import type { CustomDateRange } from '../../../lib/date';
import {
  formatDateTimeLabel,
  formatNumber,
  formatTimeLabel,
  formatTokens,
} from '../../../lib/format';
import { Card } from '../../ui/Card';
import { Skeleton } from '../../ui/Skeleton';
import { TimeRangeSelector } from '../TimeRangeSelector';

/** Supported time windows for usage and concurrency queries. */
type TimeRange = 'hour' | 'day' | 'week' | 'month' | 'custom';

/**
 * Props accepted by the {@link UsageTab} component.
 *
 * @property timeRange        - The currently selected time window. Drives all
 *                              data-fetching calls (usage **and** concurrency).
 * @property onTimeRangeChange - Callback invoked when the user selects a
 *                              different time range from the `TimeRangeSelector`.
 * @property customDateRange  - Optional custom date range when timeRange is 'custom'
 * @property onCustomDateRangeChange - Callback when custom date range changes
 */
interface UsageTabProps {
  timeRange: TimeRange;
  onTimeRangeChange: (range: TimeRange) => void;
  customDateRange?: CustomDateRange | null;
  onCustomDateRangeChange?: (range: CustomDateRange | null) => void;
}

/**
 * UsageTab renders the full Usage Analytics page, including all usage charts and
 * the concurrency visualization cards added in this PR.
 *
 * **Data lifecycle:**
 * 1. On mount (and whenever `timeRange` changes), a single `useEffect` fires five
 *    parallel API calls -- four pre-existing usage endpoints plus the new
 *    `getConcurrencyData` endpoint.
 * 2. Raw `ConcurrencyData[]` records are then reshaped by three `useMemo` hooks
 *    (`providerKeys`, `modelKeys`, and the two timeline builders) into the
 *    chart-ready data structures consumed by Recharts.
 * 3. Two new `<Card>` elements ("Concurrency by Provider" and "Concurrency by
 *    Model") are inserted into the existing responsive grid layout between the
 *    "Requests over Time" card and the "Token Usage" card.
 */
export const UsageTab: React.FC<UsageTabProps> = ({
  timeRange,
  onTimeRangeChange,
  customDateRange,
  onCustomDateRangeChange,
}) => {
  // ---------------------------------------------------------------------------
  // State -- pre-existing usage data
  // ---------------------------------------------------------------------------
  const [data, setData] = useState<UsageData[]>([]);
  const [modelData, setModelData] = useState<PieChartDataPoint[]>([]);
  const [providerData, setProviderData] = useState<PieChartDataPoint[]>([]);
  const [keyData, setKeyData] = useState<PieChartDataPoint[]>([]);

  // ---------------------------------------------------------------------------
  // State -- concurrency data (new in this PR)
  // ---------------------------------------------------------------------------
  /**
   * Raw concurrency records fetched from the management API.
   * Separate arrays for provider and model groupings to avoid Cartesian explosion.
   * Each record is a (provider, count, timestamp) or (model, count, timestamp) tuple.
   */
  const [concurrencyByProvider, setConcurrencyByProvider] = useState<ConcurrencyData[]>([]);
  const [concurrencyByModel, setConcurrencyByModel] = useState<ConcurrencyData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------
  /**
   * Fetches all dashboard data whenever the selected time range changes.
   *
   * The summary request owns all completed-usage charts and optional breakdowns.
   * Concurrency remains on its separate endpoint because it represents in-flight
   * requests rather than completed usage records.
   *
   * **Concurrency fetch (`getConcurrencyData`):** hits the
   * `GET /v0/management/concurrency?timeRange=<range>` endpoint and returns an
   * array of `ConcurrencyData` records. On failure the API helper returns `[]`,
   * so the concurrency cards gracefully show "No concurrency data available".
   *
   * There is **no polling interval** -- data is fetched once per `timeRange`
   * change. If real-time updates are needed in the future, a polling or
   * WebSocket strategy should be added here.
   */
  useEffect(() => {
    let cancelled = false;
    let startDate: string | undefined;
    let endDate: string | undefined;

    if (timeRange === 'custom' && customDateRange) {
      startDate = customDateRange.start.toISOString();
      endDate = customDateRange.end.toISOString();
    } else if (timeRange === 'custom') {
      return;
    } else {
      // Calculate date range for non-custom time ranges
      const now = new Date();
      const rangeStart = new Date(now);

      switch (timeRange) {
        case 'hour':
          rangeStart.setHours(rangeStart.getHours() - 1);
          break;
        case 'day':
          rangeStart.setHours(rangeStart.getHours() - 24);
          break;
        case 'week':
          rangeStart.setDate(rangeStart.getDate() - 7);
          break;
        case 'month':
          rangeStart.setDate(rangeStart.getDate() - 30);
          break;
      }

      startDate = rangeStart.toISOString();
      endDate = now.toISOString();
    }

    setLoading(true);
    setError(false);
    const summaryPromise = api
      .getUsageSummary(
        timeRange,
        true,
        startDate,
        endDate,
        ['provider', 'modelAlias', 'apiKey'] satisfies UsageSummaryBreakdown[],
        10,
        ['directModels', 'probe']
      )
      .then((summary) => {
        if (cancelled) return;
        if (!summary) {
          setError(true);
          return;
        }
        setData(
          summary.series.map((point) => ({
            timestamp: String(point.bucketStartMs),
            requests: point.requests,
            tokens: point.tokens,
            inputTokens: point.inputTokens,
            outputTokens: point.outputTokens,
            cachedTokens: point.cachedTokens,
            cacheWriteTokens: point.cacheWriteTokens,
          }))
        );
        setModelData(
          (summary.grouped?.modelAlias?.items ?? [])
            .filter((item) => !item.name.startsWith('direct/'))
            .map((item) => ({ name: item.name, requests: item.requests, tokens: item.totalTokens }))
        );
        setProviderData(
          (summary.grouped?.provider?.items ?? []).map((item) => ({
            name: item.name,
            requests: item.requests,
            tokens: item.totalTokens,
          }))
        );
        setKeyData(
          (summary.grouped?.apiKey?.items ?? [])
            .filter((item) => item.name !== 'probe')
            .map((item) => ({ name: item.name, requests: item.requests, tokens: item.totalTokens }))
        );
      });
    const providerPromise = api
      .getConcurrencyData(timeRange, 'timeline', 'provider', startDate, endDate)
      .then((result) => {
        if (!cancelled) setConcurrencyByProvider(result);
      });
    const modelPromise = api
      .getConcurrencyData(timeRange, 'timeline', 'model', startDate, endDate)
      .then((result) => {
        if (!cancelled) setConcurrencyByModel(result);
      });
    Promise.allSettled([summaryPromise, providerPromise, modelPromise]).then(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [timeRange, customDateRange]);

  // ---------------------------------------------------------------------------
  // Shared chart palette
  // ---------------------------------------------------------------------------
  /**
   * Ordered color palette shared across all pie charts and the concurrency
   * stacked charts. Colors cycle via `COLORS[index % COLORS.length]` so the
   * palette gracefully wraps when there are more series than colors.
   */
  const COLORS = [
    '#8b5cf6',
    '#06b6d4',
    '#10b981',
    '#f59e0b',
    '#ef4444',
    '#6366f1',
    '#ec4899',
    '#f97316',
  ];

  // ---------------------------------------------------------------------------
  // Concurrency data derivations (new in this PR)
  // ---------------------------------------------------------------------------

  /**
   * Unique provider names extracted from the raw concurrency data.
   *
   * Used as the set of data-key series for the "Concurrency by Provider"
   * stacked area chart. The order of the returned array determines the
   * stacking order (bottom to top) in the chart.
   *
   * Records with a falsy `provider` field are bucketed under `'unknown'`.
   */
  const providerKeys = useMemo(() => {
    const providers = new Set<string>();
    for (const item of concurrencyByProvider) {
      providers.add(item.provider || 'unknown');
    }
    return Array.from(providers);
  }, [concurrencyByProvider]);

  /**
   * Top-8 model names ranked by total concurrent-request count across all
   * timestamps.
   *
   * The "Concurrency by Model" bar chart is limited to eight series to keep
   * the legend readable and the color palette distinct. Models outside the
   * top 8 are **excluded** from the chart entirely (they are not rolled up
   * into an "Other" bucket -- a future enhancement could add that).
   *
   * Sorting is descending by aggregate `count` so the highest-traffic models
   * appear first in the legend and dominate the bottom of the stacked bars.
   */
  const modelKeys = useMemo(() => {
    const totals = new Map<string, number>();
    for (const item of concurrencyByModel) {
      const model = item.model || 'unknown';
      totals.set(model, (totals.get(model) || 0) + item.count);
    }
    return Array.from(totals.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([model]) => model);
  }, [concurrencyByModel]);

  /**
   * Pivots flat `ConcurrencyData[]` into a timeline array suitable for
   * Recharts' `<AreaChart>`, grouped by **provider**.
   *
   * Each element in the returned array represents a single timestamp and looks
   * like:
   * ```ts
   * {
   *   timestamp: 1700000000000,       // raw epoch ms (used for sorting)
   *   label: "14:30",                 // human-readable x-axis tick label
   *   openai: 12,                     // concurrent requests for this provider
   *   anthropic: 7,                   // ...etc
   * }
   * ```
   *
   * Multiple raw records that share the same `timestamp` **and** `provider`
   * are summed together (the `+= item.count` accumulation). This handles the
   * case where the backend returns per-model granularity but the chart only
   * cares about the provider dimension.
   *
   * The resulting array is sorted chronologically so the area chart renders
   * left-to-right in time order.
   */
  const concurrencyByProviderTimeline = useMemo(() => {
    if (!concurrencyByProvider.length) return [] as Array<Record<string, number | string>>;

    const grouped = new Map<number, Record<string, number | string>>();
    for (const item of concurrencyByProvider) {
      const ts = item.timestamp;
      const provider = item.provider || 'unknown';
      if (!grouped.has(ts)) {
        grouped.set(ts, {
          timestamp: ts,
          label: new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      }
      const entry = grouped.get(ts)!;
      entry[provider] = ((entry[provider] as number) || 0) + item.count;
    }

    return Array.from(grouped.values()).sort(
      (a, b) => (a.timestamp as number) - (b.timestamp as number)
    );
  }, [concurrencyByProvider]);

  /**
   * Pivots flat `ConcurrencyData[]` into a timeline array suitable for
   * Recharts' `<BarChart>`, grouped by **model** (top 8 only).
   *
   * This is structurally identical to {@link concurrencyByProviderTimeline}
   * except:
   *   - The grouping key is `item.model` instead of `item.provider`.
   *   - Records whose model is **not** in the top-8 `modelKeys` set are
   *     skipped entirely (`if (!allowedModels.has(model)) continue`).
   *   - The dependency array includes `modelKeys` so that the memo
   *     recomputes whenever the top-8 ranking changes.
   *
   * The output shape per element is:
   * ```ts
   * { timestamp: number; label: string; [modelName: string]: number }
   * ```
   */
  const concurrencyByModelTimeline = useMemo(() => {
    if (!concurrencyByModel.length || !modelKeys.length)
      return [] as Array<Record<string, number | string>>;

    const allowedModels = new Set(modelKeys);
    const grouped = new Map<number, Record<string, number | string>>();
    for (const item of concurrencyByModel) {
      const model = item.model || 'unknown';
      if (!allowedModels.has(model)) continue;
      const ts = item.timestamp;

      if (!grouped.has(ts)) {
        grouped.set(ts, {
          timestamp: ts,
          label: new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      }
      const entry = grouped.get(ts)!;
      entry[model] = ((entry[model] as number) || 0) + item.count;
    }

    return Array.from(grouped.values()).sort(
      (a, b) => (a.timestamp as number) - (b.timestamp as number)
    );
  }, [concurrencyByModel, modelKeys]);

  // ---------------------------------------------------------------------------
  // Chart toggle card component (replaces renderPieChart)
  // ---------------------------------------------------------------------------

  const ChartToggleCard: React.FC<{
    title: string;
    dataKey: 'requests' | 'tokens';
    data: PieChartDataPoint[];
    className?: string;
  }> = ({ title, dataKey, data, className }) => {
    const [chartType, setChartType] = useState<'pie' | 'bar'>('pie');

    const CustomTooltip = ({ active, payload }: any) => {
      if (active && payload && payload.length) {
        const value = payload[0].value;
        const name = payload[0].payload?.name || payload[0].name;
        const formattedValue = dataKey === 'requests' ? formatNumber(value) : formatTokens(value);
        const total = sortedData.reduce(
          (sum, d) => sum + (d[dataKey as keyof PieChartDataPoint] as number),
          0
        );
        const percent = total > 0 ? ((value / total) * 100).toFixed(1) : 0;
        return (
          <div
            style={{
              backgroundColor: 'rgba(0, 0, 0, 0.85)',
              padding: '8px 12px',
              borderRadius: '4px',
              border: '1px solid var(--color-border)',
            }}
          >
            <p style={{ margin: 0, color: '#ffffff', fontSize: '14px' }}>
              <strong>{name}</strong>
            </p>
            <p style={{ margin: '4px 0 0 0', color: '#ffffff', fontSize: '13px' }}>
              {dataKey === 'requests' ? 'Requests' : 'Tokens'}: {formattedValue}
            </p>
            <p style={{ margin: '2px 0 0 0', color: '#ffffff', fontSize: '13px' }}>({percent}%)</p>
          </div>
        );
      }
      return null;
    };

    const sortedData = [...data].sort((a, b) => (b[dataKey] as number) - (a[dataKey] as number));

    const toggleBtnStyle = (active: boolean): React.CSSProperties => ({
      padding: '4px 6px',
      borderRadius: '4px',
      border: '1px solid var(--color-border)',
      backgroundColor: active ? 'var(--color-bg-hover)' : 'transparent',
      color: active ? 'var(--color-text)' : 'var(--color-text-muted)',
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      transition: 'all 0.15s',
    });

    const extra = (
      <div style={{ display: 'inline-flex', gap: '4px' }}>
        <button style={toggleBtnStyle(chartType === 'pie')} onClick={() => setChartType('pie')}>
          <PieChartIcon size={14} />
        </button>
        <button style={toggleBtnStyle(chartType === 'bar')} onClick={() => setChartType('bar')}>
          <BarChart3 size={14} />
        </button>
      </div>
    );

    return (
      <Card className={className ?? 'min-w-0'} title={title} extra={extra}>
        <div style={{ height: 300, marginTop: '12px' }}>
          {loading && data.length === 0 ? (
            <Skeleton height={260} className="w-full" />
          ) : chartType === 'pie' ? (
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={sortedData}
                  cx="50%"
                  cy="30%"
                  labelLine={false}
                  outerRadius={50}
                  fill="#8884d8"
                  dataKey={dataKey}
                  nameKey="name"
                >
                  {sortedData.map((_entry, index) => (
                    <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                  ))}
                </Pie>
                <Legend
                  align="left"
                  formatter={(value: string) => {
                    const item = sortedData.find((d) => d.name === value);
                    if (!item) return value;
                    const itemValue = item[dataKey] as number;
                    const total = sortedData.reduce((sum, d) => sum + (d[dataKey] as number), 0);
                    const percent = total > 0 ? ((itemValue / total) * 100).toFixed(0) : 0;
                    return `${value} (${percent}%)`;
                  }}
                />
                <Tooltip content={<CustomTooltip />} />
              </PieChart>
            </ResponsiveContainer>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={sortedData}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-glass)" />
                <XAxis
                  dataKey="name"
                  stroke="var(--color-text-secondary)"
                  angle={-35}
                  textAnchor="end"
                  height={60}
                  tick={{ fontSize: 11 }}
                />
                <YAxis
                  stroke="var(--color-text-secondary)"
                  tickFormatter={(v) =>
                    dataKey === 'requests' ? formatNumber(v) : formatTokens(v)
                  }
                />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey={dataKey} radius={[4, 4, 0, 0]} activeBar={false}>
                  {sortedData.map((_entry, index) => (
                    <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>
    );
  };

  return (
    <div className="app-tab p-6 transition-all duration-300">
      <div className="app-tab-intro mb-8">
        <h2 className="font-heading text-text m-0 mb-2 text-3xl font-bold">Usage Analytics</h2>
        <p className="text-text-secondary m-0 text-[15px]">
          Token usage and request statistics over time.
        </p>
      </div>

      <div className="mb-4">
        <TimeRangeSelector
          value={timeRange}
          onChange={(r) => onTimeRangeChange(r as TimeRange)}
          customRange={customDateRange}
          onCustomRangeChange={onCustomDateRangeChange}
        />
        {loading && data.length > 0 && (
          <span
            className="text-text-secondary ml-3 inline-flex items-center gap-1 text-xs"
            role="status"
          >
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            Updating analytics…
          </span>
        )}
        {error && (
          <span className="ml-3 text-xs text-red-400" role="alert">
            Unable to load usage analytics.
          </span>
        )}
      </div>

      {/* All Charts in 4-Column Grid */}
      <div className="app-usage-grid grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {/* Time Series - Requests */}
        <Card className="min-w-0" title="Requests over Time">
          <div style={{ height: 300, marginTop: '12px' }}>
            {loading && data.length === 0 ? (
              <Skeleton height={280} className="w-full" />
            ) : error && data.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-red-400">
                Unable to load usage data.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-glass)" />
                  <XAxis
                    dataKey="timestamp"
                    stroke="var(--color-text-secondary)"
                    tickFormatter={(v) => formatTimeLabel(String(v))}
                  />
                  <YAxis stroke="var(--color-text-secondary)" tickFormatter={formatNumber} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--color-bg-card)',
                      borderColor: 'var(--color-border)',
                      color: 'var(--color-text)',
                    }}
                    labelFormatter={(label) => formatDateTimeLabel(String(label))}
                    formatter={(value) => formatNumber(value as number)}
                  />
                  <Area
                    type="monotone"
                    dataKey="requests"
                    stroke="var(--color-primary)"
                    fill="var(--color-glow)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>

        {/* ------------------------------------------------------------------ */}
        {/* Concurrency Cards (new in this PR)                                 */}
        {/*                                                                    */}
        {/* These two cards are placed immediately after "Requests over Time"   */}
        {/* so that concurrency metrics sit next to the request volume chart,   */}
        {/* giving operators a side-by-side view of "how many requests" vs.     */}
        {/* "how many were in-flight simultaneously".                           */}
        {/*                                                                    */}
        {/* Both cards share the same empty-state pattern: when the timeline    */}
        {/* array is empty (API returned no data or errored), a centered        */}
        {/* placeholder message is shown instead of an empty chart.             */}
        {/* ------------------------------------------------------------------ */}

        {/*
         * Concurrency by Provider -- Stacked Area Chart
         *
         * Visualizes concurrent in-flight requests over time, broken down by
         * LLM provider (e.g. "openai", "anthropic"). Each provider gets its
         * own colored area, and all areas share `stackId="providers"` so they
         * stack on top of each other, making the total height at any x-tick
         * equal to the aggregate concurrency across all providers.
         *
         * The x-axis uses the pre-formatted `label` field ("HH:MM") rather
         * than raw timestamps to keep tick labels compact.
         */}
        <Card className="min-w-0" title="Concurrency by Provider">
          <div style={{ height: 300, marginTop: '12px' }}>
            {loading && concurrencyByProviderTimeline.length === 0 ? (
              <Skeleton height={280} className="w-full" />
            ) : concurrencyByProviderTimeline.length === 0 ? (
              <div className="text-text-secondary flex h-full items-center justify-center text-sm">
                No concurrency data available
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={concurrencyByProviderTimeline}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-glass)" />
                  <XAxis dataKey="label" stroke="var(--color-text-secondary)" />
                  <YAxis
                    stroke="var(--color-text-secondary)"
                    tick={{ fill: 'var(--color-text-secondary)', fontSize: 11 }}
                  />
                  <Tooltip
                    formatter={(value) => formatNumber(Number(value || 0), 0)}
                    contentStyle={{
                      background: 'var(--color-bg-card)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                    }}
                  />
                  <Legend align="left" />
                  {providerKeys.map((provider, index) => (
                    <Area
                      key={provider}
                      type="monotone"
                      dataKey={provider}
                      stackId="providers"
                      stroke={COLORS[index % COLORS.length]}
                      fill={COLORS[index % COLORS.length]}
                      fillOpacity={0.45}
                    />
                  ))}
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>

        {/*
         * Concurrency by Model -- Stacked Bar Chart
         *
         * Visualizes concurrent in-flight requests over time, broken down by
         * model name (limited to the top 8 by total request count -- see
         * `modelKeys`). A bar chart is used (instead of an area chart) to
         * make it easier to read discrete per-timestamp values when many
         * models are present.
         *
         * Bars share `stackId="models"` so they stack vertically, with the
         * highest-traffic model at the bottom of the stack (matching the
         * sort order from `modelKeys`).
         */}
        <Card className="min-w-0" title="Concurrency by Model">
          <div style={{ height: 300, marginTop: '12px' }}>
            {loading && concurrencyByModelTimeline.length === 0 ? (
              <Skeleton height={280} className="w-full" />
            ) : concurrencyByModelTimeline.length === 0 ? (
              <div className="text-text-secondary flex h-full items-center justify-center text-sm">
                No concurrency data available
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={concurrencyByModelTimeline}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-glass)" />
                  <XAxis dataKey="label" stroke="var(--color-text-secondary)" />
                  <YAxis
                    stroke="var(--color-text-secondary)"
                    tick={{ fill: 'var(--color-text-secondary)', fontSize: 11 }}
                  />
                  <Tooltip
                    formatter={(value) => formatNumber(Number(value || 0), 0)}
                    contentStyle={{
                      background: 'var(--color-bg-card)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                    }}
                  />
                  <Legend align="left" />
                  {modelKeys.map((model, index) => (
                    <Bar
                      key={model}
                      dataKey={model}
                      stackId="models"
                      fill={COLORS[index % COLORS.length]}
                    />
                  ))}
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>

        {/* Time Series - Tokens */}
        <Card className="min-w-0" title="Token Usage">
          <div style={{ height: 300, marginTop: '12px' }}>
            {loading && data.length === 0 ? (
              <Skeleton height={280} className="w-full" />
            ) : error && data.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-red-400">
                Unable to load token data.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-glass)" />
                  <XAxis
                    dataKey="timestamp"
                    stroke="var(--color-text-secondary)"
                    tickFormatter={(v) => formatTimeLabel(String(v))}
                  />
                  <YAxis stroke="var(--color-text-secondary)" tickFormatter={formatTokens} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--color-bg-card)',
                      borderColor: 'var(--color-border)',
                      color: 'var(--color-text)',
                    }}
                    labelFormatter={(label) => formatDateTimeLabel(String(label))}
                    formatter={(value) => formatTokens(value as number)}
                  />
                  <Legend />
                  <Area
                    type="monotone"
                    dataKey="tokens"
                    name="Total Tokens"
                    stroke="var(--color-primary)"
                    fill="var(--color-glow)"
                    fillOpacity={0.1}
                  />
                  <Area
                    type="monotone"
                    dataKey="inputTokens"
                    name="Input"
                    stroke="#82ca9d"
                    fill="#82ca9d"
                    fillOpacity={0.3}
                  />
                  <Area
                    type="monotone"
                    dataKey="outputTokens"
                    name="Output"
                    stroke="#ffc658"
                    fill="#ffc658"
                    fillOpacity={0.3}
                  />
                  <Area
                    type="monotone"
                    dataKey="cachedTokens"
                    name="Cached"
                    stroke="#ff7300"
                    fill="#ff7300"
                    fillOpacity={0.3}
                  />
                  <Area
                    type="monotone"
                    dataKey="cacheWriteTokens"
                    name="Cache Write"
                    stroke="#a855f7"
                    fill="#a855f7"
                    fillOpacity={0.3}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>

        <ChartToggleCard
          title="Usage by Model Alias (Requests)"
          dataKey="requests"
          data={modelData}
        />
        <ChartToggleCard title="Usage by Model Alias (Tokens)" dataKey="tokens" data={modelData} />
        <ChartToggleCard
          title="Usage by Provider (Requests)"
          dataKey="requests"
          data={providerData}
        />
        <ChartToggleCard title="Usage by Provider (Tokens)" dataKey="tokens" data={providerData} />
        <ChartToggleCard title="Usage by API Key (Requests)" dataKey="requests" data={keyData} />
        <ChartToggleCard title="Usage by API Key (Tokens)" dataKey="tokens" data={keyData} />
      </div>
    </div>
  );
};
