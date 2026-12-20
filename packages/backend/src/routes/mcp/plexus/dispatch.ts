import { getConfig } from '../../../config';
import { logger } from '../../../utils/logger';
import {
  handleConfigTool,
  handleKeyTool,
  handleModelAliasTool,
  handlePiCatalogTool,
  handleProviderTool,
  handleQuotaCheckerTool,
  handleQuotaTool,
  handleSettingsTool,
} from './configuration';
import { callManagementRoute } from './management';
import {
  handleDebugTool,
  handleMcpGatewayTool,
  handleOperationsTool,
  handleSystemLogsTool,
  handleUsageTool,
} from './operations';
import { errorResponse, successResponse } from './responses';
import { isDestructiveOperation, requireDestructiveAck } from './security';
import {
  type ManagementShimContext,
  McpToolError,
  type PlexusToolName,
  type ToolInput,
} from './types';

export async function handleToolCall(
  toolName: PlexusToolName,
  input: ToolInput,
  shimContext: ManagementShimContext
) {
  try {
    if (isDestructiveOperation(toolName, input.operation)) {
      requireDestructiveAck(input);
    }

    getConfig();

    switch (toolName) {
      case 'plexus_test_route':
        return successResponse(
          input.operation,
          await callManagementRoute(shimContext, 'POST', '/v0/management/test-route', input.body)
        );
      case 'plexus_config':
        return await handleConfigTool(input, shimContext);
      case 'plexus_provider':
        return await handleProviderTool(input, shimContext);
      case 'plexus_pi_catalog':
        return await handlePiCatalogTool(input, shimContext);
      case 'plexus_model_alias':
        return await handleModelAliasTool(input, shimContext);
      case 'plexus_key':
        return await handleKeyTool(input, shimContext);
      case 'plexus_quota':
        return await handleQuotaTool(input, shimContext);
      case 'plexus_quota_checker':
        return await handleQuotaCheckerTool(input, shimContext);
      case 'plexus_mcp_gateway':
        return await handleMcpGatewayTool(input, shimContext);
      case 'plexus_settings':
        return await handleSettingsTool(input, shimContext);
      case 'plexus_system_logs':
        return await handleSystemLogsTool(input, shimContext);
      case 'plexus_usage':
        return await handleUsageTool(input, shimContext);
      case 'plexus_debug':
        return await handleDebugTool(input, shimContext);
      case 'plexus_operations':
        return await handleOperationsTool(input, shimContext);
    }
  } catch (error) {
    if (error instanceof McpToolError) {
      return errorResponse(input.operation, error.message, error.type, error.code);
    }
    logger.warn(`Plexus MCP tool ${toolName} failed: ${(error as Error).message}`);
    return errorResponse(input.operation, 'Plexus MCP tool call failed.', 'internal_error', 500);
  }
}
