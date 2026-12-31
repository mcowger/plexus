import { TEST_MODEL_API_TYPES } from './commands';

export const DEFAULT_URL = 'http://localhost:4000';

interface ActionHelp {
  names: readonly string[];
  usage: string;
  summary: string;
  details?: string;
}

interface ResourceHelp {
  usage: string;
  description: string;
  actions: readonly ActionHelp[];
  notes?: readonly string[];
}

const MERGE_NOTES = [
  'Merge semantics (update, add-model, remove-model):',
  '  - PATCH ?merge=deep is the default: object and map fields merge key-by-key, so send only the entries you add or change.',
  '  - Arrays and scalars replace wholesale.',
  '  - A null value removes that field or map entry (for example {"models":{"old-model":null}}).',
  '  - --merge replace sends a plain PATCH instead: nested maps and objects in the body replace the stored values.',
  '  - put/create replace the whole record; omitted fields are reset or rejected.',
];

const SECRET_NOTES = [
  'Secrets:',
  '  GET output redacts credential fields as "[REDACTED]" unless --show-secrets is passed.',
  '  Write bodies containing "[REDACTED]" are rejected. Omit the field in a deep-merge update, or re-fetch with',
  '  --show-secrets when you need the real value for a full-record PUT.',
];

const PROVIDER_BODY = `Body fields (ProviderConfig):
  api_base_url        required  string URL, "oauth://", or a map {"api_type":"URL"}
  api_key                       string; required unless the record uses oauth://
  oauth_provider                OAuth provider id; required when api_base_url is "oauth://"
  models                        map {model_id: {pricing, access_via, type, extraBody, adapter,
                                auto_compat, maxConcurrency, pi_ai_model_id,
                                quota_cooldown_exempt}} or string[] of model ids
  quota_checker                 {type, enabled, intervalMinutes, options}
  model_autosync                {enabled, intervalMinutes}
  headers                       map of upstream request headers
  extraBody                     map merged into every upstream request body
  raw_passthrough               {enabled, base_url, auth: "bearer"|"x-api-key"|"x-goog-api-key"}
  adapter, auto_compat, compaction, cache_key_injection, pi_ai_provider, pi_ai_quirks
  display_name, enabled, disable_cooldown, discount, timeoutMs, maxConcurrency,
  messages_bearer_auth, useClaudeMasking, responses_extensions,
  stallTtfbMs, stallTtfbBytes, stallMinBps, stallWindowMs, stallGracePeriodMs`;

const ALIAS_BODY = `Body fields (ModelConfig):
  target_groups                 [{name, selector, targets}]
                                selector: random|in_order|cost|latency|usage|quota|performance|e2e_performance
                                target: {provider, model, enabled} or {alias}
  additional_aliases            string[] of extra names for this alias
  type                          text|embeddings|transcriptions|speech|image|decisions|video
  auto_targets                  {enabled, model, selector, group_name, providers, exclude_providers}
  preferred_api                 ("chat_completions"|"messages"|"gemini"|"responses")[]
  advanced                      behavior list, e.g. [{type:"inject_cache_control", enabled, tools, system, ttl}]
  metadata, pi_model, extraBody, compaction
  use_image_fallthrough, enforce_limits, sticky_session, synthetic_safeguard_approval`;

const KEY_BODY = `Body fields (KeyConfig):
  secret                        required on create; the inference credential
  comment, expiresInMinutes, defaultServiceTier
  quotas                        string[] of user-quota definition names
  quota                         legacy single-quota field (prefer quotas)
  allowedModels, allowedProviders, excludedModels, excludedProviders   string[]
  allowRawPassthrough           boolean
  allowedIps                    string[] of IPv4/IPv6, CIDR, or range rules`;

const QUOTA_BODY = `Body fields (QuotaDefinition), discriminated by type:
  type                          rolling|daily|weekly|monthly (required)
  limitType                     requests|tokens|cost (required)
  limit                         number >= 1 (required)
  duration                      required for rolling, e.g. "1h", "30m", "1d"
  allowedProviders, excludedProviders, allowedModels, excludedModels   string[]
  shared                        boolean; one pooled bucket across keys
  warnAt                        fraction in (0,1), e.g. 0.8`;

