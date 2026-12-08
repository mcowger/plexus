import { Download, ImageIcon, ShieldAlert, X } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import type { KeyConfig } from '../../lib/api';
import { generateUUID } from '../../lib/clipboard';
import type { NormalizedImageMetadata } from '../../types/aliases';
import { Button } from '../ui/Button';
import { Select } from '../ui/Select';

type PlaygroundImageProps = {
  selectedKey: KeyConfig;
  selectedModel: string;
  onRoutingPending: (clientRequestId: string) => void;
  /** OpenRouter catalog capabilities for the selected model; drives which controls appear. */
  imageCapabilities?: NormalizedImageMetadata;
};

type GeneratedImage = {
  id: string;
  src: string;
  prompt: string;
  model: string;
  mediaType?: string;
};

type ImageGenerationResponse = {
  data?: Array<{ b64_json?: string; url?: string; media_type?: string }>;
  error?: { message?: string };
};

const OUTPUT_FORMAT_MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

const DEFAULT_OPTION = { value: '', label: 'Default' };

const SIZE_OPTIONS = [
  DEFAULT_OPTION,
  ...['256x256', '512x512', '1024x1024', '1024x1536', '1536x1024'].map((value) => ({
    value,
    label: value,
  })),
];
const QUALITY_OPTIONS = [
  DEFAULT_OPTION,
  ...['standard', 'hd', 'low', 'medium', 'high', 'auto'].map((value) => ({ value, label: value })),
];
const STYLE_OPTIONS = [
  DEFAULT_OPTION,
  ...['vivid', 'natural'].map((value) => ({ value, label: value })),
];
const COUNT_OPTIONS = [1, 2, 3, 4].map((count) => ({
  value: String(count),
  label: String(count),
}));

type SelectOption = { value: string; label: string };

function enumOptionsOf(
  capabilities: NormalizedImageMetadata | undefined,
  field: string
): SelectOption[] | undefined {
  const descriptor = capabilities?.supported_parameters?.[field];
  if (descriptor?.type !== 'enum' || descriptor.values.length === 0) return undefined;
  return [DEFAULT_OPTION, ...descriptor.values.map((value) => ({ value, label: value }))];
}

function countOptionsOf(
  capabilities: NormalizedImageMetadata | undefined
): SelectOption[] | undefined {
  const descriptor = capabilities?.supported_parameters?.n;
  if (descriptor?.type !== 'range') return undefined;
  const options: SelectOption[] = [];
  // The bound is catalog-controlled; cap it so a bogus `max` cannot freeze the tab.
  const upper = Math.min(descriptor.max, 10);
  for (let count = Math.max(1, descriptor.min); count <= upper; count += 1) {
    options.push({ value: String(count), label: String(count) });
  }
  return options.length > 0 ? options : undefined;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const URL_MEDIA_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function mediaTypeFromUrl(url: string): string | undefined {
  const match = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url);
  return match ? URL_MEDIA_TYPES[`.${match[1]!.toLowerCase()}`] : undefined;
}

function extensionForMediaType(mediaType: string | undefined): string {
  if (!mediaType) return 'png';
  const mapped = IMAGE_EXTENSIONS[mediaType];
  if (mapped) return mapped;
  const subtype = mediaType
    .split(';', 1)[0]
    ?.trim()
    .toLowerCase()
    .split('/')[1]
    ?.replace(/\+xml$/, '');
  return subtype && /^[a-z0-9]+$/.test(subtype) ? subtype : 'png';
}

const FieldLabel = ({ htmlFor, children }: { htmlFor: string; children: string }) => (
  <label
    htmlFor={htmlFor}
    className="text-text-muted font-mono text-[9px] tracking-wider uppercase"
  >
    {children}
  </label>
);

