import { useState } from 'react';

export const LOG_VIEW_STORAGE_KEY = 'plexus_logs_view';
const COST_DECIMALS_STORAGE_KEY = 'plexus_logs_cost_decimals';

/** Decimal places offered for rounding costs up. */
export const COST_ROUND_UP_DECIMALS = [2, 3, 4];

/** Toggleable columns and the values inside them. Status and model alias are always shown. */
export const LOG_VIEW_GROUPS = [
  {
    id: 'date',
    label: 'Date & time',
    items: [
      { id: 'date.time', label: 'Time' },
      { id: 'date.day', label: 'Date' },
    ],
  },
  { id: 'key', label: 'Key', items: [{ id: 'key.attribution', label: 'Attribution' }] },
  {
    id: 'api',
    label: 'API',
    items: [
      { id: 'api.stream', label: 'Streaming icon' },
      { id: 'api.translation', label: 'Translation icon' },
      { id: 'api.vision', label: 'Vision icons' },
    ],
  },
  {
    id: 'model',
    label: 'Model',
    locked: true,
    items: [
      { id: 'model.route', label: 'Provider and routed model' },
      { id: 'model.effort', label: 'Reasoning effort' },
      { id: 'model.tier', label: 'Service tier' },
      { id: 'model.visionModel', label: 'Vision fallthrough model' },
    ],
  },
  {
    id: 'tokens',
    label: 'Tokens',
    items: [
      { id: 'tokens.input', label: 'Input' },
      { id: 'tokens.cached', label: 'Cached' },
      { id: 'tokens.cacheWrite', label: 'Cache write' },
      { id: 'tokens.output', label: 'Output' },
      { id: 'tokens.reasoning', label: 'Reasoning' },
    ],
  },
  {
    id: 'cost',
    label: 'Cost',
    items: [
      { id: 'cost.total', label: 'Total' },
      { id: 'cost.input', label: 'Input cost' },
      { id: 'cost.output', label: 'Output cost' },
      { id: 'cost.cached', label: 'Cached cost' },
      { id: 'cost.cacheWrite', label: 'Cache write cost' },
      { id: 'cost.provider', label: 'Provider-reported cost', defaultHidden: true },
      { id: 'cost.energy', label: 'Energy (kWh)', defaultHidden: true },
    ],
  },
  {
    id: 'perf',
    label: 'Perf',
    items: [
      { id: 'perf.duration', label: 'Duration' },
      { id: 'perf.ttft', label: 'Time to first token' },
      { id: 'perf.tps', label: 'Tokens per second' },
      { id: 'perf.e2e', label: 'End-to-end throughput' },
    ],
  },
  {
    id: 'meta',
    label: 'Meta',
    items: [
      { id: 'meta.messages', label: 'Messages' },
      { id: 'meta.toolCalls', label: 'Tool calls' },
      { id: 'meta.toolsDefined', label: 'Tools defined' },
      { id: 'meta.finishReason', label: 'Finish reason' },
      { id: 'meta.toolNames', label: 'Tool names', defaultHidden: true },
    ],
  },
  {
    id: 'ids',
    label: 'Identifiers',
    headingOnly: true,
    items: [
      { id: 'ids.request', label: 'Request ID', defaultHidden: true },
      { id: 'ids.clientRequest', label: 'Client request ID', defaultHidden: true },
      { id: 'ids.session', label: 'Session ID', defaultHidden: true },
      { id: 'ids.agentSession', label: 'Sub-agent session ID', defaultHidden: true },
      { id: 'ids.sourceIp', label: 'Source IP', defaultHidden: true },
    ],
  },
  { id: 'delete', label: 'Delete button', items: [] },
] as const;

type LogViewGroup = (typeof LOG_VIEW_GROUPS)[number];
export type LogColumnId = Exclude<LogViewGroup, { locked: true } | { headingOnly: true }>['id'];
export type LogViewId = LogColumnId | LogViewGroup['items'][number]['id'];

const KNOWN_IDS = new Set<string>(
  LOG_VIEW_GROUPS.flatMap((group) => [
    ...('locked' in group || 'headingOnly' in group ? [] : [group.id]),
    ...group.items.map((item) => item.id),
  ])
);

