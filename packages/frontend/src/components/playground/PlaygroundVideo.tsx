import { Download, Film, ShieldAlert } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';

import type { KeyConfig } from '../../lib/api';
import { generateUUID } from '../../lib/clipboard';
import type { NormalizedVideoMetadata } from '../../types/aliases';
import { Button } from '../ui/Button';
import { Select } from '../ui/Select';

type PlaygroundVideoProps = {
  selectedKey: KeyConfig;
  selectedModel: string;
  onRoutingPending: (clientRequestId: string) => void;
  /** OpenRouter catalog capabilities for the selected model; drives which controls appear. */
  videoCapabilities?: NormalizedVideoMetadata;
  /** Delay between status polls; tests shorten it. */
  pollIntervalMs?: number;
};

/** Job statuses in the OpenAI/Wokey dialect, which is what a body made of shared fields gets. */
type VideoJobStatus = 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

type VideoJobResponse = {
  id?: string;
  status?: VideoJobStatus;
  error?: { message?: string | null } | null;
  price_usd?: number | null;
};

type GeneratedVideo = {
  id: string;
  prompt: string;
  model: string;
  status: VideoJobStatus;
  cost?: number;
  error?: string;
  src?: string;
  cancelRequested?: boolean;
  lostTrack?: boolean;
};

type ActiveJob = { id: string; authorization: string };

const TERMINAL_STATUSES: Record<VideoJobStatus, boolean> = {
  queued: false,
  in_progress: false,
  completed: true,
  failed: true,
  cancelled: true,
};

