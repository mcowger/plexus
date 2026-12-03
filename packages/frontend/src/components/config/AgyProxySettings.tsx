import { Download, Loader2, Network, RotateCw, Save, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useToast } from '../../contexts/ToastContext';
import { api } from '../../lib/api';
import type { AgyProxyStatus } from '../../types/settings';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { Disclosure } from '../ui/Disclosure';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';
import { Switch } from '../ui/Switch';

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function buildSetupSnippet(port: number): string {
  return [
    `export HTTPS_PROXY=http://${window.location.hostname}:${port}`,
    'cat /etc/ssl/certs/ca-certificates.crt plexus-ca.pem > bundle',
    'export SSL_CERT_FILE=bundle',
    'agy',
  ].join('\n');
}

export function AgyProxySettings() {
  const toast = useToast();
  const [status, setStatus] = useState<AgyProxyStatus | null>(null);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [clients, setClients] = useState('');
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getAgyProxy()
      .then((s) => {
        if (cancelled) return;
        setStatus(s);
        syncAddress(s);
        syncClients(s);
      })
      .catch(() => toast.error('Failed to load Antigravity proxy settings'));
    return () => {
      cancelled = true;
    };
    // Load once on mount.
  }, []);

  // Status only. Host/port inputs keep unsaved edits unless syncAddress runs.
  const applyStatus = (next: AgyProxyStatus) => {
    setStatus(next);
  };

  // Only the address form reads back into the inputs; other updates (e.g. the toggle) leave them alone.
  const syncAddress = (next: AgyProxyStatus) => {
    setHost(next.settings.host);
    setPort(String(next.settings.port));
  };

  const syncClients = (next: AgyProxyStatus) => {
    setClients(next.settings.passthroughAllowedClients.join('\n'));
  };

  const update = async (
    updates: Parameters<typeof api.patchAgyProxy>[0],
    successMessage: string
  ): Promise<AgyProxyStatus | null> => {
    setSaving(true);
    try {
      const next = await api.patchAgyProxy(updates);
      applyStatus(next);
      toast.success(successMessage);
      return next;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to update proxy settings');
      // Re-sync the status with what the server actually has. Inputs are left as typed.
      api
        .getAgyProxy()
        .then(applyStatus)
        .catch(() => undefined);
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAddress = async () => {
    const parsedPort = Number(port);
    if (!host.trim()) {
      toast.error('Host is required');
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      toast.error('Port must be an integer between 1 and 65535');
      return;
    }
    const next = await update(
      { host: host.trim(), port: parsedPort },
      'Antigravity proxy address saved'
    );
    if (next) syncAddress(next);
  };

  const handleSaveClients = async () => {
    const allowed = clients.split(/[\s,]+/).filter(Boolean);
    const next = await update(
      { passthroughAllowedClients: allowed },
      'Pass-through allowed clients saved'
    );
    if (next) syncClients(next);
  };

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const blob = await api.downloadAgyProxyCaPem();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'plexus-ca.pem';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to download proxy CA');
    } finally {
      setDownloading(false);
    }
  };

  const handleRotate = async () => {
    setRotating(true);
    try {
      const ca = await api.rotateAgyProxyCa();
      setStatus((prev) => (prev ? { ...prev, ca } : prev));
      setConfirmRotate(false);
      toast.success('Antigravity proxy CA rotated; distribute the new CA to every client');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to rotate proxy CA');
    } finally {
      setRotating(false);
    }
  };

  const loaded = status !== null;
  const busy = saving || rotating;
  const currentPort = status?.settings.port ?? 0;
  const passthroughEnabled = status?.settings.passthroughEnabled ?? false;
  const hasSavedClients = (status?.settings.passthroughAllowedClients.length ?? 0) > 0;

  return (
    <Disclosure title="Antigravity Proxy" defaultOpen={false}>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-body text-text text-[12px] font-medium">Enable proxy</p>
            <p className="font-body text-text-muted text-[11px]">
              Watch-only TLS proxy that records Antigravity (agy) inference traffic for usage
              tracking. Clients must trust the proxy CA.
            </p>
          </div>
          <Switch
            checked={status?.settings.enabled ?? false}
            onChange={(enabled) =>
              void update({ enabled }, `Antigravity proxy ${enabled ? 'enabled' : 'disabled'}`)
            }
            disabled={!loaded || busy}
            aria-label="Toggle Antigravity proxy"
          />
        </div>

        <div className="flex items-center gap-2">
          <span className="font-body text-text-secondary text-xs font-medium">Status</span>
          {loaded && (
            <Badge status={status.running ? 'connected' : 'disconnected'}>
              {status.running ? `Listening on port ${currentPort}` : 'Stopped'}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_120px_auto] sm:items-end">
          <Input
            label="Host"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            disabled={!loaded || busy}
            hint="Interface the proxy binds to."
          />
          <Input
            label="Port"
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(e) => setPort(e.target.value)}
            disabled={!loaded || busy}
          />
          <Button
            variant="secondary"
            onClick={() => void handleSaveAddress()}
            disabled={!loaded || busy}
            leftIcon={saving ? <Loader2 className="animate-spin" size={14} /> : <Save size={14} />}
          >
            Save address
          </Button>
        </div>

        <div className="border-border-2 flex flex-col gap-3 rounded-md border p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <Network size={16} className="text-primary mt-0.5" />
              <div>
                <p className="font-body text-text text-[12px] font-medium">Relay other HTTPS</p>
                <p className="font-body text-text-muted text-[11px]">
                  agy and the tools it launches inherit HTTPS_PROXY. When on, Plexus relays their
                  non-Google HTTPS connections (any port) untouched and unrecorded, for the clients
                  listed below only. Loopback and private networks are reachable; link-local
                  addresses are not.
                </p>
              </div>
            </div>
            <Switch
              checked={passthroughEnabled}
              onChange={(enabled) =>
                void update(
                  { passthroughEnabled: enabled },
                  `HTTPS pass-through ${enabled ? 'enabled' : 'disabled'}`
                )
              }
              disabled={!loaded || busy || (!passthroughEnabled && !hasSavedClients)}
              aria-label="Toggle HTTPS pass-through"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="agyPassthroughClients"
              className="font-body text-text-secondary text-xs font-medium"
            >
              Allowed clients
            </label>
            <textarea
              id="agyPassthroughClients"
              value={clients}
              onChange={(e) => setClients(e.target.value)}
              disabled={!loaded || busy}
              rows={3}
              placeholder={'192.168.1.0/24\n127.0.0.1'}
              className="text-text bg-bg-subtle border-border-glass focus:border-primary placeholder:text-text-muted w-full resize-y rounded-sm border px-2 py-1 font-mono text-[12px] outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            <span className="text-text-muted text-xs">
              One IP address or CIDR range per line. Save at least one before turning pass-through
              on.
            </span>
          </div>
          <div>
            <Button
              variant="secondary"
              onClick={() => void handleSaveClients()}
              disabled={!loaded || busy}
              leftIcon={
                saving ? <Loader2 className="animate-spin" size={14} /> : <Save size={14} />
              }
            >
              Save allowed clients
            </Button>
          </div>
        </div>

        <div className="border-border-2 flex flex-col gap-3 rounded-md border p-3">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} className="text-primary" />
            <p className="font-body text-text text-[12px] font-medium">Proxy CA</p>
          </div>
          {status?.ca ? (
            <dl className="font-body grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[11px]">
              <dt className="text-text-muted">Fingerprint (SHA-256)</dt>
              <dd className="text-text font-mono break-all">{status.ca.fingerprintSha256}</dd>
              <dt className="text-text-muted">Created</dt>
              <dd className="text-text">{formatDate(status.ca.createdAt)}</dd>
              <dt className="text-text-muted">Expires</dt>
              <dd className="text-text">{formatDate(status.ca.expiresAt)}</dd>
            </dl>
          ) : (
            <p className="font-body text-text-muted text-[11px]">
              No CA yet. Enable the proxy to generate one.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => void handleDownload()}
              disabled={!status?.ca || downloading || busy}
              isLoading={downloading}
              leftIcon={<Download size={14} />}
            >
              Download CA
            </Button>
            <Button
              variant="danger"
              onClick={() => setConfirmRotate(true)}
              disabled={!status?.ca || busy}
              leftIcon={<RotateCw size={14} />}
            >
              Rotate CA
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <p className="font-body text-text text-[12px] font-medium">Client setup</p>
          <p className="font-body text-text-muted text-[11px]">
            Run agy through the proxy and trust the Plexus CA. The bundle file combines the system
            roots with the Plexus CA.
          </p>
          <div className="flex items-start gap-2">
            <pre className="bg-bg-hover text-text flex-1 overflow-x-auto rounded-md p-3 font-mono text-[11px]">
              {buildSetupSnippet(currentPort)}
            </pre>
            <CopyButton value={buildSetupSnippet(currentPort)} />
          </div>
        </div>
      </div>

      <Modal
        isOpen={confirmRotate}
        onClose={() => setConfirmRotate(false)}
        title="Rotate Antigravity proxy CA?"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmRotate(false)} disabled={rotating}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void handleRotate()} isLoading={rotating}>
              Rotate CA
            </Button>
          </>
        }
      >
        <div className="font-body text-text flex flex-col gap-3 text-sm">
          <p>
            Every client must trust the new CA before its traffic can pass through the proxy.
            Download and install the new CA on each client first, or agy connections will fail.
          </p>
          <p className="text-text-muted text-xs">
            Current CA expires:{' '}
            <span className="text-text">
              {status?.ca ? formatDate(status.ca.expiresAt) : 'no CA'}
            </span>
          </p>
        </div>
      </Modal>
    </Disclosure>
  );
}
