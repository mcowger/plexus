import type { McpServerSetConfig } from '@plexus/shared';
import { Copy, Edit2, Layers, Plus, Trash2 } from 'lucide-react';

import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Switch } from '../ui/Switch';

interface McpSetTableProps {
  sets: Record<string, McpServerSetConfig>;
  setNames: string[];
  canAddSet: boolean;
  addDisabledReason: string;
  onAdd: () => void;
  onEdit: (setName: string) => void;
  onToggleEnabled: (setName: string, enabled: boolean) => void | Promise<void>;
  onDelete: (setName: string) => void | Promise<void>;
  mcpSetUrlForSet: (setName: string) => string;
  onCopyUrl: (url: string) => void | Promise<void>;
}

const HEADER_CLASS =
  'border-border-glass bg-bg-hover text-text-secondary border-b px-4 py-3 text-left text-[11px] font-semibold tracking-wider uppercase';
const CELL_CLASS = 'border-border-glass text-text border-b px-4 py-3 text-left';

export function McpSetTable({
  sets,
  setNames,
  canAddSet,
  addDisabledReason,
  onAdd,
  onEdit,
  onToggleEnabled,
  onDelete,
  mcpSetUrlForSet,
  onCopyUrl,
}: McpSetTableProps) {
  return (
    <Card
      title="Server Sets"
      extra={
        <div className="flex flex-col items-end gap-1">
          <Button
            leftIcon={<Plus size={14} />}
            onClick={onAdd}
            size="sm"
            disabled={!canAddSet}
            title={canAddSet ? undefined : addDisabledReason}
          >
            Add set
          </Button>
          {!canAddSet && <span className="text-text-muted text-xs">{addDisabledReason}</span>}
        </div>
      }
    >
      {setNames.length === 0 ? (
        <div className="text-text-secondary flex flex-col items-center gap-2 py-6 text-center text-sm">
          <Layers size={20} className="text-text-muted" />
          <div>No server sets yet.</div>
          <div className="text-text-muted text-xs">
            A set exposes the tools of several MCP servers at one client URL.
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="font-body w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={HEADER_CLASS} style={{ paddingLeft: '24px' }}>
                  Name
                </th>
                <th className={HEADER_CLASS}>Members</th>
                <th className={HEADER_CLASS}>URL</th>
                <th className={HEADER_CLASS}>Status</th>
                <th className={HEADER_CLASS} style={{ paddingRight: '24px', textAlign: 'right' }}>
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {setNames.map((name) => {
                const set = sets[name];
                const url = mcpSetUrlForSet(name);
                return (
                  <tr
                    key={name}
                    onClick={() => onEdit(name)}
                    style={{ cursor: 'pointer' }}
                    className="hover:bg-bg-hover"
                  >
                    <td className={CELL_CLASS} style={{ paddingLeft: '24px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Edit2 size={12} style={{ opacity: 0.5 }} />
                        <div>
                          <div style={{ fontWeight: 600 }}>{name}</div>
                          {set.description && (
                            <div className="text-text-muted text-xs">{set.description}</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className={CELL_CLASS}>
                      <div className="text-text-secondary text-xs">
                        {set.members.map((member) => member.server).join(', ')}
                      </div>
                    </td>
                    <td className={`${CELL_CLASS} whitespace-nowrap`}>
                      <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                        <span className="font-mono text-xs">{url}</span>
                        <button
                          type="button"
                          onClick={() => onCopyUrl(url)}
                          className="text-text-muted hover:bg-bg-hover hover:text-text rounded p-1"
                          title="Copy URL"
                          aria-label={`Copy ${url}`}
                        >
                          <Copy size={13} />
                        </button>
                      </div>
                    </td>
                    <td className={CELL_CLASS}>
                      <div onClick={(e) => e.stopPropagation()}>
                        <Switch
                          checked={set.enabled}
                          onChange={(val) => onToggleEnabled(name, val)}
                          size="sm"
                        />
                      </div>
                    </td>
                    <td className={CELL_CLASS} style={{ paddingRight: '24px', textAlign: 'right' }}>
                      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDelete(name);
                          }}
                          style={{ color: 'var(--color-danger)' }}
                          aria-label={`Delete ${name}`}
                        >
                          <Trash2 size={14} />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