const MCP_BODY = `Body fields (McpServerConfig):
  remote_http                   {mode:"remote_http", upstream_url, enabled, headers}
  local_http                    {mode:"local_http", enabled, launcher:"bunx"|"uvx", package,
                                args, env, port, path, startup_timeout_ms, headers}`;

const RESOURCE_HELP: Record<string, ResourceHelp> = {
  providers: {
    usage: 'plexus-cli providers <action> [id] [model] [--body JSON]',
    description: 'Inspect and edit provider records.',
    actions: [
      { names: ['list'], usage: 'plexus-cli providers list', summary: 'List provider summaries.' },
      {
        names: ['get'],
        usage: 'plexus-cli providers get <id>',
        summary: 'Print one provider; credential fields are redacted unless --show-secrets.',
      },
      {
        names: ['put', 'create'],
        usage: "plexus-cli providers put|create <id> --body '{...}'",
        summary: 'Create or fully replace a provider (PUT).',
        details: PROVIDER_BODY,
      },
      {
        names: ['update'],
        usage: "plexus-cli providers update <id> --body '{...}'",
        summary: 'Partially update a provider (PATCH ?merge=deep by default).',
        details: `${PROVIDER_BODY}\n\nExample — add one model without resending the others:\n  plexus-cli providers update neuralwatt --body '{"models":{"bison-1":{"type":"decisions","access_via":["systemone"]}}}'`,
      },
      {
        names: ['add-model'],
        usage: "plexus-cli providers add-model <id> <model> [--body '{...}']",
        summary: 'Add or replace one entry in the provider models map.',
        details: `Sends PATCH ?merge=deep with {"models":{"<model>": <definition>}}. The body is the model
definition only; it defaults to {} (schema defaults apply). The provider is read first, so a
legacy string[] models list is converted to a map with every existing id preserved. Example:
  plexus-cli providers add-model neuralwatt bison-1 --body '{"type":"decisions","access_via":["systemone"]}'`,
      },
      {
        names: ['remove-model'],
        usage: 'plexus-cli providers remove-model <id> <model>',
        summary: 'Remove one entry from the provider models map.',
        details:
          'Sends PATCH ?merge=deep with {"models":{"<model>":null}}. A legacy string[] models list is read first and sent back filtered, so other models are preserved in both forms.',
      },
      {
        names: ['delete'],
        usage: 'plexus-cli providers delete <id>',
        summary: 'Delete a provider (prompts unless --yes).',
      },
      {
        names: ['fetch-models'],
        usage: 'plexus-cli providers fetch-models [id]',
        summary: 'Ask the provider for its upstream model list.',
      },
    ],
    notes: MERGE_NOTES,
  },
  aliases: {
    usage: 'plexus-cli aliases <action> [id] [--body JSON]',
    description: 'Inspect and edit model aliases (routing names).',
    actions: [
      { names: ['list'], usage: 'plexus-cli aliases list', summary: 'List aliases.' },
      { names: ['get'], usage: 'plexus-cli aliases get <id>', summary: 'Print one alias.' },
      {
        names: ['put', 'create'],
        usage: "plexus-cli aliases put|create <id> --body '{...}'",
        summary: 'Create or fully replace an alias (PUT).',
        details: ALIAS_BODY,
      },
      {
        names: ['update'],
        usage: "plexus-cli aliases update <id> --body '{...}'",
        summary: 'Partially update an alias (PATCH ?merge=deep by default).',
        details: ALIAS_BODY,
      },
      {
        names: ['delete'],
        usage: 'plexus-cli aliases delete <id>',
        summary: 'Delete one alias (prompts unless --yes).',
      },
      {
        names: ['delete-all'],
        usage: 'plexus-cli aliases delete-all',
        summary: 'Delete every alias (prompts unless --yes).',
      },
    ],
    notes: MERGE_NOTES,
  },
  keys: {
    usage: 'plexus-cli keys <action> [id] [--body JSON]',
    description: 'Inspect and edit inference API keys.',
    actions: [
      { names: ['list'], usage: 'plexus-cli keys list', summary: 'List keys.' },
      { names: ['get'], usage: 'plexus-cli keys get <id>', summary: 'Print one key.' },
      {
        names: ['put', 'create'],
        usage: "plexus-cli keys put|create <id> --body '{...}'",
        summary: 'Create or fully replace a key (PUT).',
        details: KEY_BODY,
      },
      {
        names: ['update'],
        usage: "plexus-cli keys update <id> --body '{...}'",
        summary: 'Partially update a key (PATCH ?merge=deep by default).',
        details: KEY_BODY,
      },
      {
        names: ['disable'],
        usage: 'plexus-cli keys disable <id>',
        summary: 'Disable a key (prompts unless --yes).',
      },
      {
        names: ['delete'],
        usage: 'plexus-cli keys delete <id>',
        summary: 'Delete a key (prompts unless --yes).',
      },
    ],
    notes: MERGE_NOTES,
  },
  quotas: {
    usage: 'plexus-cli quotas <action> [id] [--body JSON]',
    description: 'Inspect and edit user quota definitions.',
    actions: [
      { names: ['list'], usage: 'plexus-cli quotas list', summary: 'List quota definitions.' },
      {
        names: ['get'],
        usage: 'plexus-cli quotas get <id>',
        summary: 'Print one quota definition.',
      },
      {
        names: ['put', 'create'],
        usage: "plexus-cli quotas put|create <id> --body '{...}'",
        summary: 'Create or fully replace a quota definition (PUT).',
        details: QUOTA_BODY,
      },
      {
        names: ['update'],
        usage: "plexus-cli quotas update <id> --body '{...}'",
        summary: 'Partially update a quota definition (PATCH ?merge=deep by default).',
        details: QUOTA_BODY,
      },
      {
        names: ['delete'],
        usage: 'plexus-cli quotas delete <id>',
        summary: 'Delete a quota definition (prompts unless --yes).',
      },
      {
        names: ['status'],
        usage: 'plexus-cli quotas status <key>',
        summary: 'Show a key’s current quota usage.',
      },
      {
        names: ['clear'],
        usage: 'plexus-cli quotas clear <key> [--quota <name>]',
        summary: 'Clear quota usage counters for a key.',
      },
      {
        names: ['recompute'],
        usage: 'plexus-cli quotas recompute <key> --quota <name>',
        summary: 'Recompute one quota’s usage from stored records.',
      },
    ],
    notes: MERGE_NOTES,
  },
  'mcp-servers': {
    usage: 'plexus-cli mcp-servers <action> [id]',
    description: 'Inspect and manage MCP servers.',
    actions: [
      { names: ['list'], usage: 'plexus-cli mcp-servers list', summary: 'List MCP servers.' },
      { names: ['get'], usage: 'plexus-cli mcp-servers get <id>', summary: 'Print one server.' },
      {
        names: ['put', 'create'],
        usage: "plexus-cli mcp-servers put|create <id> --body '{...}'",
        summary: 'Create or fully replace an MCP server (PUT).',
        details: MCP_BODY,
      },
      {
        names: ['update'],
        usage: "plexus-cli mcp-servers update <id> --body '{...}'",
        summary: 'Partially update an MCP server (PATCH ?merge=deep by default).',
        details: MCP_BODY,
      },
      {
        names: ['delete'],
        usage: 'plexus-cli mcp-servers delete <id>',
        summary: 'Delete a server.',
      },
      {
        names: ['status'],
        usage: 'plexus-cli mcp-servers status <id>',
        summary: 'Show runtime status.',
      },
      { names: ['logs'], usage: 'plexus-cli mcp-servers logs <id>', summary: 'Show process logs.' },
      {
        names: ['tools'],
        usage: 'plexus-cli mcp-servers tools <id>',
        summary: 'List the server tools.',
      },
      { names: ['start'], usage: 'plexus-cli mcp-servers start <id>', summary: 'Start a server.' },
      { names: ['stop'], usage: 'plexus-cli mcp-servers stop <id>', summary: 'Stop a server.' },
      {
        names: ['restart'],
        usage: 'plexus-cli mcp-servers restart <id>',
        summary: 'Restart a server.',
      },
    ],
    notes: MERGE_NOTES,
  },
  usage: {
    usage: 'plexus-cli usage <action> [requestId]',
    description: 'Read recorded inference usage.',
    actions: [
      {
        names: ['list'],
        usage:
          'plexus-cli usage list [--limit N] [--offset N] [--provider P] [--model M] [--key K] [--all]',
        summary: 'List usage records. For admins, --key matches part of a key name.',
      },
      {
        names: ['summary'],
        usage: 'plexus-cli usage summary [--provider P] [--model M] [--key K]',
        summary: 'Aggregate usage totals. --key matches the exact key name.',
        details:
          'Pass range, startDate, endDate, breakdowns, breakdownLimit, or exclude with --param name=value.',
      },
      {
        names: ['delete'],
        usage: 'plexus-cli usage delete <requestId>',
        summary: 'Delete one usage record (prompts unless --yes).',
      },
    ],
  },
  errors: {
    usage: 'plexus-cli errors list [--limit N] [--offset N] [--all]',
    description: 'Read recorded inference errors.',
    actions: [
      {
        names: ['list'],
        usage: 'plexus-cli errors list [--limit N] [--offset N] [--all]',
        summary: 'List errors.',
      },
    ],
  },
  debug: {
    usage: 'plexus-cli debug <action> [requestId]',
    description: 'Inspect and configure in-memory debug trace capture.',
    actions: [
      { names: ['state'], usage: 'plexus-cli debug state', summary: 'Show debug capture state.' },
      { names: ['on'], usage: 'plexus-cli debug on', summary: 'Enable global capture.' },
      { names: ['off'], usage: 'plexus-cli debug off', summary: 'Disable global capture.' },
      {
        names: ['update'],
        usage: "plexus-cli debug update --body '{...}'",
        summary: 'Patch debug capture settings.',
        details:
          'Body: {enabled, keys, aliases, providers}. Target arrays replace wholesale; null or [] clears one.',
      },
      {
        names: ['logs'],
        usage: 'plexus-cli debug logs [--limit N] [--offset N]',
        summary: 'List captured traces.',
      },
      {
        names: ['get'],
        usage: 'plexus-cli debug get <requestId>',
        summary: 'Print one captured trace.',
      },
      {
        names: ['delete'],
        usage: 'plexus-cli debug delete <requestId>',
        summary: 'Delete one captured trace.',
      },
      {
        names: ['clear'],
        usage: 'plexus-cli debug clear',
        summary: 'Delete every captured trace.',
      },
    ],
  },
  logs: {
    usage: 'plexus-cli logs <action> [level]',
    description: 'Read recent logs or stream them live.',
    actions: [
      {
        names: ['recent'],
        usage: 'plexus-cli logs recent [--limit N] [--offset N] [--level L] [--all]',
        summary: 'List recent log entries.',
      },
      { names: ['tail'], usage: 'plexus-cli logs tail', summary: 'Stream live logs over SSE.' },
      {
        names: ['level'],
        usage: 'plexus-cli logs level [debug|info|warn|error|verbose|silly|reset]',
        summary: 'Read or set the runtime log level.',
      },
    ],
  },
  cooldowns: {
    usage: 'plexus-cli cooldowns <action> [provider]',
    description: 'Inspect or clear provider cooldowns.',
    actions: [
      { names: ['list'], usage: 'plexus-cli cooldowns list', summary: 'List active cooldowns.' },
      {
        names: ['clear'],
        usage: 'plexus-cli cooldowns clear [provider] [--model M]',
        summary: 'Clear one provider/model or every cooldown.',
      },
    ],
  },
  settings: {
    usage: 'plexus-cli settings get [category]',
    description: 'Read runtime configuration categories.',
    actions: [
      {
        names: ['get'],
        usage: 'plexus-cli settings get [category]',
        summary: 'Print one category, or every category when omitted.',
      },
    ],
  },
  status: {
    usage: 'plexus-cli status',
    description: 'Print config counts, active cooldowns, and debug state.',
    actions: [{ names: ['status'], usage: 'plexus-cli status', summary: 'Show server status.' }],
  },
  'test-route': {
    usage: 'plexus-cli test-route <slug> --key NAME [--api-type TYPE]',
    description: 'Preview routing for a configured Plexus key without making an inference request.',
    actions: [
      {
        names: ['test-route'],
        usage: 'plexus-cli test-route <slug> --key NAME [--api-type TYPE]',
        summary: 'Show the selected route and ordered candidates.',
        details: `Arguments:
  slug                   Alias or model slug to route.

Flags:
  --key NAME             Configured Plexus key name, not its secret.
  --api-type TYPE        API type (default: chat).

Example:
  plexus-cli test-route my-alias --key my-key --api-type messages

The result is a live snapshot. Random selection may differ on a later request.`,
      },
    ],
  },
  'test-model': {
    usage: 'plexus-cli test-model <model_slug> [--provider ID] [--api-type TYPE]',
    description:
      'Run the synthetic model test used by the admin UI. Without --provider, the model slug is resolved as an alias through normal routing. With --provider, the test uses the direct inference path (direct/<provider>/<model>).',
    actions: [
      {
        names: ['test-model'],
        usage: 'plexus-cli test-model <model_slug> [--provider ID] [--api-type TYPE]',
        summary: 'Test an alias through routing, or a provider/model directly.',
        details: `Arguments:
  model_slug  Alias slug when --provider is omitted; provider model name when --provider is set.

Flags:
  --provider ID          Provider slug. When set, uses direct/<provider>/<model_slug>.
  --api-type TYPE        ${TEST_MODEL_API_TYPES.join(', ')} (default: chat).

Examples:
  plexus-cli test-model my-alias --api-type messages
  plexus-cli test-model gpt-4o --provider openai --api-type responses

The response includes mode (direct or alias) and target (the exact routing
target), so the output shows precisely what was tested.

Exit status is 1 when the test itself reports success=false.`,
      },
    ],
  },
};

