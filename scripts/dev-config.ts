/**
 * Lightweight utility to output dev server config values (port, db path, FRP URL)
 * so that shell scripts can source them.
 *
 * Usage:
 *   bun run dev:get:port        → prints the port number
 *   bun run dev:get:db_path     → prints the database URL/path
 *   bun run dev:get:frp-url     → prints the FRP URL
 */

import { tmpdir } from 'os';
import { basename, join } from 'path';

import { deriveDevPort } from './dev-port-allocator';
import {
  buildFrpcEndpoint,
  type FrpcEndpoint,
  getFrpcUrlFilePath,
  getRepositoryName,
  isFrpcAvailable,
} from './frpc';
import { getPaseoScriptStatus } from './lib/paseo';

const dirName = basename(process.cwd());

// --- Port: explicit PORT, else the port of a running Paseo `dev` service (an
// older daemon may not have re-run servicePorts.portScript), else the
// worktree-derived port that dev.ts and Paseo's portScript use.
export function getPort(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  if (env.PORT) return env.PORT;
  const paseoDev = getPaseoScriptStatus('dev', cwd);
  if (paseoDev?.lifecycle === 'running' && paseoDev.port) return String(paseoDev.port);
  return deriveDevPort(cwd, 'dev');
}

// --- DB path (same logic as dev.ts) ---
function getDbPath(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (process.env.PLEXUS_POSTGRES_DRIVER === 'pglite') {
    const dataDir =
      process.env.PLEXUS_PGLITE_DATA_DIR ?? join(tmpdir(), `plexus-${dirName}.pglite`);
    return dataDir;
  }
  return `sqlite://${join(tmpdir(), `plexus-${dirName}.db`)}`;
}

function getFrpEndpoint(): FrpcEndpoint {
  if (!process.env.FRPC_SERVER_ADDR || !process.env.FRPC_AUTH_TOKEN) {
    throw new Error('FRP is not configured: set FRPC_SERVER_ADDR and FRPC_AUTH_TOKEN.');
  }
  if (!isFrpcAvailable()) {
    throw new Error('FRP is not available: install frpc or add it to PATH.');
  }

  return buildFrpcEndpoint(
    getRepositoryName(process.cwd()),
    dirName,
    process.env.FRPC_SUBDOMAIN_HOST
  );
}

function printFrpEndpoint(args: string[]) {
  const urlFile = getFrpcUrlFilePath(dirName);
  if (args.includes('--file')) {
    console.log(urlFile);
    return;
  }

  const endpoint = getFrpEndpoint();
  const hostname = endpoint.url ? new URL(endpoint.url).hostname : undefined;

  if (args.includes('--json')) {
    console.log(JSON.stringify({ ...endpoint, hostname: hostname ?? null, urlFile }));
    return;
  }
  if (args.includes('--subdomain')) {
    console.log(endpoint.subdomain);
    return;
  }
  if (args.includes('--hostname')) {
    if (!hostname) throw new Error('FRPC_SUBDOMAIN_HOST is not set; cannot build the hostname.');
    console.log(hostname);
    return;
  }
  if (!endpoint.url) {
    throw new Error('FRPC_SUBDOMAIN_HOST is not set; use --subdomain or configure the host.');
  }
  console.log(endpoint.url);
}

// --- CLI ---
if (import.meta.main) {
  const command = process.argv[2];
  try {
    if (command === 'port') {
      console.log(getPort());
    } else if (command === 'db_path') {
      console.log(getDbPath());
    } else if (command === 'frp_url') {
      printFrpEndpoint(process.argv.slice(3));
    } else {
      throw new Error(
        'Usage: bun run scripts/dev-config.ts <port|db_path|frp_url> [--hostname|--subdomain|--json|--file]'
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
