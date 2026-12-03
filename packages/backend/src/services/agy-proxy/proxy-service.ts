import type { BlockList } from 'node:net';

import type { Socket, TCPSocketListener } from 'bun';

import { logger } from '../../utils/logger';
import {
  caInfo,
  type CaMaterial,
  createLeafKey,
  issueLeafCert,
  LEAF_RENEW_WITHIN_MS,
  type LeafKey,
  loadOrCreateCa,
  rotateCa as rotateStoredCa,
} from './ca';
import {
  buildClientAllowList,
  type HostResolver,
  isClientAllowed,
  resolveRelayTargets,
} from './relay';
import {
  type AgyProxyServiceApi,
  type AgyProxySettings,
  type AgySettingsStore,
  type BeginRecording,
  type CaInfo,
  type ProxiedRequestInfo,
  type RequestRecording,
} from './types';

/** Bun's fetch accepts these extra options beyond the standard RequestInit. */
export type BunFetchInit = RequestInit & { decompress?: boolean; proxy?: false };

/** Performs the real upstream request. Injected by tests; defaults to Bun's fetch. */
export type UpstreamFetch = (url: string, init: BunFetchInit) => Promise<Response>;

export interface AgyProxyServiceOptions {
  fetchImpl?: UpstreamFetch;
  /** Epoch-ms clock used for leaf expiry decisions. Defaults to Date.now. */
  clock?: () => number;
  /** Resolves relay targets. Defaults to the system resolver; tests inject a fake. */
  resolveHost?: HostResolver;
}

const RENEW_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const HEADER_TERMINATOR = new Uint8Array([13, 10, 13, 10]); // \r\n\r\n
const CONNECTION_ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';
/** The only port the Google allowlist intercepts. */
const HTTPS_PORT = 443;

type HostServer = Bun.Server<undefined>;

interface HostEntry {
  host: string;
  port: number;
  server: HostServer;
  /** Port of the internal Bun.serve, on 127.0.0.1. */
  localPort: number;
  expiresAt: number;
}

/** Writable + pausable endpoints a Pipe moves bytes between. */
interface PipeDst {
  write(data: Uint8Array): number;
  end(): void;
}
interface PipeSrc {
  pause(): void;
  resume(): void;
  end(): void;
}

/**
 * One direction of a tunnel. Bun socket writes are non-blocking and can accept
 * fewer bytes than offered; the rest is queued here, the source is paused until
 * the destination drains, then reading resumes.
 */
class Pipe {
  private readonly queue: Uint8Array[] = [];
  private finishing = false;

  constructor(
    private readonly dst: PipeDst,
    private readonly src: PipeSrc
  ) {}

  push(chunk: Uint8Array): void {
    if (this.queue.length > 0) {
      this.queue.push(chunk);
      return;
    }
    const written = this.dst.write(chunk);
    if (written < 0) return;
    if (written < chunk.byteLength) {
      this.queue.push(chunk.subarray(written));
      this.src.pause();
    }
  }

  /** Called when the destination reports drain. */
  flush(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (!head) break;
      const written = this.dst.write(head);
      if (written < 0) {
        this.queue.length = 0;
        return;
      }
      if (written < head.byteLength) {
        this.queue[0] = head.subarray(written);
        return;
      }
      this.queue.shift();
    }
    if (this.finishing) {
      this.dst.end();
      return;
    }
    this.src.resume();
  }

  /** Source closed: end the destination once queued bytes are written. */
  finish(): void {
    if (this.queue.length === 0) {
      this.dst.end();
      return;
    }
    this.finishing = true;
  }
}

interface ClientConn {
  phase: 'header' | 'connecting' | 'tunnel' | 'closed';
  head: Uint8Array;
  /** Client bytes received before the upstream socket was ready. */
  early: Uint8Array[];
  clientIp: string | null;
  upstream: Socket<UpstreamData> | null;
  upstreamLocalPort: number | null;
  toUpstream: Pipe | null;
  toClient: Pipe | null;
  /** Local port of the host server this tunnel runs through. */
  serverPort: number | null;
  /** True when the tunnel is an opaque relay to a non-Google host rather than an intercepted one. */
  relay: boolean;
}

