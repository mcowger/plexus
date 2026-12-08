import { Download, ImageIcon, ShieldAlert, X } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import type { KeyConfig } from '../../lib/api';
import { generateUUID } from '../../lib/clipboard';
import { Button } from '../ui/Button';
import { Select } from '../ui/Select';

type PlaygroundImageProps = {
  selectedKey: KeyConfig;
  selectedModel: string;
  onRoutingPending: (clientRequestId: string) => void;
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
  ({ selectedKey, selectedModel, onRoutingPending }: PlaygroundImageProps) => {
    const [prompt, setPrompt] = useState('');
    const [count, setCount] = useState('1');
    const [size, setSize] = useState('');
    const [quality, setQuality] = useState('');
    const [style, setStyle] = useState('');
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
            ...(size && { size }),
            ...(quality && { quality }),
            ...(style && { style }),
          }),
        });
        const payload = (await response.json().catch(() => ({}))) as ImageGenerationResponse;
        if (!response.ok) {
          throw new Error(payload.error?.message || `Request failed (${response.status})`);
        }

        const generated = (payload.data ?? []).flatMap((item) => {
          const mediaType = item.media_type ?? (item.url ? mediaTypeFromUrl(item.url) : undefined);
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
                options={COUNT_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-image-size">Size</FieldLabel>
              <Select
                id="playground-image-size"
                value={size}
                onChange={setSize}
                options={SIZE_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-image-quality">Quality</FieldLabel>
              <Select
                id="playground-image-quality"
                value={quality}
                onChange={setQuality}
                options={QUALITY_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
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
