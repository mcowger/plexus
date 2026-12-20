import { type ChildProcess, spawn as nodeSpawn } from 'child_process';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';

import { deriveDevPort } from './dev-port-allocator';
import {
  buildFrpcArgs,
  buildFrpcEndpoint,
  DEFAULT_FRPC_SERVER_PORT,
  getRepositoryName,
  isFrpcAvailable,
  removeFrpcUrlFile,
  writeFrpcUrlFile,
} from './frpc';

// --- Dev defaults (only applied when not already set in environment) ---

const dirName = basename(process.cwd());

// Tracks the mtime of the saved backup we last restored, so startup can
// detect a fresher backup (e.g. after `bun run prep-dev:save`) and re-restore
// it even when the dev DB already exists.
const DEV_DATA_PATH = process.env.PLEXUS_DEV_DATA_PATH ?? '.dev-data';
const SAVED_BACKUP_FILE = resolve(DEV_DATA_PATH, 'backup.tar.gz');
const RESTORE_MARKER_FILE = join(tmpdir(), `plexus-${dirName}.restored-backup`);

function savedBackupIsNewerThanLastRestore(): boolean {
  if (!existsSync(SAVED_BACKUP_FILE) || !existsSync(RESTORE_MARKER_FILE)) return false;
  const backupMtime = statSync(SAVED_BACKUP_FILE).mtimeMs;
  const lastRestoredMtime = Number(readFileSync(RESTORE_MARKER_FILE, 'utf8').trim());
  return Number.isFinite(lastRestoredMtime) && backupMtime > lastRestoredMtime;
}

function writeRestoreMarker() {
  if (!existsSync(SAVED_BACKUP_FILE)) return;
  writeFileSync(RESTORE_MARKER_FILE, String(statSync(SAVED_BACKUP_FILE).mtimeMs));
}

function readOptionValue(args: string[], index: number, option: string) {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(`Missing value for ${option}`);
    process.exit(1);
  }
  return value;
}

let profileMode = false;
let noOpen = false;

function sqlitePathFromDatabaseUrl(databaseUrl: string): string | null {
  if (!databaseUrl.startsWith('sqlite://')) return null;
  return databaseUrl.slice('sqlite://'.length);
}

function devDatabaseMissing(): boolean {
  if (process.env.PLEXUS_POSTGRES_DRIVER === 'pglite') {
    return !existsSync(process.env.PLEXUS_PGLITE_DATA_DIR!);
  }
  const dbPath = sqlitePathFromDatabaseUrl(process.env.DATABASE_URL!);
  return dbPath ? !existsSync(dbPath) : false;
}

type DevDataSource = 'saved-backup' | 'staging';

// Auto-populate: a fresh dev DB is loaded from the saved backup, else from
// staging (downloaded and saved first). An existing DB is only reloaded when the
// saved backup is newer than the last restore. Only the per-worktree database
// this script creates is ever populated; a user-supplied DATABASE_URL or
// PLEXUS_PGLITE_DATA_DIR is left alone.
function pickDevDataSource(usingDefaultDb: boolean): DevDataSource | null {
  if (!usingDefaultDb) return null;
  if (devDatabaseMissing()) {
    if (existsSync(SAVED_BACKUP_FILE)) return 'saved-backup';
    return process.env.PLEXUS_STAGING_URL && process.env.PLEXUS_STAGING_ADMIN_KEY
      ? 'staging'
      : null;
  }
  return savedBackupIsNewerThanLastRestore() ? 'saved-backup' : null;
}

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === undefined) break;

  if (arg === '--profile') {
    profileMode = true;
  } else if (arg === '--no-open') {
    noOpen = true;
  } else if (arg.startsWith('DATABASE_URL=')) {
    process.env.DATABASE_URL = arg.slice('DATABASE_URL='.length);
  } else if (arg.startsWith('PORT=')) {
    process.env.PORT = arg.slice('PORT='.length);
  } else if (arg.startsWith('ADMIN_KEY=')) {
    process.env.ADMIN_KEY = arg.slice('ADMIN_KEY='.length);
  } else if (arg === '--database-url') {
    process.env.DATABASE_URL = readOptionValue(process.argv, i, arg);
    i++;
  } else if (arg.startsWith('--database-url=')) {
    process.env.DATABASE_URL = arg.slice('--database-url='.length);
  } else if (arg === '--port') {
    process.env.PORT = readOptionValue(process.argv, i, arg);
    i++;
  } else if (arg.startsWith('--port=')) {
    process.env.PORT = arg.slice('--port='.length);
  } else if (arg === '--admin-key') {
    process.env.ADMIN_KEY = readOptionValue(process.argv, i, arg);
    i++;
  } else if (arg.startsWith('--admin-key=')) {
    process.env.ADMIN_KEY = arg.slice('--admin-key='.length);
  } else {
    console.error(`Unknown option: ${arg}`);
    console.error('Usage: bun run dev [DATABASE_URL=...] [PORT=...] [ADMIN_KEY=...]');
    console.error(
      '   or: bun run dev [--database-url ...] [--port ...] [--admin-key ...] [--no-open] [--profile]'
    );
    process.exit(1);
  }
}