export const PlaygroundImage = memo(
  ({ selectedKey, selectedModel, onRoutingPending, imageCapabilities }: PlaygroundImageProps) => {
    const [prompt, setPrompt] = useState('');
    const catalogCountOptions = countOptionsOf(imageCapabilities);
    const [count, setCount] = useState(() => catalogCountOptions?.[0]?.value ?? '1');
    const [size, setSize] = useState('');
    const [aspectRatio, setAspectRatio] = useState('');
    const [resolution, setResolution] = useState('');
    const [quality, setQuality] = useState('');
    const [style, setStyle] = useState('');
    const [outputFormat, setOutputFormat] = useState('');
    const [background, setBackground] = useState('');
    const [seed, setSeed] = useState('');
    // A catalog entry replaces the legacy fixed lists: controls appear only
    // for parameters the selected model actually supports.
    const hasCatalog = imageCapabilities?.supported_parameters !== undefined;
    const sizeOptions =
      enumOptionsOf(imageCapabilities, 'size') ?? (hasCatalog ? undefined : SIZE_OPTIONS);
    const qualityOptions =
      enumOptionsOf(imageCapabilities, 'quality') ?? (hasCatalog ? undefined : QUALITY_OPTIONS);
    const aspectRatioOptions = enumOptionsOf(imageCapabilities, 'aspect_ratio');
    const resolutionOptions = enumOptionsOf(imageCapabilities, 'resolution');
    const outputFormatOptions = enumOptionsOf(imageCapabilities, 'output_format');
    const backgroundOptions = enumOptionsOf(imageCapabilities, 'background');
    const supportsSeed = imageCapabilities?.supported_parameters?.seed !== undefined;
    const [generating, setGenerating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [images, setImages] = useState<GeneratedImage[]>([]);
    const [enlarged, setEnlarged] = useState<GeneratedImage | null>(null);
    const closeRef = useRef<HTMLButtonElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => () => abortRef.current?.abort(), []);

    useEffect(() => {
      if (!enlarged) return;
      closeRef.current?.focus();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') setEnlarged(null);
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [enlarged]);

    const generate = async () => {
      const trimmed = prompt.trim();
      if (!trimmed || generating) return;

      const controller = new AbortController();
      abortRef.current = controller;
      const clientRequestId = generateUUID();
      setGenerating(true);
      setError(null);
      onRoutingPending(clientRequestId);

      try {
        const response = await fetch('/v1/images/generations', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${selectedKey.secret}`,
            'x-client-request-id': clientRequestId,
          },
          body: JSON.stringify({
            model: selectedModel,
            prompt: trimmed,
            // Ask for inline bytes: some upstreams return auth-gated URLs an
            // <img> cannot load. The backend inlines those server-side and
            // never forwards response_format to gpt-image targets.
            response_format: 'b64_json',
            ...(Number(count) > 1 && { n: Number(count) }),
            // An explicit size wins: the backend rejects size combined with a
            // mismatched aspect ratio or resolution tier.
            ...(sizeOptions && size
              ? { size }
              : {
                  ...(aspectRatioOptions && aspectRatio && { aspect_ratio: aspectRatio }),
                  ...(resolutionOptions && resolution && { resolution }),
                }),
            ...(qualityOptions && quality && { quality }),
            ...(!hasCatalog && style && { style }),
            ...(outputFormatOptions && outputFormat && { output_format: outputFormat }),
            ...(backgroundOptions && background && { background }),
            ...(supportsSeed && /^-?\d+$/.test(seed.trim()) && { seed: parseInt(seed, 10) }),
          }),
        });
        const payload = (await response.json().catch(() => ({}))) as ImageGenerationResponse;
        if (!response.ok) {
          throw new Error(payload.error?.message || `Request failed (${response.status})`);
        }

        const generated = (payload.data ?? []).flatMap((item) => {
          const mediaType =
            item.media_type ??
            (outputFormat ? OUTPUT_FORMAT_MEDIA_TYPES[outputFormat] : undefined) ??
            (item.url ? mediaTypeFromUrl(item.url) : undefined);
          const src = item.b64_json
            ? `data:${mediaType ?? 'image/png'};base64,${item.b64_json}`
            : item.url;
          return src
            ? [
                {
                  id: generateUUID(),
                  src,
                  prompt: trimmed,
                  model: selectedModel,
                  mediaType,
                },
              ]
            : [];
        });
        if (generated.length === 0) throw new Error('The response contained no images.');
        setImages((current) => [...generated, ...current]);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Image generation failed');
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setGenerating(false);
        }
      }
    };

    return (
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto">
        <div className="space-y-3">
          <div className="space-y-1">
            <FieldLabel htmlFor="playground-image-prompt">Prompt</FieldLabel>
            <textarea
              id="playground-image-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void generate();
                }
              }}
              rows={3}
              placeholder="Describe the image to generate"
              className="border-border bg-bg-card-2 text-text placeholder:text-text-muted focus-visible:ring-primary w-full resize-y rounded-lg border p-2 text-sm outline-none focus-visible:ring-1"
            />
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-image-count">Images</FieldLabel>
              <Select
                id="playground-image-count"
                value={count}
                onChange={setCount}
                options={
                  catalogCountOptions ?? (hasCatalog ? [{ value: '1', label: '1' }] : COUNT_OPTIONS)
                }
                className="h-8 py-1 text-xs"
              />
            </div>
            {sizeOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-size">Size</FieldLabel>
                <Select
                  id="playground-image-size"
                  value={size}
                  onChange={setSize}
                  options={sizeOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {aspectRatioOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-aspect">Aspect Ratio</FieldLabel>
                <Select
                  id="playground-image-aspect"
                  value={aspectRatio}
                  onChange={setAspectRatio}
                  options={aspectRatioOptions}
                  disabled={!!size}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {resolutionOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-resolution">Resolution</FieldLabel>
                <Select
                  id="playground-image-resolution"
                  value={resolution}
                  onChange={setResolution}
                  options={resolutionOptions}
                  disabled={!!size}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {qualityOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-quality">Quality</FieldLabel>
                <Select
                  id="playground-image-quality"
                  value={quality}
                  onChange={setQuality}
                  options={qualityOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {!hasCatalog && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-style">Style</FieldLabel>
                <Select
                  id="playground-image-style"
                  value={style}
                  onChange={setStyle}
                  options={STYLE_OPTIONS}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {outputFormatOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-format">Format</FieldLabel>
                <Select
                  id="playground-image-format"
                  value={outputFormat}
                  onChange={setOutputFormat}
                  options={outputFormatOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {backgroundOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-background">Background</FieldLabel>
                <Select
                  id="playground-image-background"
                  value={background}
                  onChange={setBackground}
                  options={backgroundOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {supportsSeed && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-image-seed">Seed</FieldLabel>
                <input
                  id="playground-image-seed"
                  value={seed}
                  onChange={(event) => setSeed(event.target.value)}
                  inputMode="numeric"
                  placeholder="Optional"
                  className="border-border bg-bg-card-2 text-text placeholder:text-text-muted focus-visible:ring-primary h-8 w-full rounded-lg border p-2 text-xs outline-none focus-visible:ring-1"
                />
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => void generate()}
              isLoading={generating}
              disabled={!prompt.trim() || generating}
              leftIcon={<ImageIcon size={14} />}
            >
              Generate
            </Button>
            {generating && (
              <Button size="sm" variant="secondary" onClick={() => abortRef.current?.abort()}>
                Cancel
              </Button>
            )}
          </div>

          {error && (
            <div className="border-danger/30 bg-danger/10 text-danger flex items-start gap-2 rounded-lg border p-3 text-sm">
              <ShieldAlert className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {images.length === 0 ? (
          <div className="text-text-secondary flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center text-sm">
            <ImageIcon className="text-text-muted h-8 w-8" />
            <div className="text-text font-medium">No images yet</div>
            <div className="text-text-muted text-xs">
              Key “{selectedKey.key}” · model “{selectedModel}”
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {images.map((image, index) => (
              <li key={image.id} className="border-border min-w-0 border-t pt-3 first:border-t-0">
                <button
                  type="button"
                  onClick={() => setEnlarged(image)}
                  className="bg-bg-card-2 block w-full cursor-zoom-in overflow-hidden rounded-lg"
                >
                  <img src={image.src} alt={image.prompt} className="h-auto w-full" />
                </button>
                <div className="mt-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-text line-clamp-2 text-xs" title={image.prompt}>
                      {image.prompt}
                    </div>
                    <div className="text-text-muted truncate font-mono text-[10px]">
                      {image.model}
                    </div>
                  </div>
                  <a
                    href={image.src}
                    download={`plexus-image-${images.length - index}.${extensionForMediaType(image.mediaType)}`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Download image"
                    className="text-text-secondary hover:text-text flex-shrink-0 p-1"
                  >
                    <Download className="h-4 w-4" />
                  </a>
                </div>
              </li>
            ))}
          </ul>
        )}

        {enlarged && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Enlarged image"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
            onClick={() => setEnlarged(null)}
          >
            <button
              ref={closeRef}
              type="button"
              aria-label="Close"
              className="absolute top-4 right-4 rounded-full bg-black/60 p-2 text-white"
              onClick={() => setEnlarged(null)}
            >
              <X className="h-5 w-5" />
            </button>
            <img
              src={enlarged.src}
              alt={enlarged.prompt}
              className="max-h-full max-w-full object-contain"
            />
          </div>
        )}
      </div>
    );
  }
);

PlaygroundImage.displayName = 'PlaygroundImage';
