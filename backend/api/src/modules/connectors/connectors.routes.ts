import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import {
  completeConnectionSchema,
  connectionIdParamsSchema,
  connectionToolParamsSchema,
  createConnectionSchema,
  createPermissionSchema,
  executionIdParamsSchema,
  listConnectionsQuerySchema,
  listExecutionsQuerySchema,
  listPermissionsQuerySchema,
  listToolsQuerySchema,
  permissionIdParamsSchema,
  registerMcpServerSchema,
  toggleToolSchema,
  toolIdParamsSchema,
  updateConnectionSchema,
  updateMcpServerSchema,
  validateMcpConfigSchema,
} from "./connectors.schemas.js";
import {
  completeConnection,
  createConnection,
  disconnectConnection,
  getConnectionDetail,
  getConnectorToolDetail,
  listConnectorCatalog,
  listConnections,
  listConnectorTools,
  reconnectConnection,
  refreshConnectionTools,
  registerMcpServer,
  setConnectorToolEnabled,
  testConnectionHealth,
  updateConnection,
  updateMcpServer,
  validateMcpServerConfig,
  type ConnectorRuntimeOptions,
} from "./connectors.service.js";
import {
  cancelToolExecution,
  getToolExecutionDetail,
  listToolExecutions,
} from "./gateway.service.js";
import {
  createConnectorPermission,
  listConnectorPermissions,
  revokeConnectorPermission,
} from "./permissions.service.js";

