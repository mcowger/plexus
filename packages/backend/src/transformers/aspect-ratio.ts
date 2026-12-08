/**
 * Shared `W:H` aspect-ratio parsing for image/video target transformers.
 * Each target maps the parsed ratio onto its own supported frame sizes.
 */
export interface AspectRatioParts {
  width: number;
  height: number;
}

export type AspectOrientation = 'square' | 'landscape' | 'portrait';

export function parseAspectRatio(ratio: string): AspectRatioParts | undefined {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || !(width > 0) || !(height > 0)) {
    return undefined;
  }
  return { width, height };
}

export function orientationFromAspectRatio(ratio: string): AspectOrientation | undefined {
  const parts = parseAspectRatio(ratio);
  if (!parts) return undefined;
  if (parts.width === parts.height) return 'square';
  return parts.width > parts.height ? 'landscape' : 'portrait';
}