// Stable port derived from the worktree directory name, range 10000-19999.
// Two worktrees running simultaneously will land on different ports automatically.
// Override with: PORT=4000 bun run dev
if (!process.env.PORT) {
  process.env.PORT = deriveDevPort(process.cwd(), 'dev');
}

// Per-worktree database — persists across restarts, isolated per branch.
// PGlite: PLEXUS_POSTGRES_DRIVER=pglite bun run dev
// Postgres: DATABASE_URL=postgresql://... bun run dev
const usingDefaultDb = !process.env.DATABASE_URL && !process.env.PLEXUS_PGLITE_DATA_DIR;
if (!process.env.DATABASE_URL) {
  if (process.env.PLEXUS_POSTGRES_DRIVER === 'pglite') {
    if (!process.env.PLEXUS_PGLITE_DATA_DIR) {
      process.env.PLEXUS_PGLITE_DATA_DIR = join(tmpdir(), `plexus-${dirName}.pglite`);
    }
    // Placeholder URL — dialect detection requires postgres://, actual storage is PLEXUS_PGLITE_DATA_DIR
    process.env.DATABASE_URL = 'postgres://localhost/plexus';
  } else {
    process.env.DATABASE_URL = `sqlite://${join(tmpdir(), `plexus-${dirName}.db`)}`;
  }
}

const devDataSource = pickDevDataSource(usingDefaultDb);

// Dev-only admin key.
// Override with: ADMIN_KEY=secret bun run dev
if (!process.env.ADMIN_KEY) {
  process.env.ADMIN_KEY = 'password';
}

// --- Port availability check ---

await new Promise<void>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', () =>
    reject(
      new Error(
        `Port ${process.env.PORT} is already in use. Is another worktree running? Override with: PORT=<number> bun run dev`
      )
    )
  );
  probe.once('listening', () => probe.close(() => resolve()));
  probe.listen(parseInt(process.env.PORT!));
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});

// --- PID file ---
// Written so that clear-dev.ts can send SIGUSR1 to trigger a backend restart.

const PID_FILE = join(tmpdir(), `plexus-${dirName}.pid`);
writeFileSync(PID_FILE, String(process.pid));
removeFrpcUrlFile(dirName);

// --- Startup ---

const BACKEND_DIR = join(process.cwd(), 'packages/backend');
const FRONTEND_DIR = join(process.cwd(), 'packages/frontend');

const WIN = process.platform === 'win32';

const childPgids: number[] = [];
let isShuttingDown = false;
let frpcProcess: ChildProcess | undefined;

function spawnManaged(
  command: string,
  args: string[],
  cwd: string,
  options: { detached?: boolean } = {}
): ChildProcess {
  const detached = options.detached ?? true;
  const proc = nodeSpawn(command, args, {
    cwd,
    env: { ...process.env },
    stdio: 'inherit',
    detached,
    ...(WIN ? { shell: true } : {}),
  });
  proc.on('error', (error) => {
    console.error(`[${command}] ${error.message}`);
  });
  if (proc.pid && detached) childPgids.push(proc.pid);
  return proc;
}

function killAll() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  removeFrpcUrlFile(dirName);

  if (frpcProcess?.pid) {
    try {
      process.kill(frpcProcess.pid, WIN ? undefined : 'SIGTERM');
    } catch {
      // already dead
    }
  }

  for (const pgid of childPgids) {
    try {
      if (WIN) {
        process.kill(pgid);
      } else {
        process.kill(-pgid, 'SIGKILL');
      }
    } catch {
      // already dead
    }
  }

  try {
    unlinkSync(PID_FILE);
  } catch {}
}

process.on('exit', killAll);

