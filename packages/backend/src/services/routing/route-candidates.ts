import type { UnifiedChatRequest } from '../../types/unified';
import type { RetryAttemptRecord } from '../dispatch/dispatcher-types';
import { QuotaEnforcer } from '../quota/quota-enforcer';
import { buildQuotaExceededError } from '../quota/quota-middleware';
import { type PolicyRequest, RouteAccess } from './key-access-policy';
import { Router, type RouteResult } from './router';

export type AppendSkippedAttempt = (
  retryHistory: RetryAttemptRecord[],
  route: RouteResult,
  reason: string,
  apiType?: string
) => void;

export async function resolveAuthorizedCandidates(
  request: PolicyRequest,
  apiType?: string,
  sessionKey?: string | null,
  preview = false,
  baseModel?: string
): Promise<RouteResult[]> {
  const model = baseModel ?? request.model;
  const access = new RouteAccess(request, apiType || 'chat', baseModel);
  const candidates = await Router.resolveCandidates(
    model,
    apiType,
    sessionKey,
    undefined,
    preview,
    access
  );
  access.assertAuthorized();
  if (candidates.length) return candidates;
  return [await Router.resolve(model, apiType, preview, access)];
}

/** Resolves usable targets for a request, including access and quota filtering. */
export async function resolveRouteCandidates(
  request: UnifiedChatRequest,
  retryHistory: RetryAttemptRecord[],
  sessionKey: string | null,
  appendSkippedAttempt: AppendSkippedAttempt,
  preview = false
): Promise<RouteResult[]> {
  // `<alias>@<tier>` picks a service tier by model name. Route and authorize against the bare
  // alias; `request.model` keeps what the client sent (it is logged as the incoming alias).
  const { model: routedModel, serviceTier } = Router.splitServiceTier(request.model);
  if (serviceTier) request.serviceTier = serviceTier;

  const candidates = await resolveAuthorizedCandidates(
    request,
    request.incomingApiType,
    sessionKey,
    preview,
    serviceTier ? routedModel : undefined
  );
  const apiType = request.incomingApiType || 'chat';
  const quotaContext = request.metadata?.plexus_metadata?.plexus_quota_context ?? null;
  if (!quotaContext) return candidates;

  const { allowed, blocked } = QuotaEnforcer.filterCandidates(quotaContext, candidates);
  for (const { candidate, quota } of blocked) {
    appendSkippedAttempt(retryHistory, candidate, `quota_exceeded:${quota.quotaName}`, apiType);
  }

  if (allowed.length === 0) {
    throw buildQuotaExceededError(
      blocked.map((entry) => entry.quota),
      retryHistory
    );
  }

  return allowed;
}
