#!/usr/bin/env bun
/**
 * Captures an unmodified request from the latest Claude Code CLI (resolved
 * through mise) without forwarding it upstream, then diffs the captured
 * fingerprint surface against the hardcoded Claude-masking constants.
 *
 * Used by the `update-claude-masking` skill. Writes the sanitized capture to
 * `.dev-data/claude-code-capture.json` (gitignored). Credentials are copied
 * into an isolated temporary config dir so user settings (base URL, API key,
 * model overrides) cannot alter the captured request, and are deleted with
 * the temp dir when the script exits.
 *
 * The CLI is launched interactively under a PTY with
 * `--exclude-dynamic-system-prompt-sections` and auto-memory disabled so
 * per-machine sections (cwd, env info, memory paths, git status) stay out of
 * `system[]`; the remaining `system[]` blocks are the static text the masking
 * pipeline needs to match. The server replies 400 and never forwards
 * anything, so no API request reaches Anthropic and no tokens are spent.
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { buildBillingHeaderText } from '../packages/backend/src/transformers/oauth/masking/cc-billing';
import {
  CC_VERSION,
  REQUIRED_BETAS,
} from '../packages/backend/src/transformers/oauth/masking/cc-constants';
import { getStainlessHeaders } from '../packages/backend/src/transformers/oauth/masking/cc-headers';
import { injectClaudeCodeIdentity } from '../packages/backend/src/transformers/oauth/masking/cc-identity';
import { injectClaudeCodeMetadata } from '../packages/backend/src/transformers/oauth/masking/cc-metadata';
import { CC_TOOL_REFERENCE } from '../packages/backend/src/transformers/oauth/masking/cc-reference-tools';

const OUT_PATH = resolve(import.meta.dir, '../.dev-data/claude-code-capture.json');
const TIMEOUT_MS = 45_000;
const PRESERVED_GATED_TOOLS: Record<string, true> = {
  WebFetch: true,
  WebSearch: true,
};
const IGNORED_CAPTURED_HEADERS: Record<string, true> = {
  accept: true,
  'accept-encoding': true,
  connection: true,
  'content-length': true,
  'content-type': true,
  host: true,
  'anthropic-version': true,
  'anthropic-beta': true,
};

const CapturedBodySchema = z
  .object({
    model: z.string().optional(),
    system: z.array(z.unknown()).optional(),
    tools: z.array(z.unknown()).optional(),
    messages: z.array(z.unknown()).optional(),
    metadata: z.unknown().optional(),
    max_tokens: z.unknown().optional(),
    thinking: z.unknown().optional(),
    context_management: z.unknown().optional(),
    output_config: z.unknown().optional(),
  })
  .passthrough();
type CapturedBody = z.infer<typeof CapturedBodySchema>;

const SystemEntrySchema = z.union([z.string(), z.object({ text: z.string() }).passthrough()]);
const ToolSchema = z
  .object({
    name: z.string(),
    input_schema: z
      .object({ required: z.array(z.string()).optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();
const MessageSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(z.unknown())]).optional(),
  })
  .passthrough();
const TextBlockSchema = z.object({ type: z.string(), text: z.string().optional() }).passthrough();

interface CapturedRequest {
  path: string;
  headers: Record<string, string>;
  body: CapturedBody;
}

function parseArgs(): { version?: string; out: string } {
  let version: string | undefined;
  let out = OUT_PATH;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--version') {
      version = args[++i];
      if (!version) throw new Error('--version requires a value');
    } else if (args[i] === '--out') {
      out = resolve(args[++i] ?? '');
    } else {
      throw new Error(`Unknown argument: ${args[i]}`);
    }
  }
  return { version, out };
}

function miseLatestClaudeCode(): string {
  const result = Bun.spawnSync(['mise', 'latest', 'claude-code'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `mise latest claude-code failed (exit ${result.exitCode}): ${result.stderr.toString().trim()}`
    );
  }
  const version = result.stdout.toString().trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Unexpected mise latest claude-code output: ${JSON.stringify(version)}`);
  }
  return version;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function killProcessTree(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {}
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

async function captureRequest(version: string): Promise<CapturedRequest> {
  const {
    promise: capturedPromise,
    resolve: resolveCaptured,
    reject: rejectCaptured,
  } = Promise.withResolvers<CapturedRequest>();
  let done = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/v1/')) {
        return new Response('capture-only', { status: 404 });
      }
      const raw = await request.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const parsedBody = CapturedBodySchema.safeParse(parsed);
      const body = parsedBody.success ? parsedBody.data : undefined;
      const isMainMessagesRequest =
        body !== undefined &&
        url.pathname === '/v1/messages' &&
        (body.tools?.length ?? 0) > 0 &&
        (body.system?.length ?? 0) > 0;
      if (isMainMessagesRequest && !done) {
        done = true;
        resolveCaptured({
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(request.headers.entries()),
          body,
        });
      }
      return Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'local capture stopped request' },
        },
        { status: 400 }
      );
    },
  });

  const root = await mkdtemp(join(tmpdir(), 'plexus-cc-capture-'));
  const workDir = join(root, 'work');
  const configDir = join(root, 'config');
  let procPid: number | undefined;
  try {
    await mkdir(workDir);
    await mkdir(configDir, { mode: 0o700 });

    const credsPath = join(homedir(), '.claude', '.credentials.json');
    try {
      const creds = await readFile(credsPath);
      const copiedCredsPath = join(configDir, '.credentials.json');
      await writeFile(copiedCredsPath, creds, { mode: 0o600 });
      await chmod(copiedCredsPath, 0o600);
    } catch (error) {
      if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {
        throw new Error(
          `Claude Code credentials not found at ${credsPath} and CLAUDE_CODE_OAUTH_TOKEN is unset: ${String(error)}`
        );
      }
    }

    const realWorkDir = (await Bun.$`realpath ${workDir}`.text()).trim();
    await writeFile(
      join(configDir, '.claude.json'),
      JSON.stringify({
        hasCompletedOnboarding: true,
        numStartups: 1,
        projects: { [realWorkDir]: { hasTrustDialogAccepted: true } },
      })
    );

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (
        [
          'AIHOME_CLAUDE_API_KEY',
          'CLAUDECODE',
          'CLAUDE_AGENT_SDK_VERSION',
          'ANTHROPIC_API_KEY',
          'ANTHROPIC_AUTH_TOKEN',
          'ANTHROPIC_BASE_URL',
          'CLAUDE_CODE_OAUTH_TOKEN',
        ].includes(key)
      ) {
        continue;
      }
      env[key] = value;
    }
    Object.assign(env, {
      HOME: root,
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      TERM: 'xterm-256color',
    });
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }

    const command = [
      'mise',
      'exec',
      `claude-code@${version}`,
      '--',
      'claude',
      '--setting-sources',
      shellQuote(''),
      '--exclude-dynamic-system-prompt-sections',
      shellQuote('Reply with OK.'),
    ].join(' ');
    const proc = Bun.spawn(['script', '-qefc', command, '/dev/null'], {
      cwd: workDir,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true,
    });
    procPid = proc.pid;
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();

    const timeout = setTimeout(() => {
      rejectCaptured(new Error(`Timed out after ${TIMEOUT_MS}ms waiting for Claude Code request`));
    }, TIMEOUT_MS);

    try {
      const captured = await capturedPromise;
      killProcessTree(proc.pid);
      await Promise.race([proc.exited, Bun.sleep(2000)]);
      return captured;
    } catch (error) {
      killProcessTree(proc.pid);
      await Promise.race([proc.exited, Bun.sleep(500)]);
      const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
      throw new Error(
        `${String(error)}\nClaude stdout:\n${stdout.slice(-2000)}\nClaude stderr:\n${stderr.slice(-2000)}`
      );
    } finally {
      clearTimeout(timeout);
      await server.stop(true);
    }
  } finally {
    if (procPid !== undefined) killProcessTree(procPid);
    await rm(root, { recursive: true, force: true });
  }
}

function firstUserCandidates(body: CapturedBody, prompt: string): Record<string, string> {
  const out: Record<string, string> = { prompt };
  for (const rawMessage of body.messages ?? []) {
    const parsed = MessageSchema.safeParse(rawMessage);
    if (!parsed.success || parsed.data.role !== 'user') continue;
    const content = parsed.data.content;
    if (typeof content === 'string') {
      out.contentString = content;
      return out;
    }
    if (!Array.isArray(content)) return out;
    const textBlocks: string[] = [];
    for (const rawBlock of content) {
      const block = TextBlockSchema.safeParse(rawBlock);
      if (block.success && block.data.type === 'text' && block.data.text !== undefined) {
        textBlocks.push(block.data.text);
      }
    }
    if (textBlocks[0] !== undefined) out.firstTextBlock = textBlocks[0];
    if (textBlocks.length > 0) {
      out.joinedTextBlocks = textBlocks.join('\n\n');
      out.concatenatedTextBlocks = textBlocks.join('');
      out.lastTextBlock = textBlocks[textBlocks.length - 1]!;
    }
    out.jsonContent = JSON.stringify(content);
    return out;
  }
  return out;
}

function computeSuffixHash(text: string, version: string): string {
  const chars = [4, 7, 20].map((index) => text[index] ?? '0').join('');
  return createHash('sha256').update(`59cf53e54c78${chars}${version}`).digest('hex').slice(0, 3);
}

function systemEntryText(entry: unknown): string {
  const parsed = SystemEntrySchema.safeParse(entry);
  if (!parsed.success) return '';
  return typeof parsed.data === 'string' ? parsed.data : parsed.data.text;
}

function parseBillingHeader(system: readonly unknown[]): string | undefined {
  for (const entry of system) {
    const text = systemEntryText(entry);
    if (text.startsWith('x-anthropic-billing-header:')) return text;
  }
  return undefined;
}

function metadataUserIdKeys(body: CapturedBody): string[] {
  const metadata = z.object({ user_id: z.string() }).passthrough().safeParse(body.metadata);
  if (!metadata.success) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata.data.user_id);
  } catch {
    return [];
  }
  const userId = z.record(z.string(), z.unknown()).safeParse(parsed);
  return userId.success ? Object.keys(userId.data).sort() : [];
}

async function main(): Promise<void> {
  const { version: requestedVersion, out } = parseArgs();
  const latestVersion = requestedVersion ?? miseLatestClaudeCode();
  const captured = await captureRequest(latestVersion);
  const capturedHeaders = { ...captured.headers };
  for (const key of ['authorization', 'cookie', 'x-api-key', 'proxy-authorization']) {
    delete capturedHeaders[key];
  }

  const body = captured.body;
  const userAgent = String(captured.headers['user-agent'] ?? '');
  const cliVersion = latestVersion;
  const capturedBetas = String(captured.headers['anthropic-beta'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const capturedTools: Record<string, string[]> = {};
  for (const rawTool of body.tools ?? []) {
    const parsed = ToolSchema.safeParse(rawTool);
    if (!parsed.success) continue;
    const required = [...new Set(parsed.data.input_schema?.required ?? [])].sort();
    capturedTools[parsed.data.name] = required;
  }
  const rawSystem = body.system ?? [];
  const systemTexts = rawSystem.map(systemEntryText);

  const billingHeader = parseBillingHeader(rawSystem);
  const billingMatch = billingHeader?.match(/cc_version=([^;]+);/);
  const capturedCcVersion = billingMatch?.[1];
  const capturedEntrypoint = billingHeader?.match(/cc_entrypoint=([^;]+);/)?.[1];
  const hasCch = billingHeader?.includes('cch=') ?? false;
  const suffixMatch = capturedCcVersion?.match(
    new RegExp(`^${cliVersion.replaceAll('.', '\\.')}\\.([0-9a-f]{3})$`)
  );
  const capturedSuffix = suffixMatch?.[1];
  const currentBillingText = buildBillingHeaderText({ messages: body.messages ?? [] });
  const currentEntrypoint = currentBillingText.match(/cc_entrypoint=([^;]+);/)?.[1];
  const currentBillingHasCch = currentBillingText.includes('cch=');
  const currentBillingSuffix = currentBillingText.match(/cc_version=[^;]*\.([0-9a-f]{3});/)?.[1];
  const currentIdentity = injectClaudeCodeIdentity({ system: [], messages: [] });
  const currentSystem: unknown[] = Array.isArray(currentIdentity.system)
    ? currentIdentity.system
    : [];
  const currentIdentityText =
    currentSystem[1] !== undefined ? systemEntryText(currentSystem[1]) : '';
  const currentStaticPrompt =
    currentSystem[2] !== undefined ? systemEntryText(currentSystem[2]) : '';
  const capturedIdentityText = systemTexts[1] ?? '';
  const capturedStaticPrompt = systemTexts.slice(2).join('\n\n');

  const candidates = firstUserCandidates(body, 'Reply with OK.');
  const matchedCandidates =
    capturedSuffix === undefined
      ? []
      : Object.entries(candidates)
          .filter(([, text]) => computeSuffixHash(text, cliVersion) === capturedSuffix)
          .map(([name]) => name);
  const currentFingerprintMatches = currentBillingSuffix === capturedSuffix;

  const capturedHeaderNames = Object.keys(capturedHeaders).sort();
  const currentHeaders = getStainlessHeaders();
  const appHeaderNames = capturedHeaderNames.filter((name) => !IGNORED_CAPTURED_HEADERS[name]);
  const currentHeaderNames = Object.keys(currentHeaders).sort();
  const missingHeaders = appHeaderNames.filter((name) => !currentHeaderNames.includes(name));
  const extraHeaders = currentHeaderNames.filter((name) => !appHeaderNames.includes(name));

  const capturedToolNames = Object.keys(capturedTools).sort();
  const currentToolNames = Object.keys(CC_TOOL_REFERENCE).sort();
  const missingTools = capturedToolNames.filter((name) => !(name in CC_TOOL_REFERENCE));
  const staleTools = currentToolNames.filter(
    (name) => !(name in capturedTools) && !PRESERVED_GATED_TOOLS[name]
  );
  const shapeDrift = capturedToolNames
    .filter((name) => name in CC_TOOL_REFERENCE)
    .filter((name) => {
      const a = [...CC_TOOL_REFERENCE[name]!].sort();
      const b = capturedTools[name]!;
      return a.length !== b.length || a.some((v, i) => v !== b[i]);
    })
    .map((name) => ({
      name,
      current: [...CC_TOOL_REFERENCE[name]!].sort(),
      captured: capturedTools[name]!,
    }));

  const missingBetas = capturedBetas.filter((beta) => !REQUIRED_BETAS.includes(beta));
  const staleBetas = REQUIRED_BETAS.filter((beta) => !capturedBetas.includes(beta));
  const metadataKeys = metadataUserIdKeys(body);
  const currentMetadataKeys = metadataUserIdKeys(injectClaudeCodeMetadata({}));

  const report = {
    capturedVersion: cliVersion,
    capturedAt: new Date().toISOString(),
    requestPath: captured.path,
    requestBytes: JSON.stringify(body).length,
    model: body.model,
    userAgent,
    headers: capturedHeaders,
    betas: capturedBetas,
    billing: {
      header: billingHeader,
      ccVersion: capturedCcVersion,
      entrypoint: capturedEntrypoint,
      hasCchField: hasCch,
      suffix: capturedSuffix,
      fingerprintMatchesCandidates: matchedCandidates,
      currentBillingHeader: currentBillingText,
      currentFingerprintMatches,
    },
    metadataUserIdKeys: metadataKeys,
    systemBlockLengths: systemTexts.map((text) => text.length),
    toolNames: capturedToolNames,
    toolRequired: capturedTools,
    drift: {
      ccVersion: { current: CC_VERSION, captured: cliVersion },
      betas: { missing: missingBetas, stale: staleBetas },
      headers: {
        captured: appHeaderNames,
        current: currentHeaderNames,
        missing: missingHeaders,
        extra: extraHeaders,
        stainlessPackageVersion: {
          current: currentHeaders['x-stainless-package-version'],
          captured: capturedHeaders['x-stainless-package-version'],
        },
      },
      billing: {
        entrypoint: { current: currentEntrypoint, captured: capturedEntrypoint },
        hasCchField: { current: currentBillingHasCch, captured: hasCch },
        fingerprintMatch: {
          ok: currentFingerprintMatches,
          candidates: matchedCandidates,
          currentSuffix: currentBillingSuffix,
          capturedSuffix,
        },
      },
      system: {
        identity: {
          equal: capturedIdentityText === currentIdentityText,
          capturedLength: capturedIdentityText.length,
          currentLength: currentIdentityText.length,
        },
        staticPrompt: {
          equal: capturedStaticPrompt === currentStaticPrompt,
          capturedLength: capturedStaticPrompt.length,
          currentLength: currentStaticPrompt.length,
        },
      },
      metadata: {
        currentKeys: currentMetadataKeys,
        capturedKeys: metadataKeys,
        missing: metadataKeys.filter((k) => !currentMetadataKeys.includes(k)),
        extra: currentMetadataKeys.filter((k) => !metadataKeys.includes(k)),
      },
      tools: {
        missing: missingTools,
        stale: staleTools,
        shapeDrift,
      },
    },
  };

  const artifact = {
    ...report,
    request: {
      path: captured.path,
      headers: capturedHeaders,
      body: {
        model: body.model,
        system: body.system,
        tools: body.tools,
        metadata: body.metadata,
        max_tokens: body.max_tokens,
        thinking: body.thinking,
        context_management: body.context_management,
        output_config: body.output_config,
      },
      firstUserCandidates: candidates,
    },
  };

  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(artifact, null, 2)}\n`);

  console.log(`Claude Code capture — ${cliVersion}`);
  console.log(`  user-agent: ${userAgent}`);
  console.log(`  request:    ${captured.path} (${report.requestBytes} bytes)`);
  console.log(`  model:      ${report.model}`);
  console.log(
    `  system:     ${systemTexts.length} block(s), lengths [${systemTexts.map((t) => t.length).join(', ')}]`
  );
  console.log(`  tools:      ${capturedToolNames.length}`);
  console.log(`  artifact:   ${out}`);
  console.log('');
  console.log('Drift');
  console.log(`  CC_VERSION: ${CC_VERSION} -> ${cliVersion}`);
  console.log(
    `  REQUIRED_BETAS: missing [${missingBetas.join(', ')}] stale [${staleBetas.join(', ')}]`
  );
  console.log(
    `  x-stainless-package-version: ${currentHeaders['x-stainless-package-version']} -> ${capturedHeaders['x-stainless-package-version']}`
  );
  console.log(
    `  header names: missing [${missingHeaders.join(', ')}] extra [${extraHeaders.join(', ')}]`
  );
  console.log(`  billing header: ${billingHeader}`);
  console.log(
    `  billing fingerprint: ${
      matchedCandidates.length > 0
        ? `candidates match [${matchedCandidates.join(', ')}] — current implementation ${currentFingerprintMatches ? 'MATCH' : 'MISMATCH'}`
        : `no candidate matched — tried ${Object.keys(candidates).join(', ')}`
    }`
  );
  console.log(
    `  billing cch field: current ${currentBillingHasCch ? 'adds cch=' : 'has no cch='}, captured ${hasCch ? 'has cch=' : 'has no cch='}`
  );
  console.log(
    `  system identity: ${report.drift.system.identity.equal ? 'MATCH' : `DIFFERS (${currentIdentityText.length} -> ${capturedIdentityText.length})`}`
  );
  console.log(
    `  system prompt:   ${report.drift.system.staticPrompt.equal ? 'MATCH' : `DIFFERS (${currentStaticPrompt.length} -> ${capturedStaticPrompt.length})`}`
  );
  console.log(
    `  metadata.user_id keys: missing [${report.drift.metadata.missing.join(', ')}] extra [${report.drift.metadata.extra.join(', ')}]`
  );
  console.log(`  tools: missing [${missingTools.join(', ')}] stale [${staleTools.join(', ')}]`);
  if (shapeDrift.length > 0) {
    console.log(
      `  tool required-shape drift: ${shapeDrift
        .map(
          (d) => `${d.name} (current [${d.current.join(', ')}] captured [${d.captured.join(', ')}])`
        )
        .join('; ')}`
    );
  }
}

await main();
