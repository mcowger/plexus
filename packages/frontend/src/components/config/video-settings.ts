export const VIDEO_SETTING_BOUNDS = {
  pollIntervalSeconds: { min: 2, max: 600 },
  maxJobMinutes: { min: 5, max: 1440 },
} as const;

export type VideoSettingKey = keyof typeof VIDEO_SETTING_BOUNDS;

export type VideoSettingValidation =
  { valid: true; value: number } | { valid: false; error: string };

export function validateVideoSetting(key: VideoSettingKey, raw: string): VideoSettingValidation {
  const { min, max } = VIDEO_SETTING_BOUNDS[key];
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (trimmed === '' || !Number.isInteger(value) || value < min || value > max) {
    return {
      valid: false,
      error: `Must be an integer between ${min} and ${max}`,
    };
  }
  return { valid: true, value };
}
