import { clsx } from 'clsx';
import {
  AlertTriangle,
  Ban,
  Braces,
  BrainCog,
  Bug,
  CheckCircle,
  ChevronDown,
  CirclePause,
  CloudDownload,
  CloudUpload,
  Copy,
  Eye,
  Hammer,
  Languages,
  MessagesSquare,
  MoveHorizontal,
  Octagon,
  PackageOpen,
  PencilLine,
  Pi,
  Plane,
  PlugZap,
  RotateCcw,
  RulerDimensionLine,
  ScanSearch,
  Timer,
  Trash2,
  Wrench,
  XCircle,
  Zap,
  ZapOff,
} from 'lucide-react';
import React from 'react';
import { Link } from 'react-router-dom';

import { formatLargeNumber } from '../../lib/api';
import { formatApiTypeLabel } from '../../lib/apiFormats';
import { copyToClipboard, isClipboardAvailable } from '../../lib/clipboard';
import { useCurrency } from '../../lib/CurrencyContext';
import {
  formatBytes,
  formatCostIn,
  formatMs,
  formatTPS,
  resolveProgressBytesPerToken,
} from '../../lib/format';
import { CostToolTip } from '../ui/CostToolTip';
import { PerformanceToolTip } from '../ui/PerformanceToolTip';
import { ApiTypeIcon } from './ApiTypeIcon';
import { PI_AI_OUTGOING_TYPES } from './constants';
import {
  formatDateSafely,
  formatLogCost,
  formatReasoningEffort,
  getAttemptIndicatorLabel,
  getDisplayApiTypeForIcon,
  getEffectiveTokensPerSec,
  getServiceTierDisplay,
  hasUpstreamRewrite,
  parseToolNames,
} from './helpers';
import { ServiceTierIndicator } from './ServiceTierIndicator';
import type { DesktopLogRowProps } from './types';
import { type LogViewId, showsIdColumn, showsLogItem } from './viewPrefs';

