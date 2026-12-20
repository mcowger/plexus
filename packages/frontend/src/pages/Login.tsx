import { AlertCircle, ArrowRight, Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { PlexusMark } from '../components/layout/PlexusMark';
import { ThemeSelect } from '../components/layout/ThemeSelect';
import { Button } from '../components/ui/Button';
import { useAuth } from '../contexts/AuthContext';

export const Login: React.FC = () => {
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const { login, isAuthenticated } = useAuth();
  const [error, setError] = useState('');
  const navigate = useNavigate();
  const location = useLocation();

  const requestedReturnTo = new URLSearchParams(location.search).get('returnTo');
  const returnTo = (() => {
    if (
      !requestedReturnTo ||
      !requestedReturnTo.startsWith('/') ||
      requestedReturnTo.startsWith('//')
    ) {
      return null;
    }
    try {
      const parsed = new URL(requestedReturnTo, window.location.origin);
      return parsed.origin === window.location.origin
        ? `${parsed.pathname}${parsed.search}${parsed.hash}`
        : null;
    } catch {
      return null;
    }
  })();
  const requestedPage = (location.state as { from?: { pathname: string; search: string } } | null)
    ?.from;
  const from = requestedPage ? `${requestedPage.pathname}${requestedPage.search}` : '/';
  const appVersion: string = process.env.APP_VERSION || 'dev';

  useEffect(() => {
    if (isAuthenticated) {
      if (returnTo) {
        // OAuth authorization is served by the backend rather than the UI
        // router, so leave the SPA explicitly after completing login.
        window.location.assign(returnTo);
      } else {
        void navigate(from, { replace: true });
      }
    }
  }, [isAuthenticated, navigate, from, returnTo]);

  useEffect(() => {
    if (isAuthenticated) return;
    const params = new URLSearchParams(location.search);
    const token = params.get('token');
    if (!token) return;

    // Strip token from URL immediately so it doesn't linger in the address bar.
    void navigate(returnTo ? `/login?returnTo=${encodeURIComponent(returnTo)}` : '/login', {
      replace: true,
    });
    // Pre-fill the input so the user sees what's happening.
    setKey(token);

    // Attempt login — AuthContext.login sets localStorage on success.
    void login(token).then((valid) => {
      if (!valid) {
        setError('Invalid key. Verify the prefix and try again.');
      }
    });
  }, [isAuthenticated, location.search, navigate, login]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!key.trim()) {
      setError('Please enter a key');
      return;
    }
    const valid = await login(key.trim());
    if (!valid) {
      setError('Invalid key. Verify the prefix and try again.');
    }
  };

  return (
    <div className="bg-bg-deep flex min-h-screen items-center justify-center p-4 sm:p-6">
      <div className="absolute top-4 right-4">
        <ThemeSelect />
      </div>

      <main className="relative w-full max-w-md">
        {/* Logo + wordmark */}
        <div className="mb-6 flex flex-wrap items-center justify-center gap-3 sm:mb-8">
          <PlexusMark size={36} />
          <div className="flex items-baseline gap-2">
            <span className="font-heading text-3xl font-bold tracking-tight">Plexus</span>
            <span className="text-text-muted font-mono text-[10px] tracking-[0.18em] uppercase">
              {appVersion}
            </span>
          </div>
        </div>

        <div className="border-border border-t pt-6">
          <div className="mb-6">
            <h1 className="font-heading mb-1.5 text-2xl font-semibold tracking-tight">Sign in</h1>
            <p className="text-text-secondary text-sm leading-relaxed">
              Enter your admin key for full access, or an API key secret for a scoped view of your
              key's activity.
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            <input
              type="text"
              name="username"
              autoComplete="username"
              defaultValue="admin"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
            />
            <div>
              <label
                htmlFor="adminKey"
                className="text-text-secondary mb-1.5 block text-xs font-medium tracking-wider uppercase"
              >
                Admin key or API key secret
              </label>
              <div className="relative">
                <KeyRound
                  size={16}
                  className="text-text-muted pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
                />
                <input
                  id="adminKey"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    if (error) setError('');
                  }}
                  placeholder="sk-admin-•••• or sk-•••••••••••••"
                  autoFocus
                  className="border-border bg-bg-card text-text placeholder:text-text-muted hover:border-border-2 focus:border-secondary w-full rounded-md border py-3 pr-10 pl-10 font-mono text-sm transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="text-text-secondary hover:bg-bg-hover absolute top-1/2 right-2 -translate-y-1/2 rounded-md p-1.5"
                  aria-label={showKey ? 'Hide key' : 'Show key'}
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              {error && (
                <div className="border-danger/30 bg-danger/10 text-danger mt-2 flex items-start gap-2 rounded-md border p-2.5 text-xs">
                  <AlertCircle size={14} className="mt-0.5 flex-none" />
                  <span>{error}</span>
                </div>
              )}
            </div>

            <Button type="submit" variant="primary" className="w-full py-3 text-sm font-semibold">
              <span>Access Dashboard</span>
              <ArrowRight size={14} />
            </Button>
          </form>

          <div className="text-text-muted border-border mt-6 flex flex-col gap-2 border-t pt-5 text-[11px] sm:flex-row sm:items-center sm:justify-between">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck size={14} />
              End-to-end encrypted
            </span>
          </div>
        </div>

        <p className="text-text-muted mt-6 text-center text-xs">
          © 2026 Plexus · Unified LLM Gateway
        </p>
      </main>
    </div>
  );
};
