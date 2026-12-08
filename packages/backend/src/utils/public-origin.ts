import type { FastifyRequest } from 'fastify';

import { getConfig } from '../config';

/**
 * Public origin Plexus is reachable at for this request: the configured issuer
 * when set, otherwise the forwarded or direct proto and host.
 */
export function getRequestBaseUrl(req: FastifyRequest): string {
  const configuredIssuer = getConfig().mcpOAuth?.issuer;
  if (configuredIssuer) return configuredIssuer.replace(/\/+$/, '');

  const proto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]?.trim()
      : undefined;
  const host =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
      : req.headers.host;

  return `${proto || req.protocol || 'http'}://${host || 'localhost'}`.replace(/\/+$/, '');
}
