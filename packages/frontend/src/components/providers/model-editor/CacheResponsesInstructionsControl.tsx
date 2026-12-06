import {
  type AdapterEntry,
  CACHE_RESPONSES_INSTRUCTIONS_ADAPTER,
  getAdapterMode,
  KNOWN_ADAPTERS,
  setAdapterMode,
} from './adapter-utils';

export function CacheResponsesInstructionsControl({
  entries,
  onChange,
}: {
  entries: AdapterEntry[];
  onChange: (entries: AdapterEntry[]) => void;
}) {
  const adapter = KNOWN_ADAPTERS.find(
    (item) => item.value === CACHE_RESPONSES_INSTRUCTIONS_ADAPTER
  )!;
  const mode = getAdapterMode(entries, adapter.value);

  return (
    <div
      className="border-border-glass flex flex-col gap-1.5 border-b py-1.5 last:border-b-0"
      style={{ gridColumn: '1 / -1' }}
    >
      <div>
        <div className="font-body text-text text-[12px] font-medium">{adapter.label}</div>
        <div className="font-body text-text-secondary text-[11px]" style={{ lineHeight: 1.35 }}>
          {adapter.description}
        </div>
      </div>
      <select
        aria-label={adapter.label}
        className="font-body text-text bg-bg-glass border-border-glass focus:border-primary w-full rounded-sm border py-1 pr-2 pl-2 text-[12px] outline-none"
        value={mode === 'auto' ? '' : mode}
        onChange={(event) => {
          const value = event.target.value;
          if (value === 'on' || value === 'off') {
            onChange(setAdapterMode(entries, adapter.value, value));
          } else {
            onChange(setAdapterMode(entries, adapter.value, 'auto'));
          }
        }}
      >
        <option value="">Auto</option>
        <option value="on">Enabled</option>
        <option value="off">Disabled</option>
      </select>
    </div>
  );
}