interface UpstreamData {
  front: Socket<ClientConn>;
}

function newClientConn(): ClientConn {
  return {
    phase: 'header',
    head: new Uint8Array(0),
    early: [],
    clientIp: null,
    upstream: null,
    upstreamLocalPort: null,
    toUpstream: null,
    toClient: null,
    serverPort: null,
    relay: false,
  };
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function indexOfHeaderEnd(buf: Uint8Array): number {
  const last = buf.byteLength - HEADER_TERMINATOR.byteLength;
  outer: for (let i = 0; i <= last; i++) {
    for (let j = 0; j < HEADER_TERMINATOR.byteLength; j++) {
      if (buf[i + j] !== HEADER_TERMINATOR[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  let host: string;
  let portText: string;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0 || authority[end + 1] !== ':') return null;
    host = authority.slice(1, end);
    portText = authority.slice(end + 2);
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon <= 0) return null;
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
  }
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535 || host.length === 0) return null;
  return { host: host.toLowerCase(), port };
}

/**
 * Hosts a CONNECT tunnel may reach: Google API and Cloud Run names on port 443 only.
 * Matches on a dot boundary ('.googleapis.com' suffix), plus the bare googleapis.com apex.
 */
export function isAllowedConnectTarget(host: string, port: number): boolean {
  if (port !== HTTPS_PORT) return false;
  const name = host.toLowerCase();
  return (
    name === 'googleapis.com' ||
    name.endsWith('.googleapis.com') ||
    name.endsWith('.googleusercontent.com') ||
    name.endsWith('.run.app')
  );
}

function plainResponse(status: number, reason: string, extraHeader = ''): Uint8Array {
  return new TextEncoder().encode(
    `HTTP/1.1 ${status} ${reason}\r\n${extraHeader}Connection: close\r\nContent-Length: 0\r\n\r\n`
  );
}

/** Every address a relay target resolves to is in a range tunnels never reach. */
class RelayRefusedError extends Error {}

/**
 * Wraps a recording so that every call is guarded and only the first terminal
 * call (finish or fail) takes effect. Recording errors are logged, never thrown.
 */
class RecordingRun {
  private ended = false;

  constructor(private readonly recording: RequestRecording) {}

  requestBody(body: Uint8Array): void {
    if (this.ended) return;
    try {
      this.recording.onRequestBody(body);
    } catch (error) {
      logger.warn('agy proxy recording failed on request body', { error });
    }
  }

  head(status: number, headers: Headers): void {
    if (this.ended) return;
    try {
      this.recording.onResponseHead(status, headers);
    } catch (error) {
      logger.warn('agy proxy recording failed on response head', { error });
    }
  }

  chunk(chunk: Uint8Array): void {
    if (this.ended) return;
    try {
      this.recording.onResponseChunk(chunk);
    } catch (error) {
      logger.warn('agy proxy recording failed on response chunk', { error });
    }
  }

  async finish(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    try {
      await this.recording.finish();
    } catch (error) {
      logger.warn('agy proxy recording failed to finish', { error });
    }
  }

  async fail(kind: 'cancelled' | 'error', error?: unknown): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    try {
      await this.recording.fail(kind, error);
    } catch (recordingError) {
      logger.warn('agy proxy recording failed to record failure', { recordingError });
    }
  }
}

/**
 * Watch-only TLS-intercepting forward proxy for agy. Plain TCP listener accepts
 * CONNECT, then each host gets a loopback TLS server with a leaf cert signed by
 * the Plexus CA. Requests are forwarded upstream unchanged and tee'd to the recorder.
 * Other CONNECT targets are refused, unless pass-through lets an allowed client relay them as opaque TCP.
 */