export const DesktopLogRow = React.memo(
  ({
    log,
    isNewest,
    liveNow,
    progress,
    onError,
    onDebug,
    onRetryDetails,
    onDelete,
    hidden,
    costDecimals,
  }: DesktopLogRowProps) => {
    const shows = (id: LogViewId) => showsLogItem(hidden, id);
    const { currency, rate, symbol } = useCurrency();
    const costBreakdown = {
      input:
        log.costInput === 0
          ? `${symbol}-.----`
          : formatCostIn(log.costInput || 0, { currency, rate, symbol, decimals: 4 }),
      output:
        log.costOutput === 0
          ? `${symbol}-.----`
          : formatCostIn(log.costOutput || 0, { currency, rate, symbol, decimals: 4 }),
      cached:
        log.costCached === 0
          ? `${symbol}-.----`
          : formatCostIn(log.costCached || 0, { currency, rate, symbol, decimals: 4 }),
      cacheWrite:
        log.costCacheWrite === 0
          ? `${symbol}-.----`
          : formatCostIn(log.costCacheWrite || 0, { currency, rate, symbol, decimals: 4 }),
    };
    const formatCost = (cost: number, decimals: number) =>
      formatLogCost(cost, { currency, rate, symbol, decimals }, costDecimals);
    const costParts = [
      { id: 'cost.input', label: 'Input', value: log.costInput, Icon: CloudUpload },
      { id: 'cost.output', label: 'Output', value: log.costOutput, Icon: CloudDownload },
      { id: 'cost.cached', label: 'Cached', value: log.costCached, Icon: PackageOpen },
      { id: 'cost.cacheWrite', label: 'Cache write', value: log.costCacheWrite, Icon: PencilLine },
    ] as const;
    const visibleCostParts = costParts.filter((part) => shows(part.id));
    const toolNames = shows('meta.toolNames') ? parseToolNames(log.toolNames).join(', ') : '';
    const sessionPath = log.sessionId ? `/session?id=${encodeURIComponent(log.sessionId)}` : null;
    const ids = [
      { id: 'ids.request', label: 'Request', value: log.requestId, to: null },
      { id: 'ids.clientRequest', label: 'Client', value: log.clientRequestId, to: null },
      { id: 'ids.session', label: 'Session', value: log.sessionId, to: sessionPath },
      { id: 'ids.agentSession', label: 'Agent', value: log.agentSessionId, to: sessionPath },
      { id: 'ids.sourceIp', label: 'IP', value: log.sourceIp, to: null },
    ] as const;
    return (
      <tr
        className={clsx(
          'group border-border-glass hover:bg-bg-hover border-b',
          isNewest && 'animate-slide-in'
        )}
        style={{
          height: '86px',
          backgroundColor: log.responseStatus === 'pending' ? 'rgba(234, 179, 8, 0.08)' : undefined,
        }}
      >
        <td className="border-border-glass text-text border-b px-0 py-1.5 text-center align-middle">
          <div className="flex flex-col items-center justify-center gap-0.5">
            {log.hasDebug ? (
              <button
                type="button"
                onClick={() => onDebug(log.requestId)}
                className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-blue-400/30 bg-blue-500/15 text-blue-400 transition-colors hover:bg-blue-500/25 focus-visible:ring-2 focus-visible:ring-blue-400/60 focus-visible:outline-none"
                title={
                  log.hasError ? 'View Debug Trace (error also available)' : 'View Debug Trace'
                }
                aria-label={
                  log.hasError
                    ? 'View Debug Trace. Error details are also available.'
                    : 'View Debug Trace'
                }
              >
                <Bug size={10} />
                {log.hasError && (
                  <span
                    aria-hidden="true"
                    className="bg-danger absolute top-0 right-0 h-1 w-1 rounded-full"
                  />
                )}
              </button>
            ) : log.hasError ? (
              <button
                type="button"
                onClick={() => onError(log.requestId)}
                className="border-danger/30 text-danger focus-visible:ring-danger/60 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border bg-red-500/15 transition-colors hover:bg-red-500/25 focus-visible:ring-2 focus-visible:outline-none"
                title="View Error Details"
                aria-label="View Error Details"
              >
                <AlertTriangle size={10} />
              </button>
            ) : (
              <span
                className={clsx(
                  'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
                  log.responseStatus === 'success'
                    ? 'border-success/30 text-success bg-emerald-500/15'
                    : log.responseStatus === 'pending'
                      ? 'border-warning/30 text-warning bg-yellow-500/15'
                      : log.responseStatus === 'cancelled'
                        ? 'border-blue-400/30 bg-blue-500/15 text-blue-400'
                        : log.responseStatus === 'timeout'
                          ? 'border-orange-400/30 bg-orange-500/15 text-orange-400'
                          : 'border-danger/30 text-danger bg-red-500/15'
                )}
                role="img"
                aria-label={`Status: ${log.responseStatus || 'unknown'}`}
                title={`Status: ${log.responseStatus || 'unknown'}`}
              >
                {log.responseStatus === 'success' ? (
                  <CheckCircle size={10} />
                ) : log.responseStatus === 'pending' ? (
                  <Plane size={10} className="animate-pulse" />
                ) : log.responseStatus === 'cancelled' ? (
                  <Ban size={10} />
                ) : log.responseStatus === 'timeout' ? (
                  <Timer size={10} />
                ) : (
                  <XCircle size={10} />
                )}
              </span>
            )}
            {(() => {
              const hasRewrite = hasUpstreamRewrite(log);
              const indicatorLabel = getAttemptIndicatorLabel(log.attemptCount);
              if (!indicatorLabel) return null;
              return (
                <button
                  type="button"
                  onClick={() => onRetryDetails(log)}
                  className="inline-flex shrink-0 items-center gap-0 border-0 bg-transparent p-0 text-orange-500 transition-colors hover:text-orange-400 focus-visible:ring-2 focus-visible:ring-orange-400/60 focus-visible:outline-none"
                  title={
                    hasRewrite
                      ? 'View retry history (model rewritten upstream)'
                      : 'View retry history'
                  }
                  aria-label={`View retry history (${log.attemptCount} attempts${hasRewrite ? ', model rewritten upstream' : ''})`}
                >
                  <RotateCcw size={10} />
                  <span className="text-[8px] font-medium">{indicatorLabel}</span>
                </button>
              );
            })()}
          </div>
        </td>
        {shows('date') && (
          <td className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle whitespace-nowrap">
            <div className="flex min-w-0 flex-col">
              {(() => {
                const formatted = formatDateSafely(log.date);
                return (
                  <>
                    {shows('date.time') && (
                      <span style={{ fontWeight: '500' }}>{formatted.time}</span>
                    )}
                    {shows('date.day') && (
                      <span
                        style={{
                          color: 'var(--color-text-secondary)',
                          fontSize: '0.85em',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {formatted.date}
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
          </td>
        )}
        {shows('key') && (
          <td
            className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle"
            title={log.sourceIp ? `IP: ${log.sourceIp}` : undefined}
            style={log.sourceIp ? { cursor: 'help' } : undefined}
          >
            <div className="flex min-w-0 flex-col group-data-measuring/logs:max-w-48">
              <span
                className="truncate"
                style={{ fontWeight: '500' }}
                title={log.apiKey || undefined}
              >
                {log.apiKey || '-'}
              </span>
              {shows('key.attribution') && log.attribution && (
                <span
                  className="truncate"
                  style={{ color: 'var(--color-text-secondary)', fontSize: '0.85em' }}
                  title={log.attribution}
                >
                  {log.attribution}
                </span>
              )}
            </div>
          </td>
        )}
        {shows('api') && (
          <td
            className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle whitespace-nowrap"
            style={{ cursor: 'help' }}
            title={`Incoming: ${formatApiTypeLabel(log.incomingApiType)} → Outgoing: ${formatApiTypeLabel(log.outgoingApiType)} • ${log.isStreamed ? 'Streamed' : 'Non-streamed'} • ${log.isRaw ? `Raw ${log.requestMethod || ''} ${log.requestPath || ''}` : Boolean(log.outgoingApiType && PI_AI_OUTGOING_TYPES[log.outgoingApiType]) ? 'pi-ai native' : log.isPassthrough ? 'Direct/Passthrough' : 'Translated'}`}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              {/* API type icons */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                  <ApiTypeIcon
                    apiType={getDisplayApiTypeForIcon(log, log.incomingApiType)}
                    size={16}
                  />
                </div>
                <span style={{ width: '14px', textAlign: 'center' }}>→</span>
                <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                  <ApiTypeIcon
                    apiType={getDisplayApiTypeForIcon(log, log.outgoingApiType)}
                    size={16}
                  />
                </div>
              </div>
              <div className="hidden min-[1150px]:block">
                {(shows('api.stream') || shows('api.translation')) && (
                  <div
                    style={{
                      borderTop: '1px solid var(--color-border-glass)',
                      margin: '1px 4px',
                      width: '44px',
                    }}
                  ></div>
                )}
                {/* Streaming/Passthrough icons */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                  <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                    {shows('api.stream') &&
                      (log.isStreamed ? (
                        <Zap size={12} className="text-blue-400" />
                      ) : (
                        <ZapOff size={12} className="text-gray-400" />
                      ))}
                  </div>
                  <span style={{ width: '14px' }}></span>
                  <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                    {shows('api.translation') &&
                      (log.isRaw ? (
                        <Braces size={12} className="text-cyan-400" />
                      ) : Boolean(
                          log.outgoingApiType && PI_AI_OUTGOING_TYPES[log.outgoingApiType]
                        ) ? (
                        <Pi size={12} className="text-emerald-400" />
                      ) : log.isPassthrough ? (
                        <MoveHorizontal size={12} className="text-yellow-500" />
                      ) : (
                        <Languages size={12} className="text-purple-400" />
                      ))}
                  </div>
                </div>

                {/* Vision Fallthrough icons */}
                {shows('api.vision') && (log.isVisionFallthrough || log.isDescriptorRequest) && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '2px',
                      marginTop: '2px',
                    }}
                  >
                    <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                      {log.isVisionFallthrough && (
                        <div
                          title={`Vision Fallthrough${log.visionFallthroughModel ? ` via ${log.visionFallthroughModel}` : ''} (Images converted to text)`}
                        >
                          <ScanSearch size={12} className="text-amber-500" />
                        </div>
                      )}
                    </div>
                    <span style={{ width: '14px' }}></span>
                    <div style={{ width: '16px', display: 'flex', justifyContent: 'center' }}>
                      {log.isDescriptorRequest && (
                        <div title="Descriptor Request (Generated image description)">
                          <Eye size={12} className="text-blue-500" />
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </td>
        )}
        <td className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle whitespace-nowrap">
          <div className="flex min-w-0 flex-col gap-0.5 group-data-measuring/logs:max-w-80">
            <div className="group/model flex min-w-0 items-center gap-1">
              <span className="min-w-0 truncate" title={log.incomingModelAlias || undefined}>
                {log.incomingModelAlias || '-'}
              </span>
              {log.incomingModelAlias && log.incomingModelAlias !== '-' && (
                <button
                  type="button"
                  onClick={async () => {
                    if (!isClipboardAvailable()) return;
                    await copyToClipboard(log.incomingModelAlias || '');
                  }}
                  className="flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 opacity-0 transition-opacity group-hover/model:opacity-100 focus-visible:opacity-100 focus-visible:outline-none disabled:opacity-0"
                  title={
                    isClipboardAvailable() ? 'Copy incoming model alias' : 'Copy requires HTTPS'
                  }
                  disabled={!isClipboardAvailable()}
                >
                  <Copy size={12} className="text-text-secondary hover:text-text" />
                </button>
              )}
            </div>
            {shows('model.route') && (
              <div className="group/selected flex min-w-0 items-center gap-1">
                {(() => {
                  const routeModel = log.finalAttemptModel ?? log.selectedModelName ?? '-';
                  const upstream = log.upstreamModel;
                  const hasRewrite = hasUpstreamRewrite(log);
                  const label = hasRewrite
                    ? `${log.provider || '-'}:${routeModel} → ${upstream}`
                    : `${log.provider || '-'}:${routeModel}`;
                  return (
                    <span
                      className="min-w-0 truncate"
                      style={{ color: 'var(--color-text-secondary)', fontSize: '0.9em' }}
                      title={hasRewrite ? `${label} (route → upstream; quota uses route)` : label}
                    >
                      {label}
                    </span>
                  );
                })()}
                {log.selectedModelName && log.selectedModelName !== '-' && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (!isClipboardAvailable()) return;
                      await copyToClipboard(log.selectedModelName || '');
                    }}
                    className="flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 opacity-0 transition-opacity group-hover/selected:opacity-100 focus-visible:opacity-100 focus-visible:outline-none disabled:opacity-0"
                    title={
                      isClipboardAvailable() ? 'Copy selected model name' : 'Copy requires HTTPS'
                    }
                    disabled={!isClipboardAvailable()}
                  >
                    <Copy size={10} className="text-text-secondary hover:text-text" />
                  </button>
                )}
              </div>
            )}
            {(() => {
              const reasoning = shows('model.effort')
                ? formatReasoningEffort(log.reasoningEffort)
                : null;
              const tier = shows('model.tier') ? getServiceTierDisplay(log) : null;
              if (!reasoning && !tier) return null;
              return (
                <div className="flex min-w-0 items-center gap-1">
                  {reasoning && (
                    <>
                      <BrainCog
                        size={12}
                        className="shrink-0 text-purple-400"
                        role="img"
                        aria-label="Effort"
                      />
                      <span
                        className="truncate"
                        style={{ color: 'var(--color-text-secondary)', fontSize: '0.85em' }}
                      >
                        {reasoning}
                      </span>
                    </>
                  )}
                  {tier && <ServiceTierIndicator display={tier} />}
                </div>
              );
            })()}
            {shows('model.visionModel') &&
              log.isVisionFallthrough &&
              log.visionFallthroughModel && (
                <div
                  className="group/vft flex min-w-0 items-center gap-1"
                  title="Vision fallthrough descriptor model"
                >
                  <ScanSearch size={10} className="shrink-0 text-amber-500" />
                  <span
                    className="min-w-0 truncate"
                    style={{ color: 'var(--color-text-secondary)', fontSize: '0.8em' }}
                    title={log.visionFallthroughModel}
                  >
                    {log.visionFallthroughModel}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!isClipboardAvailable()) return;
                      await copyToClipboard(log.visionFallthroughModel || '');
                    }}
                    className="flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 opacity-0 transition-opacity group-hover/vft:opacity-100 focus-visible:opacity-100 focus-visible:outline-none disabled:opacity-0"
                    title={
                      isClipboardAvailable() ? 'Copy fallthrough model name' : 'Copy requires HTTPS'
                    }
                    disabled={!isClipboardAvailable()}
                  >
                    <Copy size={10} className="text-text-secondary hover:text-text" />
                  </button>
                </div>
              )}
          </div>
        </td>
        {shows('tokens') && (
          <td
            className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle"
            style={{ cursor: 'help' }}
            title={`Input: ${(log.tokensInput || 0) === 0 ? '-' : formatLargeNumber(log.tokensInput || 0)} • Output: ${(log.tokensOutput || 0) === 0 ? '-' : formatLargeNumber(log.tokensOutput || 0)} • Reasoning: ${(log.tokensReasoning || 0) === 0 ? '-' : formatLargeNumber(log.tokensReasoning || 0)} • Cached: ${(log.tokensCached || 0) === 0 ? '-' : formatLargeNumber(log.tokensCached || 0)} • Cache Write: ${(log.tokensCacheWrite || 0) === 0 ? '-' : formatLargeNumber(log.tokensCacheWrite || 0)}${log.tokensEstimated ? ' • * = Estimated' : ''}`}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              {/* Row 1: Input, Cache Read, and Cache Write */}
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}
              >
                {shows('tokens.input') && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                    <CloudUpload size={12} className="text-blue-400" />
                    <span style={{ fontWeight: '500', fontSize: '0.9em', minWidth: '24px' }}>
                      {(log.tokensInput || 0) === 0 ? '-' : formatLargeNumber(log.tokensInput || 0)}
                      {log.tokensEstimated ? (
                        <sup style={{ fontSize: '0.7em', opacity: 0.6 }}>*</sup>
                      ) : null}
                    </span>
                  </div>
                )}
                {(shows('tokens.cached') || shows('tokens.cacheWrite')) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                    <span aria-hidden="true">(</span>
                    {shows('tokens.cached') && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                        <PackageOpen size={12} className="text-orange-400" />
                        <span
                          style={{
                            color: 'var(--color-text-secondary)',
                            fontSize: '0.85em',
                          }}
                        >
                          {(log.tokensCached || 0) === 0
                            ? '-'
                            : formatLargeNumber(log.tokensCached || 0)}
                          {log.tokensEstimated ? (
                            <sup style={{ fontSize: '0.7em', opacity: 0.6 }}>*</sup>
                          ) : null}
                        </span>
                      </div>
                    )}
                    {shows('tokens.cached') && shows('tokens.cacheWrite') && (
                      <span aria-hidden="true">/</span>
                    )}
                    {shows('tokens.cacheWrite') && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                        <PencilLine size={12} className="text-fuchsia-400" />
                        <span
                          style={{
                            color: 'var(--color-text-secondary)',
                            fontSize: '0.85em',
                          }}
                        >
                          {(log.tokensCacheWrite || 0) === 0
                            ? '-'
                            : formatLargeNumber(log.tokensCacheWrite || 0)}
                          {log.tokensEstimated ? (
                            <sup style={{ fontSize: '0.7em', opacity: 0.6 }}>*</sup>
                          ) : null}
                        </span>
                      </div>
                    )}
                    <span aria-hidden="true">)</span>
                  </div>
                )}
              </div>
              {/* Row 2: Output and Reasoning */}
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}
              >
                {shows('tokens.output') && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                    <CloudDownload size={12} className="text-green-400" />
                    <span style={{ fontWeight: '500', fontSize: '0.9em', minWidth: '24px' }}>
                      {(log.tokensOutput || 0) === 0
                        ? '-'
                        : formatLargeNumber(log.tokensOutput || 0)}
                      {log.tokensEstimated ? (
                        <sup style={{ fontSize: '0.7em', opacity: 0.6 }}>*</sup>
                      ) : null}
                    </span>
                  </div>
                )}
                {shows('tokens.reasoning') && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                    <span aria-hidden="true">(</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                      <BrainCog size={12} className="text-purple-400" />
                      <span
                        style={{
                          color: 'var(--color-text-secondary)',
                          fontSize: '0.85em',
                        }}
                      >
                        {(log.tokensReasoning || 0) === 0
                          ? '-'
                          : formatLargeNumber(log.tokensReasoning || 0)}
                        {log.tokensEstimated ? (
                          <sup style={{ fontSize: '0.7em', opacity: 0.6 }}>*</sup>
                        ) : null}
                      </span>
                    </div>
                    <span aria-hidden="true">)</span>
                  </div>
                )}
              </div>
            </div>
          </td>
        )}
        {shows('cost') && (
          <td className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 align-middle">
            {log.costTotal !== undefined && log.costTotal !== null ? (
              <CostToolTip
                source={log.costSource}
                costMetadata={log.costMetadata}
                costBreakdown={costBreakdown}
              >
                <div className="flex min-w-0 cursor-help flex-col gap-0.5">
                  {shows('cost.total') && (
                    <span className="block truncate font-medium">
                      {log.costTotal === 0 ? '-' : formatCost(log.costTotal, 6)}
                    </span>
                  )}
                  {visibleCostParts.length > 0 && (
                    <div className="text-text-secondary grid grid-cols-[auto_auto] justify-start gap-x-2 text-[11px]">
                      {visibleCostParts.map(({ id, label, value, Icon }) => (
                        <span key={id} className="flex min-w-0 items-center gap-0.5" title={label}>
                          <Icon size={11} className="shrink-0" aria-label={label} />
                          <span className="truncate">{value ? formatCost(value, 4) : '-'}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </CostToolTip>
            ) : (
              <span
                style={{
                  color: 'var(--color-text-secondary)',
                  fontSize: '1.2em',
                  display: 'block',
                }}
              >
                -
              </span>
            )}
            {shows('cost.provider') && log.providerReportedCost != null && (
              <span className="text-text-secondary block truncate text-[11px]">
                Provider {formatCost(log.providerReportedCost, 6)}
              </span>
            )}
            {shows('cost.energy') && log.kwhUsed != null && (
              <span className="text-text-secondary block truncate text-[11px]">
                {log.kwhUsed.toFixed(6)} kWh
              </span>
            )}
          </td>
        )}
        {shows('perf') && (
          <td className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle whitespace-nowrap">
            <div className="min-w-24">
              {(() => {
                const rawDurationMs =
                  log.durationMs != null && log.durationMs > 0
                    ? log.durationMs
                    : log.responseStatus === 'pending' && liveNow != null
                      ? liveNow - log.startTime
                      : null;
                const liveDuration = rawDurationMs != null ? formatMs(rawDurationMs) : '-';
                const e2eOutputTokens =
                  Number(log.tokensOutput || 0) + Number(log.tokensReasoning || 0);
                // End-to-end throughput: output plus reasoning tokens / full request duration.
                // Unlike TPS (which excludes the TTFT delay), E2E includes it.
                const e2e =
                  log.durationMs != null && log.durationMs > 0 && e2eOutputTokens > 0
                    ? e2eOutputTokens / (log.durationMs / 1000)
                    : null;
                const effectiveTps = getEffectiveTokensPerSec(log);
                if (progress) {
                  const semanticBytesReceived =
                    progress.semanticBytesReceived ?? progress.bytesReceived;
                  const semanticBytesPerSec = progress.semanticBytesPerSec ?? progress.bytesPerSec;
                  const { bytesPerToken, isCalibrated } = resolveProgressBytesPerToken(
                    progress,
                    log
                  );
                  const bytesPerTokenLabel = `~${Math.round(bytesPerToken)} B (${isCalibrated ? 'calibrated' : 'default'})`;
                  const effectiveBytesPerSec =
                    semanticBytesPerSec != null && semanticBytesPerSec > 0
                      ? semanticBytesPerSec
                      : progress.elapsedMs > 0 && semanticBytesReceived > 0
                        ? (semanticBytesReceived / progress.elapsedMs) * 1000
                        : null;
                  const estTokensPerSec =
                    effectiveBytesPerSec != null &&
                    Number.isFinite(effectiveBytesPerSec) &&
                    effectiveBytesPerSec > 0
                      ? effectiveBytesPerSec / bytesPerToken
                      : null;
                  const semanticBytesFormatted = formatBytes(semanticBytesReceived);
                  const rawBytesFormatted =
                    semanticBytesReceived !== progress.bytesReceived
                      ? formatBytes(progress.bytesReceived).replace(' ', '')
                      : undefined;
                  const bytesPerSecFormatted =
                    progress.bytesPerSec != null ? formatBytes(progress.bytesPerSec) : undefined;
                  const estimatedTokensPerSecFormatted =
                    estTokensPerSec != null ? `~${formatTPS(estTokensPerSec)} tok/s` : undefined;

                  return (
                    <PerformanceToolTip
                      duration={liveDuration}
                      semanticBytes={semanticBytesFormatted}
                      rawBytes={rawBytesFormatted}
                      bytesPerSec={bytesPerSecFormatted}
                      bytesPerToken={bytesPerTokenLabel}
                      estimatedTokensPerSec={estimatedTokensPerSecFormatted}
                    >
                      <div
                        className="flex min-w-0 flex-col"
                        title="Hover for live performance details"
                      >
                        {shows('perf.duration') && (
                          <span title={`Duration: ${liveDuration}`}>Dur: {liveDuration}</span>
                        )}
                        {shows('perf.tps') && estTokensPerSec != null && (
                          <span
                            className="flex items-center gap-1 whitespace-nowrap"
                            style={{
                              color: 'var(--color-text-secondary)',
                              fontSize: '0.85em',
                            }}
                          >
                            <Zap size={12} className="text-amber-400" />
                            <span
                              title={`Estimated tokens/sec (~${Math.round(bytesPerToken)} bytes/token, ${isCalibrated ? 'calibrated from recent logs' : 'protocol default'})`}
                            >
                              {estimatedTokensPerSecFormatted}
                            </span>
                          </span>
                        )}
                      </div>
                    </PerformanceToolTip>
                  );
                }
                return (
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    {shows('perf.duration') && (
                      <span title={`Duration: ${liveDuration}`}>Dur: {liveDuration}</span>
                    )}
                    {shows('perf.ttft') && (
                      <span
                        title={
                          log.ttftMs && log.ttftMs > 0
                            ? `Time to first token: ${formatMs(log.ttftMs)}`
                            : 'Time to first token: unavailable'
                        }
                        style={{
                          color: 'var(--color-text-secondary)',
                          fontSize: '0.85em',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {log.ttftMs && log.ttftMs > 0 ? `TTFT: ${formatMs(log.ttftMs)}` : 'TTFT: -'}
                      </span>
                    )}
                    {shows('perf.tps') && (
                      <span
                        title={
                          effectiveTps != null
                            ? `Tokens per second: ${formatTPS(effectiveTps)}`
                            : 'Tokens per second: unavailable'
                        }
                        style={{
                          color: 'var(--color-text-secondary)',
                          fontSize: '0.85em',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {effectiveTps != null ? `TPS: ${formatTPS(effectiveTps)}` : 'TPS: -'}
                      </span>
                    )}
                    {shows('perf.e2e') && (
                      <span
                        title={
                          e2e != null
                            ? `End-to-end throughput: ${formatTPS(e2e)}`
                            : 'End-to-end throughput: unavailable'
                        }
                        style={{
                          color: 'var(--color-text-secondary)',
                          fontSize: '0.85em',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {e2e != null ? `E2E: ${formatTPS(e2e)}` : 'E2E: -'}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>
          </td>
        )}
        {shows('meta') && (
          <td className="border-border-glass text-text hidden min-w-0 overflow-hidden border-b px-2 py-1.5 text-center align-middle min-[1150px]:table-cell">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
              {/* Row 1: Messages and Tool calls */}
              <div style={{ display: 'flex', gap: '6px' }}>
                {shows('meta.messages') && (
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                    className="text-blue-400"
                  >
                    <MessagesSquare size={12} />
                    <span style={{ fontWeight: '500', fontSize: '0.9em', minWidth: '20px' }}>
                      {(log.messageCount || 0) === 0 ? '-' : log.messageCount}
                    </span>
                  </div>
                )}
                {shows('meta.toolCalls') && (
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                    className="text-green-400"
                  >
                    <PlugZap size={12} />
                    <span
                      style={{
                        color: 'var(--color-text-secondary)',
                        fontSize: '0.85em',
                        minWidth: '20px',
                      }}
                    >
                      {(log.toolCallsCount || 0) === 0 ? '-' : log.toolCallsCount}
                    </span>
                  </div>
                )}
              </div>
              {/* Row 2: Tools defined and Finish reason */}
              <div style={{ display: 'flex', gap: '6px' }}>
                {shows('meta.toolsDefined') && (
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                    className="text-orange-400"
                  >
                    <Wrench size={12} />
                    <span style={{ fontWeight: '500', fontSize: '0.9em', minWidth: '20px' }}>
                      {log.toolsDefined || 0}
                    </span>
                  </div>
                )}
                {shows('meta.finishReason') && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    {log.finishReason === 'end_turn' ? (
                      <CirclePause size={12} className="text-yellow-500" />
                    ) : log.finishReason === 'stop' ? (
                      <Octagon size={12} className="text-red-500" />
                    ) : log.finishReason === 'tool_calls' || log.finishReason === 'tool_use' ? (
                      <Hammer size={12} className="text-purple-500" />
                    ) : log.finishReason === 'length' || log.finishReason === 'max_tokens' ? (
                      <RulerDimensionLine size={12} className="text-pink-400" />
                    ) : (
                      <ChevronDown size={12} className="text-gray-400" />
                    )}
                    <span
                      style={{
                        color: 'var(--color-text-secondary)',
                        fontSize: '0.85em',
                        minWidth: '20px',
                      }}
                    >
                      {log.finishReason || '-'}
                    </span>
                  </div>
                )}
              </div>
              {toolNames && (
                <span
                  className="text-text-secondary block max-w-44 truncate text-[11px]"
                  title={toolNames}
                >
                  {toolNames}
                </span>
              )}
            </div>
          </td>
        )}
        {showsIdColumn(hidden) && (
          <td className="border-border-glass text-text min-w-0 overflow-hidden border-b px-2 py-1.5 text-left align-middle text-[11px]">
            <div className="group-data-measuring/logs:max-w-52">
              {ids.map(({ id, label, value, to }) =>
                shows(id) && value ? (
                  <div key={id} className="truncate" title={value}>
                    <span className="text-text-secondary">{label} </span>
                    {to ? (
                      <Link to={to} className="text-primary hover:underline">
                        {value}
                      </Link>
                    ) : (
                      value
                    )}
                  </div>
                ) : null
              )}
            </div>
          </td>
        )}
        {shows('delete') && (
          <td className="border-border-glass text-text border-b px-2 py-1.5 text-left align-middle">
            <button
              type="button"
              onClick={() => onDelete(log.requestId)}
              className="text-text-muted hover:text-danger flex cursor-pointer items-center justify-center rounded border-0 bg-transparent p-1 opacity-0 transition-all duration-200 group-hover:opacity-100 hover:bg-red-600/10 focus-visible:opacity-100 focus-visible:outline-none"
              title="Delete log"
              aria-label="Delete log"
            >
              <Trash2 size={14} />
            </button>
          </td>
        )}
      </tr>
    );
  }
);
