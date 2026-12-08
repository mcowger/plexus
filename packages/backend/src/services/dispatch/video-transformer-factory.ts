import { OpenAIVideoTransformer } from '../../transformers/videos/openai';
import { OpenRouterVideoTransformer } from '../../transformers/videos/openrouter';
import { WokeyVideoTransformer } from '../../transformers/videos/wokey';
import type { VideoGenerationTransformer } from '../../types/video';
import { getApiBaseType, VIDEO_TARGET_API_TYPES } from '../../utils/api-format';

/** Resolves the target-protocol video transformer for a video target API type. */
export class VideoGenerationTransformerFactory {
  static getTransformer(targetApiType: string): VideoGenerationTransformer {
    switch (getApiBaseType(targetApiType)) {
      case 'openrouter-videos':
        return new OpenRouterVideoTransformer();
      case 'wokey-videos':
        return new WokeyVideoTransformer();
      case 'openai-videos':
        return new OpenAIVideoTransformer();
      default:
        throw new Error(
          `Unsupported video target type: ${targetApiType}. Supported video targets are ${VIDEO_TARGET_API_TYPES.join(', ')}.`
        );
    }
  }
}