function startFrpc() {
  if (!isFrpcAvailable()) {
    console.log('[frpc] Tunnel disabled: frpc is not available on PATH.');
    return;
  }

  const serverAddr = process.env.FRPC_SERVER_ADDR;
  const token = process.env.FRPC_AUTH_TOKEN;
  if (!serverAddr && !token) {
    console.log('[frpc] Tunnel disabled: FRPC_SERVER_ADDR and FRPC_AUTH_TOKEN are not set.');
    return;
  }
  if (!serverAddr || !token) {
    console.warn('[frpc] Tunnel disabled: set both FRPC_SERVER_ADDR and FRPC_AUTH_TOKEN.');
    return;
  }

  const serverPort = Number(process.env.FRPC_SERVER_PORT ?? DEFAULT_FRPC_SERVER_PORT);
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    console.error(
      `[frpc] Tunnel disabled: invalid FRPC_SERVER_PORT "${process.env.FRPC_SERVER_PORT}".`
    );
    return;
  }

  const repositoryName = getRepositoryName(process.cwd());
  const worktreeName = basename(process.cwd());
  const { subdomain, url: publicUrl } = buildFrpcEndpoint(
    repositoryName,
    worktreeName,
    process.env.FRPC_SUBDOMAIN_HOST
  );
  const args = buildFrpcArgs({
    serverAddr,
    serverPort,
    token,
    proxyName: subdomain,
    localPort: Number(process.env.PORT),
    subdomain,
  });

  if (publicUrl) {
    writeFrpcUrlFile(publicUrl, dirName);
  }

  console.log(`[frpc] Starting tunnel for subdomain: ${subdomain}`);
  const proc = spawnManaged('frpc', args, process.cwd(), { detached: false });
  frpcProcess = proc;
  proc.on('error', () => removeFrpcUrlFile(dirName));
  proc.on('exit', (code, signal) => {
    if (frpcProcess === proc) frpcProcess = undefined;
    removeFrpcUrlFile(dirName);
    if (!isShuttingDown && code !== 0) {
      console.error(`[frpc] Tunnel exited with ${signal ? `signal ${signal}` : `code ${code}`}.`);
    }
  });
  console.log(`[frpc] ${publicUrl ? `URL=${publicUrl}` : `Subdomain=${subdomain}`}`);
}

console.log('Starting Plexus Dev Stack...');
console.log(`  PORT:         ${process.env.PORT}`);
if (process.env.PLEXUS_POSTGRES_DRIVER === 'pglite') {
  console.log(`  DB Driver:    PGlite`);
  console.log(`  DB Data Dir:  ${process.env.PLEXUS_PGLITE_DATA_DIR}`);
} else {
  console.log(`  DATABASE_URL: ${process.env.DATABASE_URL}`);
}
console.log(`  ADMIN_KEY:    ${process.env.ADMIN_KEY}`);

// --- Profile mode: CPU profiling without watcher ---