const STATUS_LABELS: Record<VideoJobStatus, string> = {
  queued: 'Queued',
  in_progress: 'Generating',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const DEFAULT_POLL_INTERVAL_MS = 5_000;

/** Polls that fail in a row before tracking of a job is given up. */
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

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

const cardStatusLabel = (video: GeneratedVideo) => {
  if (video.lostTrack) return 'Lost track of job';
  if (video.cancelRequested && !TERMINAL_STATUSES[video.status]) return 'Cancel requested';
  return STATUS_LABELS[video.status];
};

export const PlaygroundVideo = memo(
  ({
    selectedKey,
    selectedModel,
    onRoutingPending,
    videoCapabilities,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  }: PlaygroundVideoProps) => {
    const [prompt, setPrompt] = useState('');
    const [duration, setDuration] = useState('');
    const [aspectRatio, setAspectRatio] = useState('');
    const [resolution, setResolution] = useState('');
    const [audio, setAudio] = useState('');
    const [size, setSize] = useState('');
    const [seed, setSeed] = useState('');
    // Catalog-supported values replace the legacy fixed lists when known.
    const durationOptions = videoCapabilities?.supported_durations?.length
      ? [
          DEFAULT_OPTION,
          ...videoCapabilities.supported_durations.map((value) => ({
            value: String(value),
            label: `${value}s`,
          })),
        ]
      : videoCapabilities
        ? undefined
        : DURATION_OPTIONS;
    const aspectRatioOptions = videoCapabilities?.supported_aspect_ratios?.length
      ? [
          DEFAULT_OPTION,
          ...videoCapabilities.supported_aspect_ratios.map((value) => ({
            value,
            label: value,
          })),
        ]
      : videoCapabilities
        ? undefined
        : ASPECT_RATIO_OPTIONS;
    const resolutionOptions = videoCapabilities?.supported_resolutions?.length
      ? [
          DEFAULT_OPTION,
          ...videoCapabilities.supported_resolutions.map((value) => ({
            value,
            label: value,
          })),
        ]
      : videoCapabilities
        ? undefined
        : RESOLUTION_OPTIONS;
    const sizeOptions = videoCapabilities?.supported_sizes?.length
      ? [
          DEFAULT_OPTION,
          ...videoCapabilities.supported_sizes.map((value) => ({ value, label: value })),
        ]
      : undefined;
    const showAudio = !videoCapabilities || typeof videoCapabilities.generate_audio === 'boolean';
    const supportsSeed = videoCapabilities?.seed === true;
    const [generating, setGenerating] = useState(false);
    const [cancelRequested, setCancelRequested] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [videos, setVideos] = useState<GeneratedVideo[]>([]);
    const abortRef = useRef<AbortController | null>(null);
    const activeJobRef = useRef<ActiveJob | null>(null);
    const objectUrlsRef = useRef<string[]>([]);
    const videosRef = useRef<GeneratedVideo[]>([]);
    /** Set when Cancel is pressed before the create response has told us the job id. */
    const cancelPendingRef = useRef(false);

    const authorization = `Bearer ${selectedKey.secret}`;
    const authorizationRef = useRef(authorization);
    authorizationRef.current = authorization;

    useEffect(() => {
      videosRef.current = videos;
    }, [videos]);

    // The parent remounts this component when the key or model changes. A job still running at
    // that point would be billed with no way to see or cancel it, so every unfinished job the
    // card still tracks, or has lost track of, is cancelled best-effort.
    useEffect(
      () => () => {
        abortRef.current?.abort();
        abortRef.current = null;
        const orphaned = videosRef.current
          .filter((video) => video.lostTrack && !TERMINAL_STATUSES[video.status])
          .map((video) => video.id);
        const active = activeJobRef.current;
        for (const id of active ? [active.id, ...orphaned] : orphaned) {
          fetch(`/v1/videos/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Authorization: active?.authorization ?? authorizationRef.current },
            keepalive: true,
          }).catch(() => {});
        }
        for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
      },
      []
    );

    const authHeaders = { Authorization: authorization };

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

    /** Polls until the job is terminal, then loads the video. Gives up after repeated failures. */
    const track = async (
      id: string,
      initialStatus: VideoJobStatus,
      controller: AbortController
    ) => {
      let status = initialStatus;
      let consecutiveFailures = 0;
      while (!TERMINAL_STATUSES[status]) {
        await wait(pollIntervalMs * 2 ** consecutiveFailures, controller.signal);
        try {
          const poll = await fetch(`/v1/videos/${encodeURIComponent(id)}`, {
            headers: authHeaders,
            signal: controller.signal,
          });
          const job = await readJob(poll);
          if (!poll.ok) throw new Error(errorMessage(job, poll.status));
          consecutiveFailures = 0;
          status = job.status ?? status;
          updateVideo(id, {
            status,
            cost: job.price_usd ?? undefined,
            error: job.error?.message ?? undefined,
          });
        } catch (pollErr) {
          if (controller.signal.aborted) throw pollErr;
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            updateVideo(id, {
              lostTrack: true,
              error: pollErr instanceof Error ? pollErr.message : 'Polling the job failed',
            });
            return;
          }
        }
      }

      if (status === 'completed') await loadContent(id, controller.signal);
    };

    /** Runs one tracking session and releases the controls when it ends. */
    const runTracking = async (controller: AbortController, work: () => Promise<void>) => {
      try {
        await work();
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

    /**
     * Asks the backend to cancel the job, but keeps polling: the upstream cancel may not be
     * terminal yet, and the poller is what finalizes the job.
     */
    const requestCancel = async (job: ActiveJob) => {
      setCancelRequested(true);
      updateVideo(job.id, { cancelRequested: true });
      const withdrawCancel = () => {
        setCancelRequested(false);
        updateVideo(job.id, { cancelRequested: false });
      };
      try {
        const response = await fetch(`/v1/videos/${encodeURIComponent(job.id)}`, {
          method: 'DELETE',
          headers: { Authorization: job.authorization },
        });
        const body = await readJob(response);
        if (!response.ok) {
          withdrawCancel();
          setError(
            `${errorMessage(body, response.status)}. The job keeps running upstream and may still be billed.`
          );
          return;
        }
        if (body.status) updateVideo(job.id, { status: body.status });
        // The backend already reports a terminal state, so there is nothing left to poll for.
        if (body.status && TERMINAL_STATUSES[body.status]) abortRef.current?.abort();
      } catch (err) {
        withdrawCancel();
        setError(err instanceof Error ? err.message : 'Cancelling the video failed');
      }
    };

    const generate = async () => {
      const trimmed = prompt.trim();
      if (!trimmed || generating) return;

      const controller = new AbortController();
      abortRef.current = controller;
      cancelPendingRef.current = false;
      const clientRequestId = generateUUID();
      setGenerating(true);
      setCancelRequested(false);
      setError(null);
      onRoutingPending(clientRequestId);

      await runTracking(controller, async () => {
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
            ...(durationOptions && duration && { duration: Number(duration) }),
            // An explicit pixel size replaces resolution + aspect ratio:
            // OpenAI video targets reject receiving both shapes.
            ...(sizeOptions && size
              ? { size }
              : {
                  ...(aspectRatioOptions && aspectRatio && { aspect_ratio: aspectRatio }),
                  ...(resolutionOptions && resolution && { resolution }),
                }),
            ...(showAudio && audio && { generate_audio: audio === 'on' }),
            ...(supportsSeed && /^-?\d+$/.test(seed.trim()) && { seed: parseInt(seed, 10) }),
          }),
        });
        const created = await readJob(response);
        if (!response.ok || !created.id) {
          throw new Error(errorMessage(created, response.status));
        }

        const id = created.id;
        const job = { id, authorization };
        activeJobRef.current = job;
        const status = created.status ?? 'queued';
        // A create can already be terminal (for example failed), in which case no poll runs.
        setVideos((current) => [
          {
            id,
            prompt: trimmed,
            model: selectedModel,
            status,
            cost: created.price_usd ?? undefined,
            error: created.error?.message ?? undefined,
          },
          ...current,
        ]);
        if (cancelPendingRef.current) {
          cancelPendingRef.current = false;
          void requestCancel(job);
        }
        await track(id, status, controller);
      });
    };

    /** Cancel before the create response arrives waits for the job id, then cancels that job. */
    const cancel = async () => {
      const job = activeJobRef.current;
      if (!job) {
        cancelPendingRef.current = true;
        setCancelRequested(true);
        return;
      }
      await requestCancel(job);
    };

    /** Resumes polling a job the card lost track of. */
    const resume = async (id: string, status: VideoJobStatus) => {
      if (generating) return;
      const controller = new AbortController();
      abortRef.current = controller;
      activeJobRef.current = { id, authorization };
      setGenerating(true);
      setCancelRequested(false);
      setError(null);
      updateVideo(id, { lostTrack: false, error: undefined });
      await runTracking(controller, () => track(id, status, controller));
    };

    /**
     * Cancels a job the card lost track of. The job may have finished while tracking was lost,
     * and DELETE on a finished job would remove the output, so its status is read first: a
     * finished job is resumed to show its result instead of being cancelled.
     */
    const cancelLostJob = async (video: GeneratedVideo) => {
      try {
        const current = await fetch(`/v1/videos/${encodeURIComponent(video.id)}`, {
          headers: authHeaders,
        });
        const currentJob = await readJob(current);
        if (!current.ok) throw new Error(errorMessage(currentJob, current.status));
        if (currentJob.status && TERMINAL_STATUSES[currentJob.status]) {
          updateVideo(video.id, {
            status: currentJob.status,
            cost: currentJob.price_usd ?? undefined,
            error: currentJob.error?.message ?? undefined,
          });
          await resume(video.id, currentJob.status);
          return;
        }
        const response = await fetch(`/v1/videos/${encodeURIComponent(video.id)}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
        const body = await readJob(response);
        if (!response.ok) {
          setError(
            `${errorMessage(body, response.status)}. The job keeps running upstream and may still be billed.`
          );
          return;
        }
        const status = body.status ?? video.status;
        const finished = TERMINAL_STATUSES[status];
        updateVideo(video.id, {
          status,
          cancelRequested: true,
          ...(finished && { lostTrack: false, error: undefined }),
        });
        if (!finished) await resume(video.id, status);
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
            {durationOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-video-duration">Duration</FieldLabel>
                <Select
                  id="playground-video-duration"
                  value={duration}
                  onChange={setDuration}
                  options={durationOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {aspectRatioOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-video-aspect">Aspect Ratio</FieldLabel>
                <Select
                  id="playground-video-aspect"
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
                <FieldLabel htmlFor="playground-video-resolution">Resolution</FieldLabel>
                <Select
                  id="playground-video-resolution"
                  value={resolution}
                  onChange={setResolution}
                  options={resolutionOptions}
                  disabled={!!size}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {showAudio && (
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
            )}
            {sizeOptions && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-video-size">Size</FieldLabel>
                <Select
                  id="playground-video-size"
                  value={size}
                  onChange={setSize}
                  options={sizeOptions}
                  className="h-8 py-1 text-xs"
                />
              </div>
            )}
            {supportsSeed && (
              <div className="space-y-1">
                <FieldLabel htmlFor="playground-video-seed">Seed</FieldLabel>
                <input
                  id="playground-video-seed"
                  value={seed}
                  onChange={(event) => setSeed(event.target.value)}
                  inputMode="numeric"
                  placeholder="Optional"
                  className="border-border bg-bg-card-2 text-text placeholder:text-text-muted focus-visible:ring-primary h-8 w-full rounded-lg border p-2 text-xs outline-none focus-visible:ring-1"
                />
              </div>
            )}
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
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void cancel()}
                disabled={cancelRequested}
              >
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
                    <span>{cardStatusLabel(video)}</span>
                    {video.error && <span className="text-danger px-3">{video.error}</span>}
                    {video.lostTrack && (
                      <div className="flex gap-2 px-3 pt-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={generating}
                          onClick={() => void resume(video.id, video.status)}
                        >
                          Resume tracking
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void cancelLostJob(video)}
                        >
                          Cancel job
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                <div className="mt-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-text line-clamp-2 text-xs" title={video.prompt}>
                      {video.prompt}
                    </div>
                    <div className="text-text-muted truncate font-mono text-[10px]">
                      {video.model} · {cardStatusLabel(video)}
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
