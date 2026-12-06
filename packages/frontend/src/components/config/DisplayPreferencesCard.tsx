import { Info } from 'lucide-react';

import { SUPPORTED_CURRENCIES } from '../../lib/currency';
import { useCurrency } from '../../lib/CurrencyContext';
import { Card } from '../ui/Card';
import { Select } from '../ui/Select';

const currencyOptions = SUPPORTED_CURRENCIES.map(({ code, label, symbol }) => ({
  value: code,
  label: `${label} (${code}) — ${symbol}`,
}));

export function DisplayPreferencesCard() {
  const { currency, setCurrency, ratesAvailable } = useCurrency();

  return (
    <Card title="Display Preferences">
      <div className="flex w-64 max-w-full flex-col gap-2">
        <Select
          id="displayCurrency"
          label="Display currency"
          value={currency}
          onChange={setCurrency}
          options={currencyOptions}
        />
        {!ratesAvailable && currency !== 'USD' && (
          <p className="text-text-muted flex items-center gap-1.5 text-[11px]">
            <Info size={13} className="text-warning shrink-0" aria-hidden="true" />
            <span>Live exchange rates are unavailable; amounts fall back to USD.</span>
          </p>
        )}
      </div>
    </Card>
  );
}
