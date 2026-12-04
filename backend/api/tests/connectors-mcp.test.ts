import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  callMcpTool,
  closeMcpSession,
  initializeMcpConnection,
  listMcpTools,
  McpClientError,
  type McpConnectionConfig,
} from "../src/modules/connectors/mcp/mcp.client.js";
import {
  clearGatewayRuntimeState,
} from "../src/modules/connectors/gateway.service.js";
import type { NetworkSecurityPolicy } from "../src/modules/connectors/network-guard.js";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  signTestInternalRequest,
  type TestContext,
} from "./helpers/test-app.js";

const TEST_ENC_KEY = Buffer.alloc(32, 0x42).toString("base64");

function makeJsonResponse(
  url: string,
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
) {
  return {
    status,
    url,
    headers: {
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: Buffer.from(JSON.stringify(payload), "utf8"),
  };
}

function makeSseResponse(
  url: string,
  events: Array<{ event?: string; data: unknown }>,
  status = 200,
  extraHeaders: Record<string, string> = {}
) {
  const bodyStr = events
    .map((ev) => {
      const lines: string[] = [];
      if (ev.event) lines.push(`event: ${ev.event}`);
      const dataStr = typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data);
      lines.push(`data: ${dataStr}`);
      return lines.join("\n") + "\n\n";
    })
    .join("");
  return {
    status,
    url,
    headers: {
      "content-type": "text/event-stream",
      ...extraHeaders,
    },
    body: Buffer.from(bodyStr, "utf8"),
  };
}

