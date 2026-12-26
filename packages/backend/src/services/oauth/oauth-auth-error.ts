export class OAuthAuthenticationError extends Error {
  constructor(
    message: string,
    readonly retryAt: number
  ) {
    super(message);
    this.name = 'OAuthAuthenticationError';
  }
}

export function isOAuthAuthenticationError(error: unknown): boolean {
  if (error instanceof OAuthAuthenticationError) return true;
  if (!(error instanceof Error) || !error.cause) return false;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof OAuthAuthenticationError) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}
