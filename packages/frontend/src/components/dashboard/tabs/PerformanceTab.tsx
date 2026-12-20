import { BarChart3, Gauge, TimerReset, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, Tooltip, XAxis, YAxis } from 'recharts';

import { useToast } from '../../../contexts/ToastContext';
import { api, type ProviderPerformanceData } from '../../../lib/api';
import { formatMs, formatNumber } from '../../../lib/format';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';

const BAR_COLORS = [
  '#c26134',
  '#8f7aea',
  '#c08752',
  '#332f5d',
  '#cc6531',
  '#7e68e0',
  '#a8774e',
  '#5c549d',
];

type ChartMetric = 'avg_tokens_per_sec' | 'avg_ttft_ms';

const PerformanceBarChart = ({
  data,
  metric,
  reverse = false,
}: {
  data: ProviderPerformanceData[];
  metric: ChartMetric;
  reverse?: boolean;
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  const chartData = (reverse ? [...data] : data).map((row) => ({
    ...row,
    label: row.target_model ? `${row.provider}/${row.target_model}` : row.provider,
  }));
  const metricLabel = metric === 'avg_tokens_per_sec' ? 'Avg throughput' : 'Avg TTFT';

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      setSize({
        width: Math.max(0, Math.floor(rect.width)),
        height: Math.max(0, Math.floor(rect.height)),
      });
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);

    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="h-full w-full min-w-0">
      {chartData.length === 0 ? (
        <div className="text-text-secondary flex h-full w-full min-w-0 items-center justify-center text-sm">
          No performance data for this model yet.
        </div>
      ) : size.width > 10 && size.height > 10 ? (
        <BarChart
          width={size.width}
          height={size.height}
          data={chartData}
          layout="vertical"
          margin={{ top: 0, right: 8, left: 0, bottom: 0 }}
        >
          <CartesianGrid
            strokeDasharray="3 3"
            stroke="var(--color-border-glass)"
            horizontal={false}
          />
          <XAxis
            type="number"
            stroke="var(--color-text-secondary)"
            tickFormatter={(value) =>
              metric === 'avg_tokens_per_sec'
                ? formatNumber(value as number)
                : formatMs(value as number)
            }
          />
          <YAxis type="category" dataKey="label" stroke="var(--color-text-secondary)" width={80} />
          <Tooltip
            contentStyle={{
              backgroundColor: 'var(--color-bg-card)',
              borderColor: 'var(--color-border)',
              borderRadius: '8px',
              color: 'var(--color-text)',
            }}
            labelStyle={{ color: 'var(--color-text)', fontWeight: 600 }}
            itemStyle={{ color: 'var(--color-text)' }}
            cursor={{ fill: 'var(--color-bg-hover)' }}
            formatter={(value) => {
              const numericValue = Number(value ?? 0);
              return [
                metric === 'avg_tokens_per_sec'
                  ? `${formatNumber(numericValue, 1)} tok/s`
                  : formatMs(numericValue),
                metricLabel,
              ];
            }}
            labelFormatter={(label, payload) => {
              const row = payload?.[0]?.payload;
              if (row?.target_model) {
                return row.target_model;
              }
              return label;
            }}
          />
          <Bar dataKey={metric} radius={[0, 6, 6, 0]}>
            {chartData.map((_, index) => (
              <Cell key={`cell-${index}`} fill={BAR_COLORS[index % BAR_COLORS.length]} />
            ))}
          </Bar>
        </BarChart>
      ) : null}
    </div>
  );
};