export class AgyProxyService implements AgyProxyServiceApi {
  private listener: TCPSocketListener<ClientConn> | null = null;
  private renewTimer: Timer | undefined;
  private caPromise: Promise<CaMaterial> | null = null;
  private leafKeyPromise: Promise<LeafKey> | null = null;
  /** Bumped on CA rotation so in-flight host servers signed by the old CA are discarded. */
  private caGeneration = 0;
  private readonly hosts = new Map<string, HostEntry>();
  private readonly creating = new Map<string, Promise<HostEntry>>();
  /** Loopback peer port of an internal host server -> original client IP. */
  private readonly clientIpByPort = new Map<number, string>();
  /** Established tunnels, so a forced host-server drop can tear down their client sockets. */
  private readonly tunnels = new Set<Socket<ClientConn>>();
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly fetchImpl: UpstreamFetch;
  private readonly clock: () => number;
  private readonly resolveHost: HostResolver | undefined;
  /** Clients allowed to use pass-through; null while pass-through is off. */
  private relayClients: BlockList | null = null;

  constructor(
    private readonly store: AgySettingsStore,
    private readonly beginRecording: BeginRecording,
    options: AgyProxyServiceOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.clock = options.clock ?? Date.now;
    this.resolveHost = options.resolveHost;
  }