export function registerConnectorRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler,
  runtime: ConnectorRuntimeOptions = {}
): void {
  const pre = { preHandler: authenticate };

  // Connector catalog & general connections
  app.get("/api/v1/connectors", pre, async () => {
    return listConnectorCatalog(prisma, runtime);
  });

  app.get("/api/v1/connectors/catalog", pre, async () => {
    return listConnectorCatalog(prisma, runtime);
  });

  app.get("/api/v1/connectors/connections", pre, async (request) => {
    const query = listConnectionsQuerySchema.parse(request.query ?? {});
    return listConnections(prisma, request.authContext!, query);
  });

  app.post("/api/v1/connectors/connections", pre, async (request, reply) => {
    const body = createConnectionSchema.parse(request.body ?? {});
    const res = await createConnection(prisma, request.authContext!, body, runtime);
    return reply.code(201).send(res);
  });

  app.get("/api/v1/connectors/connections/:connectionId", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return getConnectionDetail(prisma, request.authContext!, connectionId);
  });

  app.post("/api/v1/connectors/connections/:connectionId/complete", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    const body = completeConnectionSchema.parse(request.body ?? {});
    return completeConnection(prisma, request.authContext!, connectionId, body, runtime);
  });

  app.post("/api/v1/connectors/connections/:connectionId/oauth/callback", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    const body = completeConnectionSchema.parse(request.body ?? {});
    return completeConnection(prisma, request.authContext!, connectionId, body, runtime);
  });

  app.post("/api/v1/connectors/connections/:connectionId/health", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return testConnectionHealth(prisma, request.authContext!, connectionId, runtime);
  });

  app.post("/api/v1/connectors/connections/:connectionId/tools/refresh", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return refreshConnectionTools(prisma, request.authContext!, connectionId, runtime);
  });

  app.patch("/api/v1/connectors/connections/:connectionId/tools/:toolId", pre, async (request) => {
    const { connectionId, toolId } = connectionToolParamsSchema.parse(request.params);
    const body = toggleToolSchema.parse(request.body ?? {});
    return setConnectorToolEnabled(prisma, request.authContext!, toolId, body, connectionId);
  });

  app.patch("/api/v1/connectors/connections/:connectionId", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    const body = updateConnectionSchema.parse(request.body ?? {});
    return updateConnection(prisma, request.authContext!, connectionId, body, runtime);
  });

  app.post("/api/v1/connectors/connections/:connectionId/reconnect", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return reconnectConnection(prisma, request.authContext!, connectionId, runtime);
  });

  app.post("/api/v1/connectors/connections/:connectionId/disconnect", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return disconnectConnection(prisma, request.authContext!, connectionId, runtime);
  });

  app.delete("/api/v1/connectors/connections/:connectionId", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return disconnectConnection(prisma, request.authContext!, connectionId, runtime);
  });

  // Bring Your Own MCP endpoints
  app.post("/api/v1/connectors/mcp/servers/validate", pre, async (request) => {
    const body = validateMcpConfigSchema.parse(request.body ?? {});
    return validateMcpServerConfig(body, runtime);
  });

  app.get("/api/v1/connectors/mcp/servers", pre, async (request) => {
    const query = listConnectionsQuerySchema.parse(request.query ?? {});
    return listConnections(prisma, request.authContext!, { ...query, category: "mcp" });
  });

  app.post("/api/v1/connectors/mcp/servers", pre, async (request, reply) => {
    const body = registerMcpServerSchema.parse(request.body ?? {});
    const res = await registerMcpServer(prisma, request.authContext!, body, runtime);
    return reply.code(201).send(res);
  });

  app.post("/api/v1/connectors/mcp/servers/:connectionId/test", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return testConnectionHealth(prisma, request.authContext!, connectionId, runtime);
  });

  app.post("/api/v1/connectors/mcp/servers/:connectionId/discover", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return refreshConnectionTools(prisma, request.authContext!, connectionId, runtime);
  });

  app.patch("/api/v1/connectors/mcp/servers/:connectionId", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    const body = updateMcpServerSchema.parse(request.body ?? {});
    return updateMcpServer(prisma, request.authContext!, connectionId, body, runtime);
  });

  app.patch("/api/v1/connectors/mcp/servers/:connectionId/tools/:toolId", pre, async (request) => {
    const { connectionId, toolId } = connectionToolParamsSchema.parse(request.params);
    const body = toggleToolSchema.parse(request.body ?? {});
    return setConnectorToolEnabled(prisma, request.authContext!, toolId, body, connectionId);
  });

  app.post("/api/v1/connectors/mcp/servers/:connectionId/reconnect", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return reconnectConnection(prisma, request.authContext!, connectionId, runtime);
  });

  app.delete("/api/v1/connectors/mcp/servers/:connectionId", pre, async (request) => {
    const { connectionId } = connectionIdParamsSchema.parse(request.params);
    return disconnectConnection(prisma, request.authContext!, connectionId, runtime);
  });

  // Unified tool registry, permissions, and execution history
  app.get("/api/v1/connectors/tools", pre, async (request) => {
    const query = listToolsQuerySchema.parse(request.query ?? {});
    return listConnectorTools(prisma, request.authContext!, query);
  });

  app.get("/api/v1/connectors/tools/:toolId", pre, async (request) => {
    const { toolId } = toolIdParamsSchema.parse(request.params);
    return getConnectorToolDetail(prisma, request.authContext!, toolId);
  });

  app.patch("/api/v1/connectors/tools/:toolId", pre, async (request) => {
    const { toolId } = toolIdParamsSchema.parse(request.params);
    const body = toggleToolSchema.parse(request.body ?? {});
    return setConnectorToolEnabled(prisma, request.authContext!, toolId, body);
  });

  app.get("/api/v1/connectors/permissions", pre, async (request) => {
    const query = listPermissionsQuerySchema.parse(request.query ?? {});
    return listConnectorPermissions(prisma, request.authContext!, query);
  });

  app.post("/api/v1/connectors/permissions", pre, async (request, reply) => {
    const body = createPermissionSchema.parse(request.body ?? {});
    const res = await createConnectorPermission(prisma, request.authContext!, body);
    return reply.code(201).send(res);
  });

  app.delete("/api/v1/connectors/permissions/:permissionId", pre, async (request) => {
    const { permissionId } = permissionIdParamsSchema.parse(request.params);
    return revokeConnectorPermission(prisma, request.authContext!, permissionId);
  });

  app.get("/api/v1/connectors/executions", pre, async (request) => {
    const query = listExecutionsQuerySchema.parse(request.query ?? {});
    return listToolExecutions(prisma, request.authContext!, query);
  });

  app.get("/api/v1/connectors/executions/:executionId", pre, async (request) => {
    const { executionId } = executionIdParamsSchema.parse(request.params);
    return getToolExecutionDetail(prisma, request.authContext!, executionId);
  });

  app.post("/api/v1/connectors/executions/:executionId/cancel", pre, async (request) => {
    const { executionId } = executionIdParamsSchema.parse(request.params);
    return cancelToolExecution(prisma, request.authContext!, executionId);
  });
}