function renderAction(action: ActionHelp): string {
  const body = action.details ? `${action.summary}\n\n${action.details}` : action.summary;
  return `Usage: ${action.usage}\n\n${body}`;
}

const WRITE_ACTIONS: Record<string, true> = {
  put: true,
  create: true,
  update: true,
  'add-model': true,
  'remove-model': true,
  delete: true,
  'delete-all': true,
  disable: true,
  clear: true,
  on: true,
  off: true,
};

function renderNotes(notes: readonly string[] | undefined): string {
  return notes && notes.length > 0 ? `\n${notes.join('\n')}` : '';
}

export function renderResourceHelp(resource: string, action?: string): string | null {
  const help = RESOURCE_HELP[resource];
  if (!help) return null;

  if (action) {
    const match = help.actions.find((candidate) => candidate.names.includes(action));
    if (!match) {
      const names = help.actions.flatMap((candidate) => candidate.names).join(' | ');
      return `Unknown action '${action}' for '${resource}'. Available: ${names}\n\n${renderResourceHelp(resource)}`;
    }
    const isWrite = match.names.some((name) => WRITE_ACTIONS[name]);
    const usage = match.usage.replace('put|create', action);
    return `${renderAction({ ...match, usage })}\n${isWrite ? `${renderNotes(SECRET_NOTES)}${renderNotes(help.notes)}\n` : ''}`;
  }

  const width = Math.max(
    ...help.actions.flatMap((candidate) => candidate.names).map((name) => name.length)
  );
  const lines = help.actions.map((candidate) => {
    const names = candidate.names.join('|');
    return `  ${names.padEnd(width)}  ${candidate.summary}`;
  });
  return [
    `Usage: ${help.usage}`,
    '',
    help.description,
    '',
    'Actions:',
    ...lines,
    '',
    'Run `plexus-cli <command> <action> --help` for body schemas and examples.',
    'Run `plexus-cli api list` / `api describe` for operations without a resource command.',
    renderNotes(SECRET_NOTES),
    renderNotes(help.notes),
  ].join('\n');
}