export const PerformanceTab = () => {
  const toast = useToast();
  const [rows, setRows] = useState<ProviderPerformanceData[]>([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [loading, setLoading] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadPerformance = async () => {
    setLoading(true);
    const data = await api.getProviderPerformance();
    setRows(data);
    setLoading(false);
  };

  const clearPerformance = async () => {
    if (!selectedModel) return;
    const ok = await toast.confirm({
      title: 'Clear performance data?',
      message: `Are you sure you want to clear all performance data for "${selectedModel}"?`,
      confirmLabel: 'Clear',
      variant: 'danger',
    });
    if (!ok) return;

    setClearing(true);
    const success = await api.clearProviderPerformance(selectedModel);
    if (success) {
      await loadPerformance();
    }
    setClearing(false);
  };

  useEffect(() => {
    void loadPerformance();
  }, []);

  const models = useMemo(() => {
    const unique = Array.from(new Set(rows.map((r) => r.model).filter(Boolean)));
    unique.sort((a, b) => a.localeCompare(b));
    return unique;
  }, [rows]);

  useEffect(() => {
    if (!selectedModel && models.length > 0) {
      setSelectedModel(models[0]);
    }
  }, [models, selectedModel]);

  const selectedRows = useMemo(() => {
    if (!selectedModel) return [];
    return rows.filter((r) => r.model === selectedModel);
  }, [rows, selectedModel]);

  const fastestByTokens = useMemo(
    () => [...selectedRows].sort((a, b) => b.avg_tokens_per_sec - a.avg_tokens_per_sec).slice(0, 8),
    [selectedRows]
  );

  const fastestByTtft = useMemo(
    () => [...selectedRows].sort((a, b) => a.avg_ttft_ms - b.avg_ttft_ms).slice(0, 8),
    [selectedRows]
  );

  const totalSamples = useMemo(
    () => selectedRows.reduce((acc, row) => acc + (row.sample_count || 0), 0),
    [selectedRows]
  );

  return (
    <div className="app-tab p-6 transition-all duration-300">
      <div className="app-tab-intro mb-8">
        <h2 className="font-heading text-text m-0 mb-2 text-3xl font-bold">Performance</h2>
        <p className="text-text-secondary m-0 text-[15px]">
          Compare provider speed for a given model by throughput and time-to-first-token.
        </p>
      </div>

      <Card className="app-flat mb-4" title="Filters & Summary">
        <div className="flex flex-wrap items-center gap-3">
          <select
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            className="bg-bg-glass text-text border-border-glass min-w-60 rounded-md border px-3 py-2 text-sm"
          >
            {models.length === 0 ? (
              <option value="">No models available</option>
            ) : (
              models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))
            )}
          </select>

          <Button size="sm" variant="secondary" onClick={loadPerformance} isLoading={loading}>
            Refresh
          </Button>

          <Button
            size="sm"
            variant="danger"
            onClick={clearPerformance}
            isLoading={clearing}
            disabled={!selectedModel || selectedRows.length === 0}
          >
            <Trash2 size={14} className="mr-1" />
            Clear
          </Button>

          <div className="text-text-secondary text-sm">
            Providers: <span className="text-text font-medium">{selectedRows.length}</span>
          </div>
          <div className="text-text-secondary text-sm">
            Samples: <span className="text-text font-medium">{formatNumber(totalSamples, 0)}</span>
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card
          className="min-w-0"
          title="Fastest Providers (tok/s)"
          extra={<Gauge size={16} className="text-primary" />}
        >
          <div style={{ height: 280 }}>
            <PerformanceBarChart data={fastestByTokens} metric="avg_tokens_per_sec" reverse />
          </div>
          <div className="mt-4 space-y-2">
            {fastestByTokens.slice(0, 5).map((row, index) => {
              const label = row.target_model ? `${row.provider}/${row.target_model}` : row.provider;
              return (
                <div key={label} className="flex items-center justify-between text-sm">
                  <span className="text-text-secondary">
                    {String(index + 1).padStart(2, '0')}. {label}
                  </span>
                  <span className="text-text font-medium">
                    {formatNumber(row.avg_tokens_per_sec, 1)} tok/s
                  </span>
                </div>
              );
            })}
          </div>
        </Card>

        <Card
          className="min-w-0"
          title="Fastest First Token (TTFT)"
          extra={<TimerReset size={16} className="text-primary" />}
        >
          <div style={{ height: 280 }}>
            <PerformanceBarChart data={fastestByTtft} metric="avg_ttft_ms" reverse />
          </div>
          <div className="mt-4 space-y-2">
            {fastestByTtft.slice(0, 5).map((row, index) => {
              const label = row.target_model ? `${row.provider}/${row.target_model}` : row.provider;
              return (
                <div key={label} className="flex items-center justify-between text-sm">
                  <span className="text-text-secondary">
                    {String(index + 1).padStart(2, '0')}. {label}
                  </span>
                  <span className="text-text font-medium">{formatMs(row.avg_ttft_ms)}</span>
                </div>
              );
            })}
          </div>
        </Card>

        <Card
          className="min-w-0"
          title="Selected Model"
          extra={<BarChart3 size={16} className="text-primary" />}
        >
          <div className="space-y-3 text-sm">
            <div className="text-text-secondary">Model</div>
            <div className="text-text font-medium break-all">{selectedModel || '—'}</div>

            <div className="border-border-glass text-text-secondary border-t pt-2">
              Top throughput provider
            </div>
            <div className="text-text font-medium">
              {fastestByTokens[0]
                ? `${fastestByTokens[0].target_model ? `${fastestByTokens[0].provider}/${fastestByTokens[0].target_model}` : fastestByTokens[0].provider} · ${formatNumber(fastestByTokens[0].avg_tokens_per_sec, 1)} tok/s`
                : '—'}
            </div>

            <div className="border-border-glass text-text-secondary border-t pt-2">
              Lowest TTFT provider
            </div>
            <div className="text-text font-medium">
              {fastestByTtft[0]
                ? `${fastestByTtft[0].target_model ? `${fastestByTtft[0].provider}/${fastestByTtft[0].target_model}` : fastestByTtft[0].provider} · ${formatMs(fastestByTtft[0].avg_ttft_ms)}`
                : '—'}
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
};