export const DEFAULT_HIDDEN_LOG_ITEMS: ReadonlySet<LogViewId> = new Set(
  LOG_VIEW_GROUPS.flatMap((group) =>
    group.items.flatMap((item) => ('defaultHidden' in item ? [item.id] : []))
  )
);

/** IDs in exactly one of the two sets. Converts between hidden items and user toggles. */
const difference = (a: ReadonlySet<LogViewId>, b: ReadonlySet<LogViewId>) =>
  new Set([...[...a].filter((id) => !b.has(id)), ...[...b].filter((id) => !a.has(id))]);

/** Toggles that change the mobile cards. Their details popup always shows everything. */
export const MOBILE_LOG_ITEMS: ReadonlySet<LogViewId> = new Set<LogViewId>([
  'date',
  'date.time',
  'model.route',
  'model.effort',
  'cost',
  'cost.total',
  'perf',
  'perf.duration',
  'perf.tps',
  'perf.e2e',
]);

/** A value is shown only when neither it nor its column is hidden. */
export const showsLogItem = (hidden: ReadonlySet<LogViewId>, id: LogViewId): boolean =>
  !hidden.has(id) && !hidden.has(id.split('.')[0] as LogViewId);

/** The Identifiers column exists only while at least one of its values is shown. */
export const showsIdColumn = (hidden: ReadonlySet<LogViewId>): boolean =>
  LOG_VIEW_GROUPS.some(
    (group) => group.id === 'ids' && group.items.some((item) => showsLogItem(hidden, item.id))
  );

/** Storage holds the IDs the user toggled away from their default. */
export const parseHiddenLogItems = (stored: string | null): ReadonlySet<LogViewId> => {
  try {
    const parsed: unknown = JSON.parse(stored ?? '[]');
    if (!Array.isArray(parsed)) return DEFAULT_HIDDEN_LOG_ITEMS;
    const toggled = new Set(parsed.filter((id): id is LogViewId => KNOWN_IDS.has(id)));
    return difference(DEFAULT_HIDDEN_LOG_ITEMS, toggled);
  } catch {
    return DEFAULT_HIDDEN_LOG_ITEMS;
  }
};

export const parseCostDecimals = (stored: string | null): number | null =>
  COST_ROUND_UP_DECIMALS.find((decimals) => String(decimals) === stored) ?? null;

export interface LogViewPrefs {
  hidden: ReadonlySet<LogViewId>;
  costDecimals: number | null;
  setCostDecimals: (decimals: number | null) => void;
  isDefault: boolean;
  setVisible: (id: LogViewId, visible: boolean) => void;
  reset: () => void;
}

/** Only toggles are stored, so anything added later gets its own default. */
export const useLogViewPrefs = (): LogViewPrefs => {
  const [hidden, setHidden] = useState<ReadonlySet<LogViewId>>(() =>
    parseHiddenLogItems(localStorage.getItem(LOG_VIEW_STORAGE_KEY))
  );

  const [costDecimals, setStoredCostDecimals] = useState(() =>
    parseCostDecimals(localStorage.getItem(COST_DECIMALS_STORAGE_KEY))
  );

  const setCostDecimals = (decimals: number | null) => {
    localStorage.setItem(COST_DECIMALS_STORAGE_KEY, String(decimals));
    setStoredCostDecimals(decimals);
  };

  const save = (next: ReadonlySet<LogViewId>) => {
    const toggled = difference(DEFAULT_HIDDEN_LOG_ITEMS, next);
    localStorage.setItem(LOG_VIEW_STORAGE_KEY, JSON.stringify([...toggled]));
    setHidden(next);
  };

  return {
    hidden,
    costDecimals,
    setCostDecimals,
    isDefault: costDecimals === null && difference(DEFAULT_HIDDEN_LOG_ITEMS, hidden).size === 0,
    setVisible: (id: LogViewId, visible: boolean) => {
      const next = new Set(hidden);
      if (visible) next.delete(id);
      else next.add(id);
      save(next);
    },
    reset: () => {
      save(DEFAULT_HIDDEN_LOG_ITEMS);
      setCostDecimals(null);
    },
  };
};
