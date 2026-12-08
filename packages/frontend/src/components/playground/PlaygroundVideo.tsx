import { Download, Film, ShieldAlert } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import type { KeyConfig } from '../../lib/api';
import { generateUUID } from '../../lib/clipboard';
import { Button } from '../ui/Button';
import { Select } from '../ui/Select';

type PlaygroundVideoProps = {
  selectedKey: KeyConfig;
  selectedModel: string;
  onRoutingPending: (clientRequestId: string) => void;
  /** Delay between status polls; tests shorten it. */
  pollIntervalMs?: number;
};

/** Job statuses in the OpenRouter dialect the playground submits in. */
type VideoJobStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired';

type VideoJobResponse = {
  id?: string;
  status?: VideoJobStatus;
  error?: { message?: string } | null;
  usage?: { cost?: number };
};

type GeneratedVideo = {
  id: string;
  prompt: string;
  model: string;
  status: VideoJobStatus;
  cost?: number;
  error?: string;
  src?: string;
};

const TERMINAL_STATUSES: Record<VideoJobStatus, boolean> = {
  pending: false,
  in_progress: false,
  completed: true,
  failed: true,
  cancelled: true,
  expired: true,
};

const STATUS_LABELS: Record<VideoJobStatus, string> = {
  pending: 'Queued',
  in_progress: 'Generating',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

const DEFAULT_POLL_INTERVAL_MS = 5_000;

const DEFAULT_OPTION = { value: '', label: 'Default' };

const DURATION_OPTIONS = [
  DEFAULT_OPTION,
  ...['4', '5', '6', '8', '10'].map((value) => ({ value, label: `${value}s` })),
];
const ASPECT_RATIO_OPTIONS = [
  DEFAULT_OPTION,
  ...['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].map((value) => ({ value, label: value })),
];
const RESOLUTION_OPTIONS = [
  DEFAULT_OPTION,
  ...['480p', '720p', '1080p', '4k'].map((value) => ({ value, label: value })),
];
const AUDIO_OPTIONS = [
  DEFAULT_OPTION,
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

const FieldLabel = ({ htmlFor, children }: { htmlFor: string; children: string }) => (
  <label
    htmlFor={htmlFor}
    className="text-text-muted font-mono text-[9px] tracking-wider uppercase"
  >
    {children}
  </label>
);

const wait = (ms: number, signal: AbortSignal): Promise<void> => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      reject(signal.reason);
    },
    { once: true }
  );
  return promise;
};

const readJob = async (response: Response): Promise<VideoJobResponse> =>
  (await response.json().catch(() => ({}))) as VideoJobResponse;

const errorMessage = (payload: VideoJobResponse, status: number) =>
  payload.error?.message || `Request failed (${status})`;

