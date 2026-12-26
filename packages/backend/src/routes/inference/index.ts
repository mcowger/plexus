import bearerAuth from '@fastify/bearer-auth';
import { FastifyInstance } from 'fastify';

import { Dispatcher } from '../../services/dispatch/dispatcher';
import { recordStage } from '../../services/observability/runtime-metrics';
import { UsageStorageService } from '../../services/observability/usage-storage';
import { QuotaEnforcer } from '../../services/quota/quota-enforcer';
import { VideoJobStorageService } from '../../services/videos/video-job-storage';
import { createAuthHook } from '../../utils/auth';
import { registerChatRoute } from './chat';
import { registerCompletionsRoute } from './completions';
import { registerDecisionsRoute } from './decisions';
import { registerEmbeddingsRoute } from './embeddings';
import { registerGeminiRoute } from './gemini';
import { registerImagesRoute } from './images';
import { registerMessagesRoute } from './messages';
import { registerModelsRoute, registerMuseCodeModelsRoute } from './models';
import { registerResponsesRoute } from './responses';
import { registerSpeechRoute } from './speech';
import { registerSpotlightRoute } from './spotlight';
import { registerTranscriptionsRoute } from './transcriptions';
import { registerVideosRoute } from './videos';

export async function registerInferenceRoutes(
  fastify: FastifyInstance,
  dispatcher: Dispatcher,
  usageStorage: UsageStorageService,
  videoJobs: VideoJobStorageService,
  quotaEnforcer?: QuotaEnforcer
) {
  // Public Routes (Excluded from Auth)
  await registerModelsRoute(fastify);

  // Protected Routes (v1 and v1beta)
  fastify.register(async (protectedRoutes) => {
    // Time just Fastify's parser, excluding upload and the downstream done callback.
    const { onProtoPoisoning, onConstructorPoisoning } = protectedRoutes.initialConfig;
    const parse = protectedRoutes.getDefaultJsonParser(
      onProtoPoisoning ?? 'error',
      onConstructorPoisoning ?? 'error'
    );
    protectedRoutes.removeContentTypeParser('application/json');
    protectedRoutes.addContentTypeParser<string>(
      'application/json',
      { parseAs: 'string' },
      (request, body, done) => {
        const start = performance.now();
        void parse(request, body, (error, parsed) => {
          recordStage(
            'json_parse',
            performance.now() - start,
            Number(request.headers['content-length'] ?? Buffer.byteLength(body))
          );
          done(error, parsed);
        });
      }
    );

    const auth = createAuthHook();

    protectedRoutes.addHook('onRequest', auth.onRequest);

    await protectedRoutes.register(bearerAuth, auth.bearerAuthOptions);

    await registerMuseCodeModelsRoute(protectedRoutes);
    await registerChatRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerMessagesRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerGeminiRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerResponsesRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerCompletionsRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerDecisionsRoute(protectedRoutes, dispatcher, usageStorage, quotaEnforcer);
    await registerEmbeddingsRoute(protectedRoutes, dispatcher, usageStorage);
    await registerSpotlightRoute(protectedRoutes, usageStorage, quotaEnforcer);
    await registerTranscriptionsRoute(protectedRoutes, dispatcher, usageStorage);
    await registerSpeechRoute(protectedRoutes, dispatcher, usageStorage);
    await registerImagesRoute(protectedRoutes, dispatcher, usageStorage);
    await registerVideosRoute(protectedRoutes, dispatcher, usageStorage, videoJobs, quotaEnforcer);
  });
}
