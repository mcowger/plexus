import React from 'react';

import type { ToolAggregate } from '../../lib/sessions';
import { Card } from '../ui/Card';
import { percent } from './shared';

export const ToolTable: React.FC<{ aggregates: ToolAggregate[] | null }> = ({ aggregates }) => {
  const totalCalls = aggregates?.reduce((acc, agg) => acc + agg.calls, 0) ?? 0;

  return (
    <Card title="Tool calls" flush>
      {aggregates ? (
        <table className="w-full table-fixed text-xs">
          <colgroup>
            <col />
            <col className="w-12" />
            <col className="w-[72px]" />
            <col className="w-[96px]" />
          </colgroup>
          <thead>
            <tr className="text-text-muted border-border border-b text-left">
              <th className="py-2 pr-3 font-medium">Tool</th>
              <th className="px-2 py-2 text-right font-medium">Calls</th>
              <th className="px-2 py-2 text-right font-medium">Requests</th>
              <th className="py-2 pl-2 text-right font-medium">Share</th>
            </tr>
          </thead>
          <tbody>
            {aggregates.map((agg) => (
              <tr key={agg.name} className="border-border border-b last:border-0">
                <td className="text-text truncate py-1.5 pr-3" title={agg.name}>
                  {agg.name}
                </td>
                <td className="text-text px-2 text-right tabular-nums">{agg.calls}</td>
                <td className="text-text-secondary px-2 text-right tabular-nums">{agg.requests}</td>
                <td className="pl-2">
                  <div className="flex items-center justify-end gap-2">
                    <div className="bg-border h-1.5 w-8 overflow-hidden rounded-full">
                      <div
                        className="bg-primary h-full"
                        style={{ width: percent(agg.calls, totalCalls) }}
                      />
                    </div>
                    <span className="text-text-secondary w-9 text-right tabular-nums">
                      {percent(agg.calls, totalCalls)}
                    </span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-text-secondary m-0 p-4 text-xs leading-relaxed">
          No tool names recorded for this session. Plexus records which tools the model called
          starting with requests made after tool-name capture was added; per-tool run time is not
          visible to the gateway.
        </p>
      )}
    </Card>
  );
};
