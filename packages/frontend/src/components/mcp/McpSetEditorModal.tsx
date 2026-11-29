import { getMcpSetMemberPrefix } from '@plexus/shared';
import type { McpServerSetConfig } from '@plexus/shared';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api } from '../../lib/api';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';
import { Switch } from '../ui/Switch';
import {
  buildSetConfig,
  draftFromConfig,
  exportedToolNames,
  type McpSetDraft,
  type McpSetDraftMember,
  type McpSetToolsState,
  parseToolNames,
  validateSetName,
} from './mcpSetDraft';

const PREVIEW_LIMIT = 8;

interface McpSetEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Set being edited, or null when adding. */
  editingSetName: string | null;
  initialConfig: McpServerSetConfig | null;
  serverNames: string[];
  setNames: string[];
  onSaved: (setName: string) => void | Promise<void>;
}

export function McpSetEditorModal({
  isOpen,
  onClose,
  editingSetName,
  initialConfig,
  serverNames,
  setNames,
  onSaved,
}: McpSetEditorModalProps) {
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<McpSetDraft>(draftFromConfig(null));
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [toolsByServer, setToolsByServer] = useState<Record<string, McpSetToolsState>>({});
  const [manualToolText, setManualToolText] = useState<Record<string, string>>({});
  const [addServer, setAddServer] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setName(editingSetName ?? '');
    setDraft(draftFromConfig(initialConfig));
    setFormErrors([]);
    setExpanded({});
    setToolsByServer({});
    setManualToolText({});
    setAddServer('');
  }, [isOpen, editingSetName, initialConfig]);

  const availableServers = serverNames.filter(
    (server) => !draft.members.some((member) => member.server === server)
  );

  const updateMember = (index: number, patch: Partial<McpSetDraftMember>) => {
    setDraft((current) => ({
      ...current,
      members: current.members.map((member, i) => (i === index ? { ...member, ...patch } : member)),
    }));
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    setDraft((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.members.length) return current;
      const members = [...current.members];
      [members[index], members[target]] = [members[target], members[index]];
      return { ...current, members };
    });
  };

  const removeMember = (index: number) => {
    setDraft((current) => ({
      ...current,
      members: current.members.filter((_, i) => i !== index),
    }));
  };

  const addMember = () => {
    if (!addServer) return;
    setDraft((current) => ({
      ...current,
      members: [...current.members, { server: addServer, prefix: '' }],
    }));
    setAddServer('');
  };

  const loadTools = async (server: string) => {
    setToolsByServer((prev) => ({ ...prev, [server]: { status: 'loading' } }));
    try {
      const res = await api.getMcpServerTools(server);
      setToolsByServer((prev) => ({ ...prev, [server]: { status: 'loaded', tools: res.tools } }));
    } catch (e) {
      const error = (e as Error).message;
      setToolsByServer((prev) => ({ ...prev, [server]: { status: 'error', error } }));
    }
  };

  const ensureToolsLoaded = (server: string) => {
    if (toolsByServer[server]?.status !== 'loaded' && toolsByServer[server]?.status !== 'loading') {
      void loadTools(server);
    }
  };

  const toggleExpanded = (server: string) => {
    const next = !expanded[server];
    setExpanded((prev) => ({ ...prev, [server]: next }));
    if (next) ensureToolsLoaded(server);
  };

  const setAllTools = (index: number, member: McpSetDraftMember, allTools: boolean) => {
    if (allTools) {
      updateMember(index, { tools: undefined });
      return;
    }
    updateMember(index, { tools: [] });
    setManualToolText((prev) => ({ ...prev, [member.server]: '' }));
    ensureToolsLoaded(member.server);
  };

  const toggleTool = (index: number, member: McpSetDraftMember, tool: string, checked: boolean) => {
    const current = member.tools ?? [];
    const tools = checked ? [...current, tool] : current.filter((t) => t !== tool);
    updateMember(index, { tools });
  };

  const handleSave = async () => {
    const targetName = editingSetName ?? name;
    if (!editingSetName) {
      const nameError = validateSetName(name, serverNames, setNames);
      if (nameError) {
        setFormErrors([nameError]);
        return;
      }
    }
    const built = buildSetConfig(draft);
    if ('errors' in built) {
      setFormErrors(built.errors);
      return;
    }

    setIsSaving(true);
    setFormErrors([]);
    try {
      await api.saveMcpServerSet(targetName, built.config, { create: editingSetName === null });
      await onSaved(targetName);
    } catch (e) {
      setFormErrors((e as Error).message.split('\n'));
    } finally {
      setIsSaving(false);
    }
  };

  const renderTools = (index: number, member: McpSetDraftMember) => {
    const state = toolsByServer[member.server];
    const allowlist = member.tools ?? [];

    if (state?.status === 'loading') {
      return <div className="text-text-muted text-xs">Loading tools...</div>;
    }

    if (state?.status === 'error') {
      const manualText = manualToolText[member.server] ?? allowlist.join(', ');
      return (
        <div className="space-y-2">
          <div className="text-danger text-xs">
            Could not load tools from {member.server}: {state.error}
          </div>
          <Button variant="secondary" size="sm" onClick={() => void loadTools(member.server)}>
            Retry
          </Button>
          <Input
            label="Tool names (comma-separated)"
            value={manualText}
            onChange={(e) => {
              const text = e.target.value;
              setManualToolText((prev) => ({ ...prev, [member.server]: text }));
              updateMember(index, { tools: parseToolNames(text) });
            }}
            placeholder="tool_a, tool_b"
          />
        </div>
      );
    }

    if (state?.status === 'loaded') {
      const upstreamNames = state.tools.map((tool) => tool.name);
      const unknown = allowlist.filter((tool) => !upstreamNames.includes(tool));
      return (
        <div className="space-y-1">
          {state.tools.length === 0 && (
            <div className="text-text-muted text-xs">{member.server} exposes no tools.</div>
          )}
          {state.tools.map((tool) => (
            <label key={tool.name} className="flex cursor-pointer items-start gap-2 text-xs">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked={allowlist.includes(tool.name)}
                onChange={(e) => toggleTool(index, member, tool.name, e.target.checked)}
              />
              <span className="min-w-0">
                <span className="text-text font-mono">{tool.name}</span>
                {tool.description && (
                  <span className="text-text-muted block truncate">{tool.description}</span>
                )}
              </span>
            </label>
          ))}
          {unknown.map((tool) => (
            <label
              key={`unknown-${tool}`}
              className="flex cursor-pointer items-start gap-2 text-xs"
            >
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked
                onChange={(e) => toggleTool(index, member, tool, e.target.checked)}
              />
              <span className="text-warning font-mono">
                {tool} (not found on {member.server})
              </span>
            </label>
          ))}
        </div>
      );
    }

    return null;
  };

  const renderPreview = (member: McpSetDraftMember) => {
    const names = exportedToolNames(member, toolsByServer[member.server]);
    const shown = names.slice(0, PREVIEW_LIMIT);
    const hidden = names.length - shown.length;
    return (
      <div className="text-text-muted font-mono text-[11px] leading-relaxed break-all">
        {shown.join(', ')}
        {hidden > 0 && ` +${hidden} more`}
      </div>
    );
  };

  const isCreating = !editingSetName;
  const footer = (
    <>
      <Button variant="secondary" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" onClick={handleSave} disabled={isSaving}>
        {isSaving ? 'Saving...' : 'Save'}
      </Button>
    </>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={editingSetName ? `Edit ${editingSetName}` : 'Add Server Set'}
      footer={footer}
    >
      <div className="space-y-4">
        {isCreating ? (
          <Input
            label="Set Name"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-_]/g, ''))}
            placeholder="my-tool-set"
            hint="Clients connect at /mcp/<name>"
          />
        ) : (
          <Input label="Set Name" value={name} readOnly disabled />
        )}

        <Input
          label="Description"
          value={draft.description}
          onChange={(e) => setDraft((current) => ({ ...current, description: e.target.value }))}
          placeholder="Optional"
          maxLength={500}
        />

        <div className="flex items-center justify-between">
          <span className="text-text-secondary text-xs font-medium">Enabled</span>
          <Switch
            checked={draft.enabled}
            onChange={(val) => setDraft((current) => ({ ...current, enabled: val }))}
            size="sm"
          />
        </div>

        <div className="space-y-2">
          <div className="text-text-secondary text-xs font-medium">Members</div>
          {draft.members.length === 0 && (
            <div className="text-text-muted text-xs">No servers added yet.</div>
          )}
          {draft.members.map((member, index) => {
            const isExpanded = !!expanded[member.server];
            const defaultPrefix = getMcpSetMemberPrefix({ server: member.server });
            return (
              <div
                key={member.server}
                className="border-border-glass bg-bg-glass rounded-md border p-3"
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => toggleExpanded(member.server)}
                    className="text-text-muted hover:text-text rounded p-1"
                    aria-label={
                      isExpanded ? `Collapse ${member.server}` : `Expand ${member.server}`
                    }
                    aria-expanded={isExpanded}
                  >
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                  <span className="text-text min-w-0 flex-1 truncate text-sm font-medium">
                    {member.server}
                  </span>
                  <span className="text-text-muted text-xs">
                    {member.tools ? `${member.tools.length} tool(s)` : 'All tools'}
                  </span>
                  <button
                    type="button"
                    onClick={() => moveMember(index, -1)}
                    disabled={index === 0}
                    className="text-text-muted hover:text-text rounded p-1 disabled:opacity-30"
                    aria-label={`Move ${member.server} up`}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveMember(index, 1)}
                    disabled={index === draft.members.length - 1}
                    className="text-text-muted hover:text-text rounded p-1 disabled:opacity-30"
                    aria-label={`Move ${member.server} down`}
                  >
                    <ArrowDown size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeMember(index)}
                    className="text-danger rounded p-1"
                    aria-label={`Remove ${member.server}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>

                {isExpanded && (
                  <div className="mt-3 space-y-3">
                    <Input
                      label="Prefix"
                      value={member.prefix}
                      onChange={(e) => updateMember(index, { prefix: e.target.value })}
                      placeholder={defaultPrefix}
                      hint={`Tools are exported as ${member.prefix.trim() || defaultPrefix}_<tool>`}
                    />

                    <div className="space-y-2">
                      <label className="flex cursor-pointer items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={member.tools === undefined}
                          onChange={(e) => setAllTools(index, member, e.target.checked)}
                        />
                        <span className="text-text-secondary font-medium">All tools</span>
                      </label>
                      {member.tools !== undefined && (
                        <>
                          {member.tools.length === 0 && (
                            <div className="text-danger text-xs">
                              Select at least one tool, or choose All tools.
                            </div>
                          )}
                          {renderTools(index, member)}
                        </>
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="text-text-secondary text-xs font-medium">Exported names</div>
                      {renderPreview(member)}
                    </div>
                  </div>
                )}
                {!isExpanded && <div className="mt-2 pl-7">{renderPreview(member)}</div>}
              </div>
            );
          })}

          <div className="flex items-end gap-2">
            <div className="flex flex-1 flex-col gap-1.5">
              <label className="text-text-secondary text-xs font-medium">Add server</label>
              <select
                className="border-border-glass bg-bg-surface text-text w-full rounded-md border px-3 py-2 text-sm disabled:opacity-50"
                value={addServer}
                onChange={(e) => setAddServer(e.target.value)}
                disabled={availableServers.length === 0}
              >
                <option value="">
                  {availableServers.length === 0 ? 'No more servers available' : 'Select a server'}
                </option>
                {availableServers.map((server) => (
                  <option key={server} value={server}>
                    {server}
                  </option>
                ))}
              </select>
            </div>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Plus size={14} />}
              onClick={addMember}
              disabled={!addServer}
            >
              Add
            </Button>
          </div>
        </div>

        {formErrors.length > 0 && (
          <div className="border-danger/40 bg-danger/10 text-danger space-y-1 rounded-md border px-3 py-2 text-xs">
            {formErrors.map((error, i) => (
              <div key={i}>{error}</div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