  async start(settings: AgyProxySettings): Promise<void> {
    return this.serialize(async () => {
      this.stopNow();
      this.applyRelayPolicy(settings);
      await this.getCa();
      try {
        this.listener = Bun.listen<ClientConn>({
          hostname: settings.host,
          port: settings.port,
          socket: this.frontHandlers(),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const code =
          typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
        throw Object.assign(
          new Error(`agy proxy could not listen on ${settings.host}:${settings.port}: ${reason}`, {
            cause: error,
          }),
          { code }
        );
      }
      this.renewTimer = setInterval(() => {
        void this.renewExpiring();
      }, RENEW_CHECK_INTERVAL_MS);
      this.renewTimer.unref?.();
      logger.info(`agy proxy listening on ${settings.host}:${this.listener.port}`);
    });
  }

  async stop(): Promise<void> {
    return this.serialize(async () => {
      this.stopNow();
    });
  }

  isRunning(): boolean {
    return this.listener !== null;
  }

  configure(settings: AgyProxySettings): void {
    this.applyRelayPolicy(settings);
    for (const front of [...this.tunnels]) {
      if (front.data.relay && !this.mayRelay(front.data.clientIp)) this.dropTunnel(front);
    }
  }

  /** Bound port of the front listener, or null when stopped. Useful when settings.port is 0. */
  get port(): number | null {
    return this.listener?.port ?? null;
  }

  async getCaInfo(): Promise<CaInfo> {
    const ca = await this.getCa();
    return caInfo(ca.cert);
  }

  async getCaCertPem(): Promise<string> {
    const ca = await this.getCa();
    return ca.certPem;
  }

  async rotateCa(): Promise<CaInfo> {
    return this.serialize(async () => {
      const next = await rotateStoredCa(this.store);
      this.caPromise = Promise.resolve(next);
      this.caGeneration++;
      this.closeHostServers();
      return caInfo(next.cert);
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(task, task);
    this.lifecycle = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private stopNow(): void {
    clearInterval(this.renewTimer);
    this.renewTimer = undefined;
    this.listener?.stop(true);
    this.listener = null;
    this.closeHostServers();
    this.clientIpByPort.clear();
  }

  /** Force-closes every host server. Never waits, so callers stay inside the lifecycle lock quickly. */
  private closeHostServers(): void {
    const entries = [...this.hosts.values()];
    this.hosts.clear();
    for (const entry of entries) this.stopHostEntry(entry);
  }

  /** Force-stops one host server and tears down the tunnels that run through it. */
  private stopHostEntry(entry: HostEntry): void {
    void entry.server.stop(true);
    for (const front of [...this.tunnels]) {
      if (front.data.serverPort === entry.localPort) this.dropTunnel(front);
    }
  }

  private getCa(): Promise<CaMaterial> {
    if (!this.caPromise) {
      const pending = loadOrCreateCa(this.store);
      this.caPromise = pending;
      // A rejected load must not stay memoized; the next call retries.
      pending.catch(() => {
        if (this.caPromise === pending) this.caPromise = null;
      });
    }
    return this.caPromise;
  }

  private getLeafKey(): Promise<LeafKey> {
    if (!this.leafKeyPromise) {
      const pending = createLeafKey();
      this.leafKeyPromise = pending;
      pending.catch(() => {
        if (this.leafKeyPromise === pending) this.leafKeyPromise = null;
      });
    }
    return this.leafKeyPromise;
  }

  /** Returns a host entry whose leaf is valid beyond the renewal window, creating or renewing it as needed. */
  private hostEntry(host: string, port: number): Promise<HostEntry> {
    const key = `${host}:${port}`;
    const existing = this.hosts.get(key);
    if (existing && existing.expiresAt - this.clock() > LEAF_RENEW_WITHIN_MS)
      return Promise.resolve(existing);
    const inflight = this.creating.get(key);
    if (inflight) return inflight;
    const created = this.createHostEntry(key, host, port).finally(() => this.creating.delete(key));
    this.creating.set(key, created);
    return created;
  }

  private async createHostEntry(key: string, host: string, port: number): Promise<HostEntry> {
    const generation = this.caGeneration;
    const ca = await this.getCa();
    const leafKey = await this.getLeafKey();
    const cert = await issueLeafCert(ca, leafKey, host);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      http2: true,
      idleTimeout: 0,
      tls: { key: leafKey.privateKeyPem, cert: cert.toString('pem') },
      fetch: (req, srv) => this.handleRequest(req, srv, host, port),
    });
    if (generation !== this.caGeneration) {
      // CA rotated while this server was being built; it carries a stale leaf.
      void server.stop(true);
      return this.createHostEntry(key, host, port);
    }
    const entry: HostEntry = {
      host,
      port,
      server,
      localPort: server.port ?? 0,
      expiresAt: cert.notAfter.getTime(),
    };
    const previous = this.hosts.get(key);
    this.hosts.set(key, entry);
    // Drop the old leaf server immediately so it never stalls new CONNECTs.
    if (previous) this.stopHostEntry(previous);
    return entry;
  }

  private async renewExpiring(): Promise<void> {
    const due = [...this.hosts.values()].filter(
      (entry) => entry.expiresAt - this.clock() <= LEAF_RENEW_WITHIN_MS
    );
    const results = await Promise.allSettled(
      due.map((entry) => this.hostEntry(entry.host, entry.port))
    );
    for (const result of results) {
      if (result.status === 'rejected')
        logger.warn(`agy proxy leaf renewal failed: ${result.reason}`);
    }
  }

  private async handleRequest(
    req: Request,
    server: HostServer,
    host: string,
    port: number
  ): Promise<Response> {
    const url = new URL(req.url);
    const path = `${url.pathname}${url.search}`;
    const peer = server.requestIP(req);
    const sourceIp = peer ? (this.clientIpByPort.get(peer.port) ?? null) : null;
    const info: ProxiedRequestInfo = {
      host,
      method: req.method,
      path,
      headers: req.headers,
      sourceIp,
    };
    const run = this.startRecording(info);

    let body: ReadableStream<Uint8Array> | null = req.body;
    if (run && req.body) {
      const [forward, record] = req.body.tee();
      body = forward;
      new Response(record).arrayBuffer().then(
        (buffer) => run.requestBody(new Uint8Array(buffer)),
        (error: unknown) => run.fail(req.signal.aborted ? 'cancelled' : 'error', error)
      );
    }

    const authority = port === 443 ? host : `${host}:${port}`;
    let upstream: Response;
    try {
      upstream = await this.fetchImpl(`https://${authority}${path}`, {
        method: req.method,
        headers: req.headers,
        body,
        decompress: false,
        redirect: 'manual',
        proxy: false,
        signal: req.signal,
      });
    } catch (error) {
      if (req.signal.aborted) {
        await run?.fail('cancelled', error);
        return new Response(null, { status: 499 });
      }
      await run?.fail('error', error);
      return new Response('upstream request failed', { status: 502 });
    }

    if (!run)
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: upstream.headers,
      });

    run.head(upstream.status, upstream.headers);
    const responseInit = {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    };
    if (!upstream.body) {
      await run.finish();
      return new Response(null, responseInit);
    }

    const [clientBranch, recordBranch] = upstream.body.tee();
    const clientReader = clientBranch.getReader();
    const recordReader = recordBranch.getReader();
    void this.pumpRecording(run, recordReader);
    const client = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await clientReader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        await run.fail('cancelled');
        await Promise.allSettled([clientReader.cancel(reason), recordReader.cancel(reason)]);
      },
    });
    return new Response(client, responseInit);
  }

  private async pumpRecording(
    run: RecordingRun,
    reader: ReadableStreamDefaultReader<Uint8Array>
  ): Promise<void> {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        run.chunk(value);
      }
      await run.finish();
    } catch (error) {
      await run.fail('error', error);
    }
  }

  private startRecording(info: ProxiedRequestInfo): RecordingRun | null {
    try {
      const recording = this.beginRecording(info);
      return recording ? new RecordingRun(recording) : null;
    } catch (error) {
      logger.warn('agy proxy could not start recording; forwarding without it', { error });
      return null;
    }
  }

  private frontHandlers(): Bun.SocketHandler<ClientConn> {
    return {
      open: (socket) => {
        socket.data = newClientConn();
      },
      data: (socket, chunk) => {
        const conn = socket.data;
        switch (conn.phase) {
          case 'header':
            conn.head = concatBytes(conn.head, chunk);
            void this.onHeadBytes(socket);
            return;
          case 'connecting':
            conn.early.push(chunk);
            return;
          case 'tunnel':
            conn.toUpstream?.push(chunk);
            return;
          case 'closed':
            return;
        }
      },
      drain: (socket) => {
        socket.data.toClient?.flush();
      },
      close: (socket) => {
        this.closeTunnel(socket, 'client');
      },
      error: (socket, error) => {
        logger.debug(`agy proxy client socket error: ${error.message}`);
        this.closeTunnel(socket, 'client');
      },
    };
  }

  private upstreamHandlers(): Bun.SocketHandler<UpstreamData> {
    return {
      data: (socket, chunk) => {
        socket.data.front.data.toClient?.push(chunk);
      },
      drain: (socket) => {
        socket.data.front.data.toUpstream?.flush();
      },
      close: (socket) => {
        this.closeTunnel(socket.data.front, 'upstream');
      },
      error: (socket, error) => {
        logger.debug(`agy proxy upstream socket error: ${error.message}`);
        this.closeTunnel(socket.data.front, 'upstream');
      },
    };
  }

  /**
   * Tears down a tunnel after one side is gone. Bytes already queued for the surviving side
   * are written first, then that side is ended, so neither direction leaks.
   */
  private closeTunnel(front: Socket<ClientConn>, lost: 'client' | 'upstream'): void {
    const conn = front.data;
    if (conn.phase === 'closed') return;
    conn.phase = 'closed';
    this.tunnels.delete(front);
    if (conn.upstreamLocalPort !== null) this.clientIpByPort.delete(conn.upstreamLocalPort);
    conn.upstreamLocalPort = null;
    conn.upstream = null;
    if (lost === 'client') {
      conn.toClient = null;
      // toUpstream keeps its reference to the upstream socket until queued bytes drain, then ends it.
      conn.toUpstream?.finish();
    } else {
      conn.toUpstream = null;
      if (conn.toClient) conn.toClient.finish();
      else front.end();
    }
  }

  /** Drops a tunnel whose host server is gone: the client gets its FIN and the idle upstream is ended. */
  private dropTunnel(front: Socket<ClientConn>): void {
    const upstream = front.data.upstream;
    this.closeTunnel(front, 'upstream');
    upstream?.end();
  }

  private async onHeadBytes(socket: Socket<ClientConn>): Promise<void> {
    const conn = socket.data;
    const end = indexOfHeaderEnd(conn.head);
    if (end < 0) {
      if (conn.head.byteLength > MAX_CONNECT_HEADER_BYTES) {
        socket.write(plainResponse(400, 'Bad Request'));
        socket.end();
        conn.phase = 'closed';
      }
      return;
    }

    const headText = new TextDecoder().decode(conn.head.subarray(0, end));
    const rest = conn.head.subarray(end + HEADER_TERMINATOR.byteLength);
    conn.head = new Uint8Array(0);
    const [requestLine = ''] = headText.split('\r\n');
    const [method = '', authority = ''] = requestLine.split(' ');

    if (method !== 'CONNECT') {
      socket.write(plainResponse(405, 'Method Not Allowed', 'Allow: CONNECT\r\n'));
      socket.end();
      conn.phase = 'closed';
      return;
    }
    const target = parseAuthority(authority);
    if (!target) {
      socket.write(plainResponse(400, 'Bad Request'));
      socket.end();
      conn.phase = 'closed';
      return;
    }

    const intercept = isAllowedConnectTarget(target.host, target.port);
    if (!intercept && !this.mayRelay(socket.remoteAddress)) {
      logger.debug(
        `agy proxy refused CONNECT ${target.host}:${target.port} from ${socket.remoteAddress}`
      );
      socket.write(plainResponse(403, 'Forbidden'));
      socket.end();
      conn.phase = 'closed';
      return;
    }

    conn.phase = 'connecting';
    conn.clientIp = socket.remoteAddress;
    conn.relay = !intercept;
    if (rest.byteLength > 0) conn.early.push(rest);

    let upstream: Socket<UpstreamData>;
    try {
      upstream = intercept
        ? await this.connectToHostServer(socket, target)
        : await this.connectRelay(socket, target);
    } catch (error) {
      const refused = error instanceof RelayRefusedError;
      const message = error instanceof Error ? error.message : String(error);
      if (refused) logger.debug(`agy proxy refused relay to ${target.host}: ${message}`);
      else logger.warn(`agy proxy could not set up tunnel to ${target.host}: ${message}`);
      if (conn.phase === 'connecting') {
        socket.write(refused ? plainResponse(403, 'Forbidden') : plainResponse(502, 'Bad Gateway'));
        socket.end();
      }
      conn.phase = 'closed';
      return;
    }

    if (conn.phase !== 'connecting') {
      // Client went away while the upstream connected.
      upstream.end();
      return;
    }
    conn.upstream = upstream;
    if (intercept) {
      conn.upstreamLocalPort = upstream.localPort;
      if (conn.clientIp) this.clientIpByPort.set(upstream.localPort, conn.clientIp);
    } else {
      logger.info(`agy proxy relaying ${conn.clientIp} -> ${target.host}:${target.port}`);
    }
    conn.toUpstream = new Pipe(upstream, socket);
    conn.toClient = new Pipe(socket, upstream);
    socket.write(CONNECTION_ESTABLISHED);
    conn.phase = 'tunnel';
    this.tunnels.add(socket);
    for (const chunk of conn.early) conn.toUpstream.push(chunk);
    conn.early = [];
  }

  private async connectToHostServer(
    front: Socket<ClientConn>,
    target: { host: string; port: number }
  ): Promise<Socket<UpstreamData>> {
    const entry = await this.hostEntry(target.host, target.port);
    front.data.serverPort = entry.localPort;
    return Bun.connect<UpstreamData>({
      hostname: '127.0.0.1',
      port: entry.localPort,
      data: { front },
      socket: this.upstreamHandlers(),
    });
  }

  /** Opens an opaque TCP connection to a non-Google target. TLS is never terminated and nothing is recorded. */
  private async connectRelay(
    front: Socket<ClientConn>,
    target: { host: string; port: number }
  ): Promise<Socket<UpstreamData>> {
    const addresses = await resolveRelayTargets(target.host, this.resolveHost);
    if (addresses.length === 0) {
      throw new RelayRefusedError(
        `${target.host} only resolves to link-local, multicast or reserved addresses`
      );
    }
    let lastError: unknown;
    for (const hostname of addresses) {
      try {
        return await Bun.connect<UpstreamData>({
          hostname,
          port: target.port,
          data: { front },
          socket: this.upstreamHandlers(),
        });
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private applyRelayPolicy(settings: AgyProxySettings): void {
    this.relayClients = settings.passthroughEnabled
      ? buildClientAllowList(settings.passthroughAllowedClients)
      : null;
  }

  private mayRelay(clientIp: string | null): boolean {
    return (
      this.relayClients !== null &&
      clientIp !== null &&
      isClientAllowed(this.relayClients, clientIp)
    );
  }
}
