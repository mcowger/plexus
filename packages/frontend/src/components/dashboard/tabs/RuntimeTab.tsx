import { useEffect, useState } from 'react';

import { fetchWithAuth } from '../../../lib/api/core';

interface RuntimeWindow {
  startedAt: number;
  delayMs: Record<'p50' | 'p95' | 'p99' | 'max', number>;
  stages: { stage: string; count: number; ms: number; maxMs: number; bytes: number }[];
}

const labels: Record<string, string> = {
  json_parse: 'Parse request JSON',
  request_transform: 'Transform request',
  request_serialize: 'Serialize request',
  error_read: 'Read provider error',
  error_process: 'Process provider error',
  probe_wait: 'Stream probe (total)',
  probe_parse: 'Stream probe (parsing)',
  reconstruction: 'Reconstruct response',
  debug_serialize: 'Serialize debug log',
  debug_insert: 'Write debug log',
  error_serialize: 'Serialize error',
  error_insert: 'Write error',
};
const tableStyle =
  'w-full whitespace-nowrap text-right text-sm tabular-nums [&_th]:font-medium [&_th]:text-text-secondary [&_td]:py-2 [&_th]:py-2 [&_tr]:border-b [&_tr]:border-border [&_td]:px-2 [&_th]:px-2';
const duration = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function RuntimeTab() {
  const [windows, setWindows] = useState<RuntimeWindow[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const res = await fetchWithAuth('/v0/management/metrics/runtime', {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(res.statusText);
        const data: RuntimeWindow[] = await res.json();
        setWindows(data);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 10000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  const current = windows[0];
  const active = selected === null ? current : windows.find((w) => w.startedAt === selected);
  return (
    <div className="text-text min-w-0 space-y-5 px-[var(--page-gutter)] py-5">
      {failed && (
        <p role="alert" className="text-danger">
          Can't refresh runtime metrics. Retrying in 10 seconds.
        </p>
      )}
      {!current && !failed && <p role="status">Loading runtime metrics…</p>}
      {current && (
        <>
          <section>
            <h2 className="font-heading font-semibold">Event loop delay (ms)</h2>
            <p className="text-text-secondary my-1 text-sm">
              Select a minute to inspect its stages. Plexus keeps 60 completed minutes in memory.
              Restarting clears history.
            </p>
            <div className="max-h-56 overflow-auto">
              <table className={tableStyle} aria-label="Event loop delay in milliseconds">
                <thead className="bg-bg-surface sticky top-0">
                  <tr>
                    <th className="text-left">Start (local)</th>
                    <th>p50</th>
                    <th>p95</th>
                    <th>p99</th>
                    <th>Max</th>
                  </tr>
                </thead>
                <tbody>
                  {windows.map((w) => (
                    <tr key={w.startedAt} className={active === w ? 'bg-primary/10' : ''}>
                      <td className="text-left">
                        <button
                          type="button"
                          aria-pressed={active === w}
                          className="text-primary cursor-pointer hover:underline focus-visible:outline-2"
                          onClick={() => setSelected(w === current ? null : w.startedAt)}
                        >
                          {w === current ? 'Live · ' : ''}
                          {new Date(w.startedAt).toLocaleTimeString()}
                        </button>
                      </td>
                      <td>{duration.format(w.delayMs.p50)}</td>
                      <td>{duration.format(w.delayMs.p95)}</td>
                      <td>{duration.format(w.delayMs.p99)}</td>
                      <td className={w.delayMs.max >= 100 ? 'text-warning font-semibold' : ''}>
                        {w.delayMs.max >= 100 ? 'High · ' : ''}
                        {duration.format(w.delayMs.max)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-text-secondary mt-2 text-xs">
              Sampled every 10 ms. High indicates at least 100 ms. Live values refresh every 10
              seconds.
            </p>
          </section>
          {!active ? (
            <p>This minute is no longer available. Select another minute above.</p>
          ) : (
            <section>
              <h2 className="font-heading font-semibold">
                Processing stages ·{' '}
                {active === current ? 'Live' : new Date(active.startedAt).toLocaleTimeString()}
              </h2>
              <p className="text-text-secondary my-1 text-sm">
                Elapsed time includes waits for provider reads and database writes. Stream probe
                totals include parsing.
              </p>
              {!active.stages.some((s) => s.count) && (
                <p className="my-2 text-sm">No measured operations this minute.</p>
              )}
              <div className="overflow-x-auto">
                <table className={tableStyle} aria-label="Processing stages">
                  <thead>
                    <tr>
                      <th className="text-left">Stage</th>
                      <th>Operations</th>
                      <th>Avg (ms)</th>
                      <th>Max (ms)</th>
                      <th>Total (ms)</th>
                      <th>Bytes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.stages.map((s) => (
                      <tr key={s.stage}>
                        <td className="text-left">{labels[s.stage] ?? s.stage}</td>
                        <td>{s.count.toLocaleString()}</td>
                        <td>{s.count ? duration.format(s.ms / s.count) : '—'}</td>
                        <td>{s.count ? duration.format(s.maxMs) : '—'}</td>
                        <td>{s.count ? duration.format(s.ms) : '—'}</td>
                        <td>{s.bytes ? s.bytes.toLocaleString() : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
