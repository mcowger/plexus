import { decode, encode } from 'fast-png';
import { z } from 'zod';

import type { UnifiedDecisionsRequest } from '../types/unified';

const MIN_SIDE = 280;
const MAX_SIDE = 1568;
const MAX_INPUT_PIXELS = 4096 * 4096;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_BASE64_BYTES = 32 * 1024 * 1024;

// Bun.Image has no padding operation. Only decode the bounded PNG produced by
// Bun, never the original upload, when the aspect ratio exceeds 1568:280.
function padShortSide(png: Uint8Array): string {
  const { width, height, data, channels } = decode(png);
  const paddedWidth = Math.max(width, MIN_SIDE);
  const paddedHeight = Math.max(height, MIN_SIDE);
  const left = Math.floor((paddedWidth - width) / 2);
  const top = Math.floor((paddedHeight - height) / 2);
  const pixels = new Uint8Array(paddedWidth * paddedHeight * channels).fill(255);
  const stride = width * channels;
  for (let y = 0; y < height; y++) {
    pixels.set(
      data.subarray(y * stride, (y + 1) * stride),
      ((y + top) * paddedWidth + left) * channels
    );
  }
  const result = encode({ width: paddedWidth, height: paddedHeight, channels, data: pixels });
  return Buffer.from(result.buffer, result.byteOffset, result.byteLength).toString('base64');
}

function invalidAsset(key: string, message: string) {
  return Object.assign(new Error(`${key}: ${message}`), {
    routingContext: { statusCode: 400, code: 'invalid_request_error' },
  });
}

const inlineData = z.base64().min(1);

export async function normalizeDecisionsImages(
  request: UnifiedDecisionsRequest,
  signal: AbortSignal
) {
  let total = 0;
  // Process both representations sequentially under one encoded size limit.
  async function normalize(key: string, asset: { data_base64: string; format?: string }) {
    signal.throwIfAborted();
    const bytes = Buffer.from(asset.data_base64, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) throw invalidAsset(key, 'image exceeds 16 MiB');
    try {
      const image = new Bun.Image(bytes, { maxPixels: MAX_INPUT_PIXELS });
      const { width, height, format } = await image.metadata();
      const short = Math.min(width, height);
      const long = Math.max(width, height);
      const resize = short < MIN_SIDE || long > MAX_SIDE;
      if (!resize && (format === 'png' || format === 'jpeg')) {
        asset.format = format;
      } else {
        if (resize) {
          const target =
            long > MAX_SIDE ? MAX_SIDE : Math.min(MAX_SIDE, Math.round((long * MIN_SIDE) / short));
          const other = Math.max(1, Math.round((short * target) / long));
          image.resize(width >= height ? target : other, width >= height ? other : target);
        }
        image.png();
        asset.data_base64 =
          short * MAX_SIDE < long * MIN_SIDE
            ? padShortSide(await image.bytes())
            : await image.toBase64();
        asset.format = 'png';
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_IMAGE_TOO_MANY_PIXELS')
        throw invalidAsset(key, 'image exceeds 16 megapixels');
      if (
        code === 'ERR_IMAGE_UNKNOWN_FORMAT' ||
        code === 'ERR_IMAGE_FORMAT_UNSUPPORTED' ||
        code === 'ERR_IMAGE_DECODE_FAILED'
      ) {
        throw invalidAsset(key, 'unsupported or invalid image');
      }
      throw error;
    }
    total += asset.data_base64.length;
    if (total > MAX_ASSET_BASE64_BYTES) throw invalidAsset(key, 'encoded images exceed 32 MiB');
  }

  if (request.assets) {
    for (const [key, asset] of Object.entries(request.assets)) {
      await normalize(`assets.${key}`, asset);
    }
  }

  const { state } = request;
  if (!Array.isArray(state)) return;
  let updated: unknown[] | undefined;
  for (const [index, part] of state.entries()) {
    if (part?.type !== 'image_url') continue;
    const url = part.image_url?.url;
    if (typeof url !== 'string' || !/^data:image\//i.test(url)) continue;
    const key = `state[${index}].image_url.url`;
    const prefix = /^data:image\/[\w.+-]+;base64,/i.exec(url)?.[0];
    const data = prefix && url.slice(prefix.length);
    if (!data || !inlineData.safeParse(data).success)
      throw invalidAsset(key, 'invalid base64 image');
    const image = { data_base64: data, format: '' };
    await normalize(key, image);
    request.hasInlineImages = true;
    const header = `data:image/${image.format};base64,`;
    if (prefix === header && image.data_base64 === data) continue;
    // Preserve the original state captured by debug logging.
    updated ??= state.slice();
    updated[index] = {
      ...part,
      image_url: { ...part.image_url, url: header + image.data_base64 },
    };
  }
  if (updated) request.state = updated;
}
