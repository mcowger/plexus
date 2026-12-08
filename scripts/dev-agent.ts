/**
 * dev-agent.ts
 *
 * Background launcher for this worktree's single dev server (`bun run dev`).
 *
 * Uses Paseo (`paseo script start/stop dev`) when this worktree is a Paseo
 * workspace, and falls back to a detached `bun run dev` process otherwise.
 * Either way the server listens on the worktree port from dev-port-allocator.ts.
 *
 * Usage:
 *   bun run dev:agent            # start/reuse the dev server & stream logs
 *   bun run dev:agent --detach   # start/reuse and return once healthy
 *   bun run dev:stop             # stop this worktree's dev server
 */

import { spawn, spawnSync } from 'child_process';
import { existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';

import { getPort } from './dev-config';
import { deriveDevPort } from './dev-port-allocator';
import { buildFrpcEndpoint, type FrpcEndpoint, getRepositoryName, isFrpcAvailable } from './frpc';
import {
  attachPaseoTerminal,
  getPaseoScriptStatus,
  isPaseoScriptAvailable,
  startPaseoScript,
  stopPaseoScript,
} from './lib/paseo';

const DEV_SCRIPT = 'dev';
const dirName = basename(process.cwd());

const rawArgs = process.argv.slice(2);
const isStop = rawArgs[0] === 'stop';
const detach = rawArgs.includes('--detach') || rawArgs.includes('--no-wait');

// Reassigned when Paseo reports the port it actually gave the `dev` service.
let port = getPort();
const ADMIN_KEY = process.env.ADMIN_KEY ?? 'password';
const CONSECUTIVE_OK = 3;
const READY_TIMEOUT_MS = 180_000;

// Process group of the detached `bun run dev` started by this launcher.
const AGENT_PID_FILE = join(tmpdir(), `plexus-dev-agent-${dirName}.pid`);
// Written by dev.ts itself, however it was started (terminal, Paseo, this launcher).
const DEV_PID_FILE = join(tmpdir(), `plexus-${dirName}.pid`);
const LOG_FILE = join(tmpdir(), `plexus-dev-${dirName}.log`);

function getFrpcEndpoint(): FrpcEndpoint | undefined {
  if (!process.env.FRPC_SERVER_ADDR || !process.env.FRPC_AUTH_TOKEN || !isFrpcAvailable()) {
    return undefined;
  }
  return buildFrpcEndpoint(
    getRepositoryName(process.cwd()),
    dirName,
    process.env.FRPC_SUBDOMAIN_HOST
  );
}

async function isHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForHealthy(): Promise<boolean> {
  const start = Date.now();
  let ok = 0;
  while (Date.now() - start < READY_TIMEOUT_MS) {
    if (await isHealthy()) {
      if (++ok >= CONSECUTIVE_OK) return true;
    } else {
      ok = 0;
    }
    await Bun.sleep(1000);
  }
  return false;
}

// Paseo keeps the dev server's output in its terminal rather than LOG_FILE.
function printReady(prefix: string, paseoTerminalId?: string) {
  const frpcEndpoint = getFrpcEndpoint();
  console.log(`\n${prefix}`);
  console.log(`PORT=${port}`);
  console.log(`ADMIN_KEY=${ADMIN_KEY}`);
  console.log(`URL=http://localhost:${port}/ui/login?token=${encodeURIComponent(ADMIN_KEY)}`);
  console.log(
    paseoTerminalId ? `LOG_COMMAND=paseo terminal capture -S ${paseoTerminalId}` : `LOG=${LOG_FILE}`
  );
  if (frpcEndpoint) {
    console.log(`FRPC_SUBDOMAIN=${frpcEndpoint.subdomain}`);
    if (frpcEndpoint.url) {
      console.log(`PROXY_URL=${frpcEndpoint.url}`);
    }
  }
}

async function followLogs(): Promise<never> {
  if (!existsSync(LOG_FILE)) process.exit(0);
  console.log(`\nAttaching to log output (${LOG_FILE}). Press Ctrl+C to detach.\n`);
  const tail = spawn('tail', ['-f', LOG_FILE], { stdio: 'inherit' });
  tail.on('exit', (code) => process.exit(code ?? 0));
  return Promise.withResolvers<never>().promise;
}

// A pid file outlives its process when dev.ts is SIGKILLed or the machine
// reboots, and the pid may since belong to an unrelated process. Only signal a
// process whose command line is still a Plexus dev server.
function isDevServerProcess(pid: number): boolean {
  const res = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return res.status === 0 && /scripts\/dev\.ts|bun run dev\b/.test(res.stdout);
}

function killFromPidFile(pidFile: string, group: boolean): boolean {
  if (!existsSync(pidFile)) return false;
  try {
    const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    if (!Number.isInteger(pid) || !isDevServerProcess(pid)) {
      console.log(`Cleaned stale pid file ${pidFile}.`);
      return false;
    }
    try {
      process.kill(group ? -pid : pid, 'SIGTERM');
    } catch {
      process.kill(pid, 'SIGTERM');
    }
    console.log(`Stopped dev process for "${dirName}" (pid ${pid}).`);
    return true;
  } catch {
    console.log(`Cleaned stale pid file ${pidFile}.`);
    return false;
  } finally {
    try {
      unlinkSync(pidFile);
    } catch {}
  }
}

// --- STOP ---

if (isStop) {
  let stopped = false;
  if (isPaseoScriptAvailable(DEV_SCRIPT) && stopPaseoScript(DEV_SCRIPT)) {
    console.log(`Stopped Paseo service "${DEV_SCRIPT}" for "${dirName}".`);
    stopped = true;
  }
  stopped = killFromPidFile(AGENT_PID_FILE, true) || stopped;
  stopped = killFromPidFile(DEV_PID_FILE, false) || stopped;
  if (!stopped) console.log(`No running dev server found for "${dirName}".`);
  process.exit(0);
}

// --- START / REUSE ---

if (await isHealthy()) {
  const paseoDev = getPaseoScriptStatus(DEV_SCRIPT);
  const paseoTerminalId = paseoDev?.lifecycle === 'running' ? paseoDev.terminalId : undefined;
  printReady(`Dev server already running on port ${port} — reusing it.`, paseoTerminalId);
  if (detach) process.exit(0);
  if (paseoTerminalId) {
    const child = attachPaseoTerminal(paseoTerminalId);
    child.on('exit', (code) => process.exit(code ?? 0));
    await Promise.withResolvers<never>().promise;
  }
  await followLogs();
}

if (isPaseoScriptAvailable(DEV_SCRIPT)) {
  console.log(`Starting Paseo service "${DEV_SCRIPT}"...`);
  const scriptPayload = startPaseoScript(DEV_SCRIPT);
  if (scriptPayload) {
    if (scriptPayload.port) port = String(scriptPayload.port);
    const expectedPort = deriveDevPort(process.cwd(), 'dev');
    if (!process.env.PORT && port !== expectedPort) {
      console.warn(
        `Warning: Paseo assigned port ${port}, expected ${expectedPort}. Restart the Paseo daemon so it re-runs worktree.servicePorts.portScript.`
      );
    }
    console.log(`Waiting for dev server to become healthy on port ${port}...`);
    if (!(await waitForHealthy())) {
      console.error(`Dev server did not respond to /health within ${READY_TIMEOUT_MS / 1000}s.`);
      if (scriptPayload.terminalId) {
        console.error(`Inspect: paseo terminal capture -S ${scriptPayload.terminalId}`);
      }
      console.error('The Paseo service is still running; stop it with: bun run dev:stop');
      process.exit(1);
    }
    printReady('Dev server ready (Paseo managed).', scriptPayload.terminalId);
    if (detach || !scriptPayload.terminalId) process.exit(0);
    console.log(
      `\nAttaching to Paseo terminal logs (terminalId: ${scriptPayload.terminalId}). Press Ctrl+C to detach.\n`
    );
    const child = attachPaseoTerminal(scriptPayload.terminalId);
    child.on('exit', (code) => process.exit(code ?? 0));
    await Promise.withResolvers<never>().promise;
  }
  console.warn('Paseo failed to start the dev server. Falling back to a direct process...');
}

const logFd = openSync(LOG_FILE, 'a');
const childProcess = spawn('bun', ['run', 'dev', '--no-open'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: port, ADMIN_KEY },
  detached: true,
  stdio: ['ignore', logFd, logFd],
});
writeFileSync(AGENT_PID_FILE, String(childProcess.pid));
childProcess.unref();

console.log(`Started dev server in background (logs: ${LOG_FILE})...`);

if (await waitForHealthy()) {
  printReady('Dev server ready.');
  if (detach) process.exit(0);
  await followLogs();
}

console.error(`Dev server did not become healthy within ${READY_TIMEOUT_MS / 1000}s. Recent log:`);
try {
  console.error(readFileSync(LOG_FILE, 'utf8').split('\n').slice(-25).join('\n'));
} catch {}
console.error(`\nInspect ${LOG_FILE} or stop with: bun run dev:stop`);
process.exit(1);
