export const INDEFINITE_COOLDOWN_MS = 100 * 365 * 24 * 60 * 60 * 1000;
export const INDEFINITE_COOLDOWN_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Format a fractional number of minutes into a human-readable "min:sec" string.
 *
 * Examples:
 *   2      → "2m"
 *   0.5    → "30s"
 *   1.5    → "1m 30s"
 *   0.25   → "15s"
 *
 * @param minutes - The number of minutes (can be fractional, e.g. 0.5 for 30 seconds)
 * @returns A formatted string like "2m", "30s", or "1m 30s"
 */
export function formatMinutesToMinSec(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return '0s';
  }

  const totalSeconds = Math.round(minutes * 60);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;

  if (mins === 0) {
    return `${secs}s`;
  }

  if (secs === 0) {
    return `${mins}m`;
  }

  return `${mins}m ${secs}s`;
}

/**
 * Show seconds for cooldowns under an hour and days, hours and minutes for longer waits.
 * Indefinite cooldowns describe the condition that clears them.
 */
export function formatMsToMinSec(ms: number, lastError?: string): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0s';
  }

  if (ms >= INDEFINITE_COOLDOWN_THRESHOLD_MS) {
    const err = lastError?.toLowerCase() ?? '';
    if (
      err.includes('balance') ||
      err.includes('credit') ||
      err.includes('payment') ||
      err.includes('account')
    ) {
      return 'until positive balance';
    }
    return 'until reset';
  }

  const totalSeconds = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSeconds / 60);
  if (mins >= 60) {
    const days = Math.floor(mins / 1440);
    const hours = Math.floor(mins / 60) % 24;
    const minutes = mins % 60;
    return [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`]
      .filter(Boolean)
      .join(' ');
  }
  const secs = totalSeconds % 60;

  if (mins === 0) {
    return `${secs}s`;
  }

  if (secs === 0) {
    return `${mins}m`;
  }

  return `${mins}m ${secs}s`;
}