export function renderApiHelp(action?: 'list' | 'describe' | 'call'): string {
  const lines = [
    'Usage: plexus-cli api list [filter]',
    '       plexus-cli api describe <operation>',
    '       plexus-cli api call <operation> [--param name=value] [--body JSON]',
    '',
    'Discover and call management operations from the running server OpenAPI document.',
    '',
    '`api describe` and `api call` accept:',
    '  - the generated operation ID, e.g. patchV0ManagementProvidersByslug',
    '  - a case-insensitive form of it',
    '  - a resource/action alias, e.g. `providers update`, `providers.update`, or `updateProvider`',
    '',
    'Unknown names return the closest operation IDs as suggestions.',
  ];
  if (action === 'list') {
    lines.push('', 'Admin only. Filter matches operation ID, path, summary, or tags.');
  }
  if (action === 'describe') {
    lines.push('', 'Prints method, path, parameters, and the documented request-body schema.');
  }
  if (action === 'call') {
    lines.push(
      '',
      'Pass path/query parameters with --param; the body with --body, --body-file, or --body - (stdin).'
    );
  }
  return `${lines.join('\n')}\n`;
}

export const HELP = `Usage: plexus-cli [options] <command> [args]

AGENTS: Run \`plexus-cli skill\` to print the \`plexus-cli\` skill and understand how to use this tool.
Run \`plexus-cli <command> --help\` or \`plexus-cli <command> <action> --help\` for body schemas and merge rules.

Resource commands:
  status                 Config counts, active cooldowns, and debug state
  test-model             <model_slug> [--provider ID] [--api-type TYPE] — test an alias or direct provider/model
  test-route             <slug> --key NAME [--api-type TYPE] — preview routing without inference
  providers              list | get <id> | put|create|update <id> | add-model|remove-model <id> <model> | delete <id> | fetch-models <id>
  aliases                list | get <id> | put|create|update <id> | delete <id> | delete-all
  keys                   list | get <id> | put|create|update <id> | disable <id> | delete <id>
  quotas                 list | get|put|create|update|delete <id> | status <key> | clear <key> | recompute <key>
  usage                  list | summary | delete <requestId>
  errors                 list
  debug                  state | on | off | update | logs | get <requestId> | delete <requestId> | clear
  logs                   recent | tail | level [debug|info|warn|error|reset]
  cooldowns              list | clear [provider] [--model M]
  mcp-servers            list | get|put|create|update|delete|status|start|stop|restart|logs|tools <id>
  settings               get [category]

OpenAPI fallback & skill:
  skill                  Print the bundled plexus-cli SKILL.md
  api list [filter]      List discovered management operations
  api describe OPERATION Describe parameters and request body schema (accepts command aliases)
  api call OPERATION     Call a discovered operation

Options:
  --version              Print the CLI version and exit
  --url URL              Plexus URL (default: PLEXUS_URL or ${DEFAULT_URL})
  --admin-key KEY        Admin key (default: PLEXUS_ADMIN_KEY)
  --body JSON            JSON request body, or - to read stdin
  -f, --body-file FILE   JSON request body file
  --merge deep|replace   PATCH update semantics: deep merges maps key-by-key (default); replace swaps nested maps
  --param name=value     Query parameter (except logs tail); path/query parameter (api call)
  --limit N              Page size for list commands
  --offset N             Page offset for list commands
  --provider ID          Filter by provider (usage/cooldowns), or target provider (test-model)
  --api-type TYPE        API type for test-model or test-route (default: chat)
  --model ID             Filter by model (usage/cooldowns)
  --key NAME             Filter by key (usage), or configured key name (test-route)
  --quota NAME           Target quota name (quotas clear/recompute)
  --level LEVEL          Filter by log level (logs recent)
  --all                  Retrieve every page of a paginated list (or api call); rejected elsewhere
  -o, --output FORMAT    Output format: json, yaml, or table
  --json|--yaml|--table  Shorthand for --output
  -y, --yes              Skip risky-operation confirmation
  --show-secrets         Print credential fields (api_key, secret, tokens) unredacted

Writing a redacted value back is refused: bodies containing "[REDACTED]" are rejected before the request is sent.

Exit status: 0 success or help; 1 network or HTTP failure; 2 invalid input, refused action, or unsupported stream operation.
`;
