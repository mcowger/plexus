import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from '@earendil-works/pi-ai';
import { z } from 'zod';

import { generatePKCE, parseAuthorizationInput } from './anthropic';

/** Stencil Cloud (omp pass) OAuth and wire constants. See docs/STENCIL.md. */

export const STENCIL_PROVIDER_ID = 'stencil';
export const STENCIL_ORIGIN = 'https://cloud.stencil.so';

const CLIENT_ID = 'omp';
const AUTHORIZE_URL = 'https://auth.stencil.so/oauth/authorize';
const TOKEN_URL = 'https://auth.stencil.so/oauth/token';
const REDIRECT_URI = 'http://127.0.0.1:54547/callback';
const SCOPES = 'openid profile email offline_access';
const TOKEN_TIMEOUT_MS = 30_000;
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

/** Judges served by `/v1/systemone`; `/v1/models` does not list them. */
export const STENCIL_JUDGE_MODELS: readonly string[] = [
  'jev-latest',
  'jev-1.16.0',
  'jev-1.14.0',
  'jev-1.13.0',
  'gemini-decision-2',
];

/** Plexus api type a Stencil chat model is served on. */
export function stencilApiType(modelId: string): 'responses' | 'messages' | 'chat' {
  if (modelId.startsWith('openai/')) return 'responses';
  if (modelId.startsWith('anthropic/')) return 'messages';
  return 'chat';
}

/** Headers every Stencil Cloud request carries. */
export function stencilHeaders(accessToken: string, sessionId?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'X-Stencil-Client': 'plexus',
    ...(sessionId && { 'X-Session-ID': sessionId }),
  };
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number(),
});

async function requestToken(
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<OAuthCredential> {
  const timeout = AbortSignal.timeout(TOKEN_TIMEOUT_MS);
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Stencil token request failed. status=${response.status}; body=${body}`);
  }
  // A 2xx body carries token material: never include it in an error message.
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error('Stencil token endpoint returned invalid JSON');
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Stencil token response missing fields: ${fields}`);
  }
  return {
    type: 'oauth',
    access: parsed.data.access_token,
    refresh: parsed.data.refresh_token,
    expires: Date.now() + parsed.data.expires_in * 1000 - EXPIRY_SKEW_MS,
  };
}

async function login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
  const { verifier, challenge } = await generatePKCE();
  const state = crypto.randomUUID();
  const authParams = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  interaction.notify({
    type: 'auth_url',
    url: `${AUTHORIZE_URL}?${authParams.toString()}`,
    instructions:
      'Sign in in your browser. It then redirects to a 127.0.0.1 page that will not load — copy that address and paste it below.',
  });
  const input = await interaction.prompt({
    type: 'manual_code',
    message: 'Paste the address of the page you were redirected to:',
    placeholder: `${REDIRECT_URI}?code=…`,
    signal: interaction.signal,
  });
  const parsed = parseAuthorizationInput(input);
  if (parsed.state && parsed.state !== state) throw new Error('OAuth state mismatch');
  if (!parsed.code) throw new Error('Missing authorization code');

  interaction.notify({ type: 'progress', message: 'Exchanging authorization code for tokens...' });
  return requestToken(
    {
      grant_type: 'authorization_code',
      code: parsed.code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    },
    interaction.signal
  );
}

export const stencilOAuth: OAuthAuth = {
  name: 'Stencil (omp pass)',
  login,
  refresh: (credential, signal) =>
    requestToken({ grant_type: 'refresh_token', refresh_token: credential.refresh }, signal),
  toAuth: async (credential) => ({ apiKey: credential.access }),
};