export const PlaygroundVideo = memo(
  ({
    selectedKey,
    selectedModel,
    onRoutingPending,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  }: PlaygroundVideoProps) => {
    const [prompt, setPrompt] = useState('');
    const [duration, setDuration] = useState('');
    const [aspectRatio, setAspectRatio] = useState('');
    const [resolution, setResolution] = useState('');
    const [audio, setAudio] = useState('');
    const [generating, setGenerating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [videos, setVideos] = useState<GeneratedVideo[]>([]);
    const abortRef = useRef<AbortController | null>(null);
    const activeJobRef = useRef<string | null>(null);
    const objectUrlsRef = useRef<string[]>([]);

    useEffect(
      () => () => {
        abortRef.current?.abort();
        for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
      },
      []
    );

    const authHeaders = { Authorization: `Bearer ${selectedKey.secret}` };

    const updateVideo = (id: string, patch: Partial<GeneratedVideo>) =>
      setVideos((current) =>
        current.map((video) => (video.id === id ? { ...video, ...patch } : video))
      );

    /** The content route needs the API key, so it is fetched and shown from a blob URL. */
    const loadContent = async (id: string, signal: AbortSignal) => {
      const response = await fetch(`/v1/videos/${encodeURIComponent(id)}/content?index=0`, {
        headers: authHeaders,
        signal,
      });
      if (!response.ok) throw new Error(`Downloading the video failed (${response.status})`);
      const src = URL.createObjectURL(await response.blob());
      objectUrlsRef.current.push(src);
      updateVideo(id, { src });
    };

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
        const response = await fetch('/v1/videos', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'x-client-request-id': clientRequestId,
          },
          body: JSON.stringify({
            model: selectedModel,
            prompt: trimmed,
            ...(duration && { duration: Number(duration) }),
            ...(aspectRatio && { aspect_ratio: aspectRatio }),
            ...(resolution && { resolution }),
            ...(audio && { generate_audio: audio === 'on' }),
          }),
        });
        const created = await readJob(response);
        if (!response.ok || !created.id) {
          throw new Error(errorMessage(created, response.status));
        }

        const id = created.id;
        activeJobRef.current = id;
        let status = created.status ?? 'pending';
        setVideos((current) => [
          { id, prompt: trimmed, model: selectedModel, status, cost: created.usage?.cost },
          ...current,
        ]);

        while (!TERMINAL_STATUSES[status]) {
          await wait(pollIntervalMs, controller.signal);
          const poll = await fetch(`/v1/videos/${encodeURIComponent(id)}`, {
            headers: authHeaders,
            signal: controller.signal,
          });
          const job = await readJob(poll);
          if (!poll.ok) throw new Error(errorMessage(job, poll.status));
          status = job.status ?? status;
          updateVideo(id, {
            status,
            cost: job.usage?.cost,
            error: job.error?.message ?? undefined,
          });
        }

        if (status === 'completed') await loadContent(id, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Video generation failed');
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          activeJobRef.current = null;
          setGenerating(false);
        }
      }
    };

    const cancel = async () => {
      const id = activeJobRef.current;
      abortRef.current?.abort();
      if (!id) return;
      try {
        const response = await fetch(`/v1/videos/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
        const job = await readJob(response);
        if (!response.ok) {
          setError(
            `${errorMessage(job, response.status)}. The job keeps running upstream and may still be billed.`
          );
          return;
        }
        if (job.status) updateVideo(id, { status: job.status });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Cancelling the video failed');
      }
    };

    return (
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto">
        <div className="space-y-3">
          <div className="space-y-1">
            <FieldLabel htmlFor="playground-video-prompt">Prompt</FieldLabel>
            <textarea
              id="playground-video-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void generate();
                }
              }}
              rows={3}
              placeholder="Describe the video to generate"
              className="border-border bg-bg-card-2 text-text placeholder:text-text-muted focus-visible:ring-primary w-full resize-y rounded-lg border p-2 text-sm outline-none focus-visible:ring-1"
            />
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-video-duration">Duration</FieldLabel>
              <Select
                id="playground-video-duration"
                value={duration}
                onChange={setDuration}
                options={DURATION_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-video-aspect">Aspect Ratio</FieldLabel>
              <Select
                id="playground-video-aspect"
                value={aspectRatio}
                onChange={setAspectRatio}
                options={ASPECT_RATIO_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-video-resolution">Resolution</FieldLabel>
              <Select
                id="playground-video-resolution"
                value={resolution}
                onChange={setResolution}
                options={RESOLUTION_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
            <div className="space-y-1">
              <FieldLabel htmlFor="playground-video-audio">Audio</FieldLabel>
              <Select
                id="playground-video-audio"
                value={audio}
                onChange={setAudio}
                options={AUDIO_OPTIONS}
                className="h-8 py-1 text-xs"
              />
            </div>
          </div>

          <div className="text-text-muted text-[11px]">
            Each generation is a paid async job. Some upstreams (Wokey) require a duration, aspect
            ratio and resolution.
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => void generate()}
              isLoading={generating}
              disabled={!prompt.trim() || generating}
              leftIcon={<Film size={14} />}
            >
              Generate
            </Button>
            {generating && (
              <Button size="sm" variant="secondary" onClick={() => void cancel()}>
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

        {videos.length === 0 ? (
          <div className="text-text-secondary flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center text-sm">
            <Film className="text-text-muted h-8 w-8" />
            <div className="text-text font-medium">No videos yet</div>
            <div className="text-text-muted text-xs">
              Key “{selectedKey.key}” · model “{selectedModel}”
            </div>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {videos.map((video, index) => (
              <li key={video.id} className="border-border min-w-0 border-t pt-3 first:border-t-0">
                {video.src ? (
                  <video
                    src={video.src}
                    controls
                    className="bg-bg-card-2 block h-auto w-full rounded-lg"
                  />
                ) : (
                  <div className="bg-bg-card-2 text-text-muted flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-lg text-xs">
                    <Film className="h-6 w-6" />
                    <span>{STATUS_LABELS[video.status]}</span>
                    {video.error && <span className="text-danger px-3">{video.error}</span>}
                  </div>
                )}
                <div className="mt-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-text line-clamp-2 text-xs" title={video.prompt}>
                      {video.prompt}
                    </div>
                    <div className="text-text-muted truncate font-mono text-[10px]">
                      {video.model} · {STATUS_LABELS[video.status]}
                      {video.cost !== undefined && ` · $${video.cost.toFixed(4)}`}
                    </div>
                  </div>
                  {video.src && (
                    <a
                      href={video.src}
                      download={`plexus-video-${videos.length - index}.mp4`}
                      aria-label="Download video"
                      className="text-text-secondary hover:text-text flex-shrink-0 p-1"
                    >
                      <Download className="h-4 w-4" />
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
);

PlaygroundVideo.displayName = 'PlaygroundVideo';