if (profileMode) {
  const profDir = join(process.cwd(), '.prof');
  console.log('\n--- PROFILE MODE: CPU profiling enabled ---');
  console.log(`Profiles will be written to: ${profDir}`);
  console.log('  - CPU profiling (100μs interval for higher precision)');
  console.log('Press Ctrl+C to stop profiling.\n');

  await new Promise<void>((resolve, reject) => {
    const proc = nodeSpawn(
      'bun',
      [
        'run',
        '--cpu-prof',
        '--cpu-prof-md',
        '--cpu-prof-interval=100',
        '--cpu-prof-dir',
        profDir,
        'src/index.ts',
      ],
      {
        cwd: BACKEND_DIR,
        env: { ...process.env },
        stdio: 'inherit',
      }
    );
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Backend exited with code ${code}`));
    });
    proc.on('error', reject);
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
  process.exit(0);
}

function spawnBackend(): ChildProcess {
  return spawnManaged('bun', ['run', '--watch', '--no-clear-screen', 'src/index.ts'], BACKEND_DIR);
}

let backend = spawnBackend();

console.log('[Frontend] Starting builder (watch mode)...');
const frontend = spawnManaged('bun', ['run', 'dev'], FRONTEND_DIR);

console.log(`Backend: http://localhost:${process.env.PORT}`);
console.log('Watching for changes...');

// --- Auto-open browser (unless --no-open) ---

function openBrowser(url: string) {
  try {
    if (process.platform === 'win32') {
      nodeSpawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      const child = nodeSpawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
    }
  } catch {
    // Silently ignore if browser opener is not available
  }
}

async function runPrepDev(args: string[]): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const proc = nodeSpawn('bun', ['run', 'prep-dev', ...args], {
    cwd: process.cwd(),
    // Target *this* server explicitly; Bun reloads .env fresh per process.
    env: { ...process.env, PLEXUS_PORT: process.env.PORT },
    stdio: 'inherit',
  });
  proc.on('close', (code) =>
    code === 0
      ? resolve()
      : reject(new Error(`${['prep-dev', ...args].join(' ')} exited with code ${code}`))
  );
  proc.on('error', reject);
  return promise;
}

async function populateDevData(source: DevDataSource): Promise<void> {
  console.log(`\n[populate] Waiting for server at http://localhost:${process.env.PORT}...`);
  await waitForServer();
  if (source === 'staging') {
    console.log('[populate] No saved backup. Downloading one from staging...\n');
    await runPrepDev(['--save']);
  } else {
    console.log('[populate] Loading dev data from the saved backup...\n');
  }
  await runPrepDev([]);
  writeRestoreMarker();
  // The restore restarts the backend, so wait for it to come back up.
  console.log('[populate] Waiting for server to restart after restore...');
  await waitForServer();
  console.log('[populate] Dev data loaded.\n');
}

(async () => {
  if (devDataSource) {
    try {
      await populateDevData(devDataSource);
    } catch (err) {
      console.error(`[populate] ${err instanceof Error ? err.message : err}`);
    }
  } else if (!usingDefaultDb) {
    console.log(
      '[populate] Using a user-supplied database (DATABASE_URL / PLEXUS_PGLITE_DATA_DIR). Skipping auto-populate.'
    );
  } else if (devDatabaseMissing()) {
    console.log(
      `[populate] No dev data source (${SAVED_BACKUP_FILE}, or PLEXUS_STAGING_URL + PLEXUS_STAGING_ADMIN_KEY). Starting with an empty database.`
    );
  } else {
    console.log('[populate] Existing dev database is up to date. Skipping restore.');
  }

  if (noOpen) return;
  try {
    await waitForServer();
    const url = `http://localhost:${process.env.PORT}/ui/login?token=${encodeURIComponent(process.env.ADMIN_KEY!)}`;
    console.log(`[dev] Server ready. Opening browser: ${url}`);
    openBrowser(url);
  } catch (err) {
    console.error(`[dev] ${err instanceof Error ? err.message : err}. Not opening browser.`);
  }
})().catch(console.error);

// --- Wait for server ready (populate, browser, tunnel) ---

async function waitForServer(timeout = 30000): Promise<void> {
  const url = `http://localhost:${process.env.PORT}`;
  const start = Date.now();
  let consecutiveOk = 0;
  const requiredOk = 5;
  while (Date.now() - start < timeout) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        consecutiveOk++;
        if (consecutiveOk >= requiredOk) return;
      } else {
        consecutiveOk = 0;
      }
    } catch {
      consecutiveOk = 0;
    }
    await Bun.sleep(500);
  }
  throw new Error(`Server did not become ready within ${timeout / 1000}s`);
}

(async () => {
  try {
    await waitForServer();
    startFrpc();
  } catch (error) {
    console.warn(
      `[frpc] Tunnel disabled: server did not become ready (${error instanceof Error ? error.message : 'unknown error'}).`
    );
  }
})().catch(console.error);

// Keep the event loop alive. The child handles already do this, but
// the interval acts as a safety net in case Bun optimises them away.
const keepalive = setInterval(() => {}, 60000);
keepalive.unref();

// --- Signal handling ---

process.on('SIGINT', () => {
  console.log('\nStopping...');
  killAll();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\nStopping (SIGTERM)...');
  killAll();
  process.exit(0);
});

process.on('SIGHUP', () => {
  console.log('\nStopping (SIGHUP)...');
  killAll();
  process.exit(0);
});

// SIGUSR1 — kill and respawn the backend (used by clear-dev.ts after DB wipe).
// We use SIGUSR1 instead of SIGHUP because SIGHUP is the standard signal
// for "your controlling terminal went away" and should trigger shutdown.
process.on('SIGUSR1', () => {
  if (isShuttingDown) return;
  console.log('\n[dev] SIGUSR1 received — restarting backend...');
  try {
    process.kill(-backend.pid!, 'SIGKILL');
  } catch {
    // already dead
  }
  const idx = childPgids.indexOf(backend.pid!);
  if (idx >= 0) childPgids.splice(idx, 1);
  backend = spawnBackend();
  console.log('[dev] Backend restarted.');
});
