import type { ProviderConfig } from '../../config';
import type { KeyAccessPolicy, PlexusMetadata } from '../../types/unified';
import { listAllows, listAllowsAny } from './scope-match';
import { serviceTierNames } from './service-tier-suffix';

export interface PolicyRequest {
  model: string;
  serviceTier?: string;
  metadata?: { plexus_metadata?: PlexusMetadata };
}

export function providerAllowsKey(
  providerId: string,
  provider: ProviderConfig,
  keyName?: string,
  policy?: KeyAccessPolicy
): boolean {
  return (
    (provider.allowedKeys === undefined ||
      (keyName !== undefined && provider.allowedKeys.includes(keyName))) &&
    listAllows(policy?.allowedProviders, policy?.excludedProviders, providerId)
  );
}

export class AccessDeniedError extends Error {
  readonly routingContext = { statusCode: 403, errorType: 'access_denied' };
}

/** Track authorization across all groups and nested aliases, independently of availability. */
export class RouteAccess {
  private denied = false;
  private allowed = false;
  private readonly policy;
  private readonly keyName;

  constructor(
    private readonly request: PolicyRequest,
    apiType: string,
    baseModel?: string
  ) {
    this.policy = request.metadata?.plexus_metadata?.plexus_key_policy;
    this.keyName = request.metadata?.plexus_metadata?.inferenceKeyName;
    if (!this.policy) return;
    // Authorize a tier as sent, by bare alias and by equivalent canonical tier names.
    const names = [request.model];
    if (baseModel) {
      names.push(baseModel);
      if (request.serviceTier) names.push(...serviceTierNames(baseModel, request.serviceTier));
    }
    if (!listAllowsAny(this.policy.allowedModels, this.policy.excludedModels, names)) {
      throw new AccessDeniedError(
        `Key is not allowed to access model '${request.model}' for ${apiType}`
      );
    }
  }

  allows(id: string, provider: ProviderConfig): boolean {
    if (providerAllowsKey(id, provider, this.keyName, this.policy)) {
      this.allowed = true;
      return true;
    }
    this.denied = true;
    return false;
  }

  assertAuthorized(): void {
    if (this.denied && !this.allowed) {
      throw new AccessDeniedError(
        `Key is not allowed to access any provider configured for model '${this.request.model}'`
      );
    }
  }
}