describe("Milestone 9 — MCP Client & BYO MCP Lifecycle", () => {
  let ctx: TestContext;

  const mockDnsLookup = async (_hostname: string) => [
    { address: "93.184.216.34", family: 4 as const },
  ];

  // Shared mutable mock MCP server handler overridden per test
  let mcpHandler: NonNullable<NetworkSecurityPolicy["transport"]> = async (req) =>
    makeJsonResponse(req.url, { jsonrpc: "2.0", id: 1, result: {} });

  const networkPolicy: NetworkSecurityPolicy = {
    dnsLookup: mockDnsLookup,
    transport: async (req) => mcpHandler(req),
  };

  beforeAll(async () => {
    ctx = await setupTestApp({
      connectorRuntime: {
        encryptionKey: TEST_ENC_KEY,
        networkPolicy,
      },
    });
  });

  afterAll(async () => {
    clearGatewayRuntimeState();
    await ctx.app.close();
    await ctx.prisma.$disconnect();
  });

  beforeEach(async () => {
    clearGatewayRuntimeState();
    await resetDatabase(ctx.prisma);
    mcpHandler = async (req) =>
      makeJsonResponse(req.url, { jsonrpc: "2.0", id: 1, result: {} });
  });

  it("negotiates Streamable HTTP protocol fallback, tracks session IDs, paginates tools, re-initializes on 404, and closes session", async () => {
    const seenAuthHeaders: Array<string | undefined> = [];
    const seenMethods: string[] = [];
    let sessionCounter = 0;
    let currentSessionId = "";
    let expiredOnce = false;

    const config: McpConnectionConfig = {
      serverUrl: "https://mcp.remote-example.com/mcp",
      transport: "streamable_http",
      auth: { type: "bearer_token", token: "mcp-secret-bearer-token-999" },
      networkPolicy,
    };

    mcpHandler = async (req) => {
      seenAuthHeaders.push(req.headers?.["authorization"]);
      if (req.method === "DELETE") {
        seenMethods.push("DELETE");
        expect(req.headers?.["mcp-session-id"]).toBe(currentSessionId);
        return { status: 204, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }

      const rpc = JSON.parse(String(req.body ?? "{}")) as {
        id?: number | string;
        method: string;
        params?: Record<string, unknown>;
      };
      seenMethods.push(rpc.method);

      if (rpc.method === "initialize") {
        // Reject newest protocol version on first attempt to verify negotiation fallback
        if (rpc.params?.protocolVersion === "2025-06-18") {
          return makeJsonResponse(
            req.url,
            {
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32602, message: "Unsupported protocolVersion 2025-06-18" },
            },
            400
          );
        }
        sessionCounter += 1;
        currentSessionId = `sess-${sessionCounter}`;
        return makeJsonResponse(
          req.url,
          {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: "mock-mcp", version: "1.2.3" },
            },
          },
          200,
          { "mcp-session-id": currentSessionId }
        );
      }

      if (rpc.method === "notifications/initialized") {
        return { status: 202, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }

      if (rpc.method === "tools/list") {
        const cursor = rpc.params?.cursor as string | undefined;
        if (!cursor) {
          return makeJsonResponse(req.url, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "lookup_doc",
                  description: "Looks up docs",
                  inputSchema: {
                    type: "object",
                    properties: { query: { type: "string" } },
                    required: ["query"],
                  },
                  annotations: { readOnlyHint: true },
                },
              ],
              nextCursor: "page-2",
            },
          });
        }
        // Page 2 arrives SSE-framed
        return makeSseResponse(req.url, [
          {
            event: "message",
            data: {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "create_ticket",
                    description: "Creates an engineering ticket",
                    inputSchema: {
                      type: "object",
                      properties: { title: { type: "string" } },
                      required: ["title"],
                    },
                    annotations: { destructiveHint: false, readOnlyHint: false },
                  },
                ],
              },
            },
          },
        ]);
      }

      if (rpc.method === "tools/call") {
        // Simulate server forgetting session on first call -> 404 -> transparent re-init
        if (!expiredOnce) {
          expiredOnce = true;
          return makeJsonResponse(req.url, { error: "Session expired" }, 404);
        }
        expect(req.headers?.["mcp-session-id"]).toBe("sess-2");
        return makeSseResponse(req.url, [
          {
            event: "message",
            data: {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: "Found 2 docs" }],
                structuredContent: { count: 2, hits: ["a", "b"] },
                isError: false,
              },
            },
          },
        ]);
      }

      return makeJsonResponse(req.url, { jsonrpc: "2.0", id: rpc.id, result: {} });
    };

    const refreshedSessions: Array<string | null> = [];
    const init = await initializeMcpConnection(config, {
      onSessionRefreshed: async (s) => {
        refreshedSessions.push(s.sessionId);
      },
    });
    expect(init.session.protocolVersion).toBe("2025-03-26");
    expect(init.session.sessionId).toBe("sess-1");

    const listed = await listMcpTools(config, { session: init.session });
    expect(listed.tools.map((t) => t.providerToolName)).toEqual([
      "lookup_doc",
      "create_ticket",
    ]);

    const called = await callMcpTool(
      config,
      "lookup_doc",
      { query: "auth" },
      {
        session: listed.session,
        onSessionRefreshed: async (s) => {
          refreshedSessions.push(s.sessionId);
        },
      }
    );
    expect(called.reinitialized).toBe(true);
    expect(called.session.sessionId).toBe("sess-2");
    expect(called.structuredContent).toEqual({ count: 2, hits: ["a", "b"] });
    expect(refreshedSessions).toEqual(["sess-1", "sess-2"]);

    await closeMcpSession(config, { session: called.session });
    expect(seenMethods).toContain("DELETE");
    expect(seenAuthHeaders.every((h) => h === "Bearer mcp-secret-bearer-token-999")).toBe(
      true
    );
  });

  it("handles Legacy HTTP+SSE endpoint events, blocks private endpoint injection, and surfaces malformed JSON-RPC & timeouts", async () => {
    const config: McpConnectionConfig = {
      serverUrl: "https://legacy-mcp.example.com/sse",
      transport: "http_sse",
      auth: { type: "none" },
      networkPolicy,
    };

    mcpHandler = async (req) => {
      if (req.method === "GET") {
        return makeSseResponse(req.url, [
          { event: "endpoint", data: "/messages?sessionId=leg-1" },
        ]);
      }
      const rpc = JSON.parse(String(req.body ?? "{}")) as {
        id?: number | string;
        method: string;
      };
      if (rpc.method === "initialize") {
        return makeJsonResponse(req.url, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "2024-11-05", capabilities: {} },
        });
      }
      if (rpc.method === "notifications/initialized") {
        return { status: 202, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }
      if (rpc.method === "tools/list") {
        return makeJsonResponse(req.url, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "ping_legacy",
                description: "Legacy tool",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
      }
      // Malformed JSON for tools/call
      return {
        status: 200,
        url: req.url,
        headers: { "content-type": "application/json" },
        body: Buffer.from("{not-valid-json", "utf8"),
      };
    };

    const init = await initializeMcpConnection(config);
    expect(init.session.transport).toBe("http_sse");
    expect(init.session.messageEndpointUrl).toBe(
      "https://legacy-mcp.example.com/messages?sessionId=leg-1"
    );

    const listed = await listMcpTools(config, { session: init.session });
    expect(listed.tools).toHaveLength(1);

    await expect(
      callMcpTool(config, "ping_legacy", {}, { session: init.session })
    ).rejects.toMatchObject({ code: "mcp_invalid_response" });

    // Timeout error
    mcpHandler = async () => {
      throw new McpClientError("mcp_timeout", "Timed out", 504, true);
    };
    await expect(
      callMcpTool(config, "ping_legacy", {}, { session: init.session })
    ).rejects.toMatchObject({ code: "mcp_timeout" });

    // Malicious legacy SSE server trying to pivot client to localhost via `event: endpoint`
    mcpHandler = async (req) => {
      if (req.method === "GET") {
        return makeSseResponse(req.url, [
          { event: "endpoint", data: "https://127.0.0.1:9000/internal-admin" },
        ]);
      }
      return makeJsonResponse(req.url, {});
    };
    await expect(initializeMcpConnection(config)).rejects.toMatchObject({
      code: "ssrf_blocked",
    });

    mcpHandler = async (req) => {
      if (req.method === "GET") {
        return makeSseResponse(req.url, [
          { event: "endpoint", data: "http://127.0.0.1:9000/internal-admin" },
        ]);
      }
      return makeJsonResponse(req.url, {});
    };
    await expect(initializeMcpConnection(config)).rejects.toMatchObject({
      code: "insecure_connector_url",
    });
  });

  it("supports full BYO MCP REST lifecycle (validate, register with auth, test, discover, update, toggle tools, disconnect, reconnect) with zero secret leakage", async () => {
    const user = await registerTestUser(
      ctx.app,
      "mcp-owner@example.com",
      "MCP Owner"
    );

    let lastObservedHeaders: Record<string, string> = {};
    let deleteCalled = false;
    let toolsOnServer = [
      {
        name: "query_metrics",
        description: "Queries service latency metrics",
        inputSchema: {
          type: "object",
          properties: { service: { type: "string" } },
          required: ["service"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "purge_cache",
        description: "Purges CDN edge cache",
        inputSchema: {
          type: "object",
          properties: { namespace: { type: "string" } },
          required: ["namespace"],
        },
        annotations: { destructiveHint: true },
      },
    ];

    mcpHandler = async (req) => {
      lastObservedHeaders = { ...(req.headers ?? {}) };
      if (req.method === "DELETE") {
        deleteCalled = true;
        return { status: 204, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }
      const rpc = JSON.parse(String(req.body ?? "{}")) as {
        id?: number | string;
        method: string;
      };
      if (rpc.method === "initialize") {
        return makeJsonResponse(
          req.url,
          {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "obs-mcp", version: "1.0.0" },
            },
          },
          200,
          { "mcp-session-id": "rest-sess-1" }
        );
      }
      if (rpc.method === "notifications/initialized") {
        return { status: 202, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }
      if (rpc.method === "ping") {
        return makeJsonResponse(req.url, { jsonrpc: "2.0", id: rpc.id, result: {} });
      }
      if (rpc.method === "tools/list") {
        return makeJsonResponse(req.url, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: toolsOnServer },
        });
      }
      if (rpc.method === "tools/call") {
        return makeJsonResponse(req.url, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: "Executed" }],
            structuredContent: { ok: true },
            isError: false,
          },
        });
      }
      return makeJsonResponse(req.url, { jsonrpc: "2.0", id: rpc.id, result: {} });
    };

    const secretApiKey = "super-secret-byo-mcp-api-key-123456";

    // 1. Validate with probeConnectivity
    const valRes = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/mcp/servers/validate",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        serverUrl: "https://obs.mcp-partner.com/mcp",
        transport: "streamable_http",
        authType: "api_key",
        credentials: { apiKey: secretApiKey, headerName: "x-partner-key" },
        probeConnectivity: true,
      },
    });
    expect(valRes.statusCode).toBe(200);
    expect(valRes.json().valid).toBe(true);
    expect(valRes.json().probed).toBe(true);
    expect(lastObservedHeaders["x-partner-key"]).toBe(secretApiKey);

    // 2. Register MCP server
    const regRes = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/mcp/servers",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        name: "Observability MCP",
        description: "Metrics and cache tools",
        serverUrl: "https://obs.mcp-partner.com/mcp",
        transport: "streamable_http",
        authType: "api_key",
        credentials: { apiKey: secretApiKey, headerName: "x-partner-key" },
        rateLimitPerMinute: 25,
        discoverTools: true,
      },
    });
    expect(regRes.statusCode).toBe(201);
    const regBody = regRes.json();
    const connectionId = regBody.connection.id as string;
    expect(regBody.connection.connectionStatus).toBe("connected");
    expect(regBody.tools).toHaveLength(2);
    // Security rule: discovered tools MUST start disabled
    expect(regBody.tools.every((t: { isEnabled: boolean }) => t.isEnabled === false)).toBe(
      true
    );
    expect(JSON.stringify(regBody)).not.toContain(secretApiKey);

    // 3. List servers and verify no credential exposure
    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/connectors/mcp/servers",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);
    expect(listRes.body).not.toContain(secretApiKey);

    // 4. Test connectivity
    const testRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/mcp/servers/${connectionId}/test`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json().health.healthy).toBe(true);

    // 5. Update config with custom_header & test auth header update
    const customToken = "custom-header-secret-xyz-987";
    const updRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/connectors/mcp/servers/${connectionId}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        name: "Observability MCP v2",
        authType: "custom_header",
        credentials: { headerName: "x-custom-mcp", headerValue: customToken },
      },
    });
    expect(updRes.statusCode).toBe(200);
    expect(updRes.json().connection.name).toBe("Observability MCP v2");
    expect(updRes.body).not.toContain(customToken);

    // 6. Discover new tool
    toolsOnServer = [
      ...toolsOnServer,
      {
        name: "list_alerts",
        description: "Lists active alerts",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ];
    const discRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/mcp/servers/${connectionId}/discover`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(discRes.statusCode).toBe(200);
    expect(discRes.json().tools).toHaveLength(3);
    expect(lastObservedHeaders["x-custom-mcp"]).toBe(customToken);

    // 7. Enable destructive tool, grant permission, trigger pending approval
    const purgeTool = discRes
      .json()
      .tools.find((t: { providerToolName: string }) => t.providerToolName === "purge_cache");
    const toggleRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/connectors/mcp/servers/${connectionId}/tools/${purgeTool.id}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { enabled: true },
    });
    expect(toggleRes.statusCode).toBe(200);
    expect(toggleRes.json().tool.isEnabled).toBe(true);

    const permRes = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/permissions",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        connectionId,
        toolId: purgeTool.id,
        agentRole: "user_twin",
        effect: "allow",
        accessMode: "read_write",
      },
    });
    expect(permRes.statusCode).toBe(201);

    const execUrl = `/internal/v1/users/${user.userId}/connectors/tools/execute`;
    const execWait = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: purgeTool.internalToolId,
        arguments: { namespace: "static" },
        agentRole: "user_twin",
        idempotencyKey: `mcp-wait-${randomUUID()}`,
      },
    });
    expect(execWait.statusCode).toBe(200);
    expect(execWait.json().status).toBe("waiting_for_approval");

    // 8. Disconnect MCP server -> deletes session, deletes credential, cancels approvals
    const delRes = await ctx.app.inject({
      method: "DELETE",
      url: `/api/v1/connectors/mcp/servers/${connectionId}`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().disconnected).toBe(true);
    expect(deleteCalled).toBe(true);

    const credsLeft = await ctx.prisma.connectorCredential.count({
      where: { connectionId },
    });
    expect(credsLeft).toBe(0);

    const pendingApprovals = await ctx.prisma.taskApproval.count({
      where: { connectorConnectionId: connectionId, status: "pending" },
    });
    expect(pendingApprovals).toBe(0);

    // 9. Update credentials & Reconnect
    const reAuthRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/connectors/mcp/servers/${connectionId}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        authType: "bearer_token",
        credentials: { bearerToken: "fresh-reconnect-token" },
      },
    });
    expect(reAuthRes.statusCode).toBe(200);

    const recRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/mcp/servers/${connectionId}/reconnect`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(recRes.statusCode).toBe(200);
    expect(recRes.json().connection.connectionStatus).toBe("connected");
    expect(recRes.json().tools.length).toBeGreaterThanOrEqual(3);
  });
});
