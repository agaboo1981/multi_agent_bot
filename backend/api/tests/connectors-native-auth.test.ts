import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  decryptSecretPayload,
  encryptSecretPayload,
  resolveConnectorEncryptionKey,
} from "../src/modules/connectors/crypto.service.js";
import { clearGatewayRuntimeState } from "../src/modules/connectors/gateway.service.js";
import type { ManagedConnectorProviderAdapter } from "../src/modules/connectors/managed/managed-provider.interface.js";
import { ManagedProviderRegistry } from "../src/modules/connectors/managed/managed-provider.registry.js";
import type { NetworkSecurityPolicy } from "../src/modules/connectors/network-guard.js";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  signTestInternalRequest,
  type TestContext,
} from "./helpers/test-app.js";

const TEST_ENC_KEY = Buffer.alloc(32, 0x51).toString("base64");

function jsonRes(url: string, data: unknown, status = 200) {
  return {
    status,
    url,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(data), "utf8"),
  };
}

describe("Milestone 9 — Native Connectors, OAuth2/PKCE, Crypto & Managed Provider Adapter", () => {
  let ctx: TestContext;
  let httpResponder: NonNullable<NetworkSecurityPolicy["transport"]>;
  const customManagedRegistry = new ManagedProviderRegistry();

  const mockManagedAdapter: ManagedConnectorProviderAdapter = {
    key: "acme_managed",
    name: "Acme Managed Adapter",
    isConfigured: () => true,
    healthCheck: async () => ({
      healthy: true,
      status: "ok",
      latencyMs: 4,
    }),
    listTools: async () => ({
      tools: [
        {
          providerToolName: "crm_lookup",
          name: "CRM Lookup",
          description: "Look up an account record in managed CRM",
          inputSchema: {
            type: "object",
            properties: { accountName: { type: "string" } },
            required: ["accountName"],
          },
          riskLevel: "read_only",
          isIdempotent: true,
        },
      ],
    }),
    executeTool: async (input) => ({
      data: { matchedAccount: input.args.accountName, tier: "enterprise" },
      untrusted: true as const,
      providerCostMicroUsd: 250,
    }),
  };
  customManagedRegistry.register(mockManagedAdapter);

  const networkPolicy: NetworkSecurityPolicy = {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
    transport: async (req) => httpResponder(req),
  };

  beforeAll(async () => {
    httpResponder = async (req) => jsonRes(req.url, { ok: true });
    ctx = await setupTestApp({
      connectorRuntime: {
        encryptionKey: TEST_ENC_KEY,
        networkPolicy,
        managedProviders: customManagedRegistry,
        oauthOverrides: {
          github: { clientId: "gh-client-123", clientSecret: "gh-secret-123" },
          gmail: { clientId: "google-client-123", clientSecret: "google-secret-123" },
          google_calendar: {
            clientId: "google-client-123",
            clientSecret: "google-secret-123",
          },
          google_drive: {
            clientId: "google-client-123",
            clientSecret: "google-secret-123",
          },
          notion: { clientId: "notion-client-123", clientSecret: "notion-secret-123" },
          slack: { clientId: "slack-client-123", clientSecret: "slack-secret-123" },
        },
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
    httpResponder = async (req) => jsonRes(req.url, { ok: true });
  });

  it("enforces production CONNECTOR_ENCRYPTION_KEY presence and binds encrypted secrets via AAD", () => {
    const prevKey = process.env.CONNECTOR_ENCRYPTION_KEY;
    delete process.env.CONNECTOR_ENCRYPTION_KEY;
    try {
      expect(() => resolveConnectorEncryptionKey(undefined, "production")).toThrowError();
    } finally {
      if (prevKey !== undefined) process.env.CONNECTOR_ENCRYPTION_KEY = prevKey;
    }

    const encrypted = encryptSecretPayload(
      { accessToken: "top-secret-token" },
      {
        connectionId: "conn-1",
        userId: "user-1",
        workspaceId: "ws-1",
        purpose: "credential",
      },
      TEST_ENC_KEY
    );

    expect(
      decryptSecretPayload<{ accessToken: string }>(
        encrypted,
        {
          connectionId: "conn-1",
          userId: "user-1",
          workspaceId: "ws-1",
          purpose: "credential",
        },
        TEST_ENC_KEY
      )
    ).toEqual({ accessToken: "top-secret-token" });

    // Wrong AAD must fail decryption
    expect(() =>
      decryptSecretPayload(
        encrypted,
        {
          connectionId: "conn-1",
          userId: "user-2",
          workspaceId: "ws-1",
          purpose: "credential",
        },
        TEST_ENC_KEY
      )
    ).toThrowError();
  });

  it("enforces OAuth2+PKCE initiation, anti-fixation across users, single-use replay rejection, expiry, token refresh, and remote revocation", async () => {
    const userA = await registerTestUser(ctx.app, "oauth-a@example.com", "User A");
    const userB = await registerTestUser(ctx.app, "oauth-b@example.com", "User B");

    let seenCodeVerifier: string | null = null;
    let revokedEndpointCalled = false;
    let refreshedEndpointCalled = false;

    httpResponder = async (req) => {
      if (req.url === "https://github.com/login/oauth/access_token") {
        const body = String(req.body ?? "");
        const params = new URLSearchParams(body);
        if (params.get("grant_type") === "refresh_token") {
          refreshedEndpointCalled = true;
          return jsonRes(req.url, {
            access_token: "gho_refreshed_access_token",
            refresh_token: "ghr_refreshed_refresh_token",
            expires_in: 3600,
            scope: "repo read:user",
          });
        }
        seenCodeVerifier = params.get("code_verifier");
        return jsonRes(req.url, {
          access_token: "gho_initial_access_token",
          refresh_token: "ghr_initial_refresh_token",
          token_type: "bearer",
          expires_in: 30, // nearly expired so gateway refreshes automatically
          scope: "repo read:user",
        });
      }
      if (req.url === "https://api.github.com/user") {
        return jsonRes(req.url, {
          id: 9001,
          login: "octo-alice",
          name: "Alice",
        });
      }
      if (
        req.method === "DELETE" &&
        req.url.startsWith("https://api.github.com/applications/gh-client-123/token")
      ) {
        revokedEndpointCalled = true;
        return { status: 204, url: req.url, headers: {}, body: Buffer.alloc(0) };
      }
      if (req.url.startsWith("https://api.github.com/user/repos")) {
        expect(req.headers?.["authorization"]).toBe("Bearer gho_refreshed_access_token");
        return jsonRes(req.url, [
          {
            id: 1,
            full_name: "octo-alice/twin-repo",
            private: false,
            html_url: "https://github.com/octo-alice/twin-repo",
          },
        ]);
      }
      return jsonRes(req.url, {});
    };

    // 1. User A initiates GitHub OAuth
    const initA = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/connections",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        providerKey: "github",
        name: "Alice GitHub",
        authType: "oauth2",
      },
    });
    expect(initA.statusCode).toBe(201);
    const connIdA = initA.json().connection.id as string;
    const stateA = initA.json().state as string;
    const authUrl = new URL(initA.json().authorizationUrl as string);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();

    // User B initiates own pending connection to test cross-user state fixation
    const initB = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/connections",
      headers: { authorization: `Bearer ${userB.token}` },
      payload: {
        providerKey: "github",
        name: "Bob GitHub",
        authType: "oauth2",
      },
    });
    expect(initB.statusCode).toBe(201);
    const connIdB = initB.json().connection.id as string;

    // 2. User B tries submitting User A's state on User B's connection -> 403 anti-fixation
    const fixateRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${connIdB}/oauth/callback`,
      headers: { authorization: `Bearer ${userB.token}` },
      payload: { state: stateA, code: "auth-code-123" },
    });
    expect(fixateRes.statusCode).toBe(403);
    expect(fixateRes.json().error).toBe("invalid_oauth_state");

    // 3. User A completes OAuth via callback
    const completeA = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${connIdA}/oauth/callback`,
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { state: stateA, code: "auth-code-123" },
    });
    expect(completeA.statusCode).toBe(200);
    expect(completeA.json().connection.connectionStatus).toBe("connected");
    expect(completeA.json().connection.externalAccountId).toBe("9001");
    expect(seenCodeVerifier).toBeTruthy();

    // 4. Replay of same state fails -> 409 oauth_state_replayed
    const replayRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${connIdA}/complete`,
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { state: stateA, code: "auth-code-123" },
    });
    expect(replayRes.statusCode).toBe(409);
    expect(replayRes.json().error).toBe("oauth_state_replayed");

    // 5. Expired state on User B -> 410 oauth_state_expired
    await ctx.prisma.connectorOAuthState.updateMany({
      where: { connectionId: connIdB },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${connIdB}/complete`,
      headers: { authorization: `Bearer ${userB.token}` },
      payload: { state: initB.json().state, code: "auth-code-expired" },
    });
    expect(expRes.statusCode).toBe(410);
    expect(expRes.json().error).toBe("oauth_state_expired");

    // 6. Enable list_repositories and grant permission -> auto-refreshes nearly expired token during execution!
    const listReposTool = completeA
      .json()
      .tools.find(
        (t: { providerToolName: string }) => t.providerToolName === "list_repositories"
      );
    await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/connectors/connections/${connIdA}/tools/${listReposTool.id}`,
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { enabled: true },
    });
    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/permissions",
      headers: { authorization: `Bearer ${userA.token}` },
      payload: {
        connectionId: connIdA,
        toolId: listReposTool.id,
        agentRole: "user_twin",
        effect: "allow",
        accessMode: "read_only",
      },
    });

    const execUrl = `/internal/v1/users/${userA.userId}/connectors/tools/execute`;
    const execRes = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: userA.workspaceId,
        internalToolId: listReposTool.internalToolId,
        arguments: { visibility: "all", perPage: 5 },
        agentRole: "user_twin",
        idempotencyKey: `gh-refresh-${randomUUID()}`,
      },
    });
    expect(execRes.statusCode).toBe(200);
    expect(execRes.json().status).toBe("completed");
    expect(refreshedEndpointCalled).toBe(true);

    // 7. Disconnect -> remote GitHub revocation + credential deletion
    const discRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${connIdA}/disconnect`,
      headers: { authorization: `Bearer ${userA.token}` },
    });
    expect(discRes.statusCode).toBe(200);
    expect(discRes.json().remoteRevoked).toBe(true);
    expect(revokedEndpointCalled).toBe(true);
    expect(
      await ctx.prisma.connectorCredential.count({ where: { connectionId: connIdA } })
    ).toBe(0);
  });

  it("supports multiple accounts per provider and marks unauthorized tokens without refresh_token as degraded/expired", async () => {
    const user = await registerTestUser(ctx.app, "multi-acc@example.com", "Multi User");

    httpResponder = async (req) => {
      const auth = req.headers?.["authorization"];
      if (req.url === "https://api.github.com/user") {
        if (auth === "Bearer tok-acc-1") {
          return jsonRes(req.url, { id: 101, login: "personal-acct" });
        }
        return jsonRes(req.url, { id: 202, login: "work-acct" });
      }
      if (req.url.startsWith("https://api.github.com/user/repos")) {
        if (auth === "Bearer tok-acc-1") {
          return jsonRes(req.url, [{ id: 1, full_name: "personal-acct/notes" }]);
        }
        // Account 2 token revoked upstream
        return jsonRes(req.url, { message: "Bad credentials" }, 401);
      }
      return jsonRes(req.url, {});
    };

    const acc1 = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/connections",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        providerKey: "github",
        name: "Personal GitHub",
        authType: "bearer_token",
        credentials: { bearerToken: "tok-acc-1" },
      },
    });
    const acc2 = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/connections",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        providerKey: "github",
        name: "Work GitHub",
        authType: "bearer_token",
        credentials: { bearerToken: "tok-acc-2" },
      },
    });
    expect(acc1.statusCode).toBe(201);
    expect(acc2.statusCode).toBe(201);
    expect(acc1.json().connection.externalAccountId).toBe("101");
    expect(acc2.json().connection.externalAccountId).toBe("202");

    const t1 = acc1
      .json()
      .tools.find(
        (t: { providerToolName: string }) => t.providerToolName === "list_repositories"
      );
    const t2 = acc2
      .json()
      .tools.find(
        (t: { providerToolName: string }) => t.providerToolName === "list_repositories"
      );
    expect(t1.internalToolId).not.toBe(t2.internalToolId);

    for (const [cId, tId] of [
      [acc1.json().connection.id, t1.id],
      [acc2.json().connection.id, t2.id],
    ]) {
      await ctx.app.inject({
        method: "PATCH",
        url: `/api/v1/connectors/connections/${cId}/tools/${tId}`,
        headers: { authorization: `Bearer ${user.token}` },
        payload: { enabled: true },
      });
      await ctx.app.inject({
        method: "POST",
        url: "/api/v1/connectors/permissions",
        headers: { authorization: `Bearer ${user.token}` },
        payload: {
          connectionId: cId,
          toolId: tId,
          agentRole: "user_twin",
          effect: "allow",
          accessMode: "read_only",
        },
      });
    }

    const execUrl = `/internal/v1/users/${user.userId}/connectors/tools/execute`;
    const r1 = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: t1.internalToolId,
        arguments: {},
        agentRole: "user_twin",
      },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().status).toBe("completed");
    expect(r1.json().output.repositories[0].fullName).toBe("personal-acct/notes");

    const r2 = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: t2.internalToolId,
        arguments: {},
        agentRole: "user_twin",
      },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().status).toBe("failed");

    const conn2After = await ctx.prisma.connectorConnection.findUniqueOrThrow({
      where: { id: acc2.json().connection.id },
    });
    expect(conn2After.authStatus).toBe("expired");
    expect(conn2After.connectionStatus).toBe("degraded");
  });

  it("executes representative mocked tools across all 6 native providers and blocks Gmail CRLF header injection", async () => {
    const user = await registerTestUser(ctx.app, "all-native@example.com", "Native Suite");

    httpResponder = async (req) => {
      // Profiles
      if (req.url === "https://api.github.com/user") {
        return jsonRes(req.url, { id: 1, login: "octo" });
      }
      if (req.url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        return jsonRes(req.url, { emailAddress: "alice@example.com" });
      }
      if (req.url === "https://www.googleapis.com/calendar/v3/calendars/primary") {
        return jsonRes(req.url, { id: "primary", summary: "Alice Calendar" });
      }
      if (req.url.startsWith("https://www.googleapis.com/drive/v3/about")) {
        return jsonRes(req.url, {
          user: {
            displayName: "Alice",
            emailAddress: "alice@example.com",
            permissionId: "perm-1",
          },
        });
      }
      if (req.url === "https://api.notion.com/v1/users/me") {
        return jsonRes(req.url, { id: "notion-bot-1", name: "Twin Bot", type: "bot" });
      }
      if (req.url === "https://slack.com/api/auth.test") {
        return jsonRes(req.url, {
          ok: true,
          team: "Twin Org",
          user: "twinbot",
          team_id: "T123",
          user_id: "U123",
        });
      }

      // GitHub create_issue
      if (req.method === "POST" && req.url === "https://api.github.com/repos/org/app/issues") {
        return jsonRes(req.url, {
          id: 55,
          number: 42,
          title: "Fix OAuth",
          state: "open",
          html_url: "https://github.com/org/app/issues/42",
        }, 201);
      }
      // Gmail search + draft + send
      if (req.url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages?")) {
        return jsonRes(req.url, { messages: [{ id: "msg-1", threadId: "thr-1" }] });
      }
      if (
        req.method === "POST" &&
        req.url === "https://gmail.googleapis.com/gmail/v1/users/me/drafts"
      ) {
        return jsonRes(req.url, { id: "draft-1", message: { id: "m-2", threadId: "thr-2" } });
      }
      // Calendar list_events + freeBusy
      if (
        req.method === "GET" &&
        req.url.includes("calendar/v3/calendars/primary/events")
      ) {
        return jsonRes(req.url, { items: [{ id: "ev-1", summary: "Design Sync" }] });
      }
      // Drive list_files
      if (req.url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
        return jsonRes(req.url, {
          files: [{ id: "file-1", name: "Roadmap.pdf", mimeType: "application/pdf" }],
        });
      }
      // Notion search_pages & get_page
      if (req.url === "https://api.notion.com/v1/search") {
        return jsonRes(req.url, {
          results: [
            {
              id: "0123456789abcdef0123456789abcdef",
              object: "page",
              url: "https://notion.so/page",
            },
          ],
        });
      }
      if (
        req.url === "https://api.notion.com/v1/pages/0123456789abcdef0123456789abcdef"
      ) {
        return jsonRes(req.url, {
          id: "0123456789abcdef0123456789abcdef",
          object: "page",
          properties: {},
        });
      }
      // Slack list_channels & post_message
      if (req.url.startsWith("https://slack.com/api/conversations.list")) {
        return jsonRes(req.url, {
          ok: true,
          channels: [{ id: "C0123ABCD", name: "engineering", is_private: false }],
        });
      }
      if (req.url === "https://slack.com/api/chat.postMessage") {
        return jsonRes(req.url, { ok: true, channel: "C0123ABCD", ts: "1700000000.001" });
      }

      return jsonRes(req.url, { ok: true });
    };

    const specs = [
      { providerKey: "github", authType: "bearer_token", creds: { bearerToken: "gh-t" } },
      { providerKey: "gmail", authType: "oauth2", creds: { accessToken: "gm-t" } },
      { providerKey: "google_calendar", authType: "oauth2", creds: { accessToken: "gc-t" } },
      { providerKey: "google_drive", authType: "oauth2", creds: { accessToken: "gd-t" } },
      { providerKey: "notion", authType: "bearer_token", creds: { bearerToken: "nt-t" } },
      { providerKey: "slack", authType: "bearer_token", creds: { bearerToken: "sl-t" } },
    ] as const;

    const toolsByProvider: Record<string, Record<string, { id: string; internalToolId: string }>> =
      {};

    for (const s of specs) {
      const created = await ctx.app.inject({
        method: "POST",
        url: "/api/v1/connectors/connections",
        headers: { authorization: `Bearer ${user.token}` },
        payload: {
          providerKey: s.providerKey,
          name: `${s.providerKey} conn`,
          authType: s.authType,
          credentials: s.creds,
        },
      });
      expect(created.statusCode).toBe(201);
      const cId = created.json().connection.id as string;
      toolsByProvider[s.providerKey] = {};
      for (const tool of created.json().tools as Array<{
        id: string;
        providerToolName: string;
        internalToolId: string;
      }>) {
        toolsByProvider[s.providerKey]![tool.providerToolName] = {
          id: tool.id,
          internalToolId: tool.internalToolId,
        };
        await ctx.app.inject({
          method: "PATCH",
          url: `/api/v1/connectors/connections/${cId}/tools/${tool.id}`,
          headers: { authorization: `Bearer ${user.token}` },
          payload: { enabled: true },
        });
      }
      await ctx.app.inject({
        method: "POST",
        url: "/api/v1/connectors/permissions",
        headers: { authorization: `Bearer ${user.token}` },
        payload: {
          connectionId: cId,
          agentRole: "user_twin",
          effect: "allow",
          accessMode: "read_write",
        },
      });
    }

    const execUrl = `/internal/v1/users/${user.userId}/connectors/tools/execute`;

    // 1. GitHub consequential write -> approval -> execute
    const ghIssueTool = toolsByProvider.github!["create_issue"]!;
    const ghWait = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: ghIssueTool.internalToolId,
        arguments: { owner: "org", repo: "app", title: "Fix OAuth" },
        agentRole: "user_twin",
      },
    });
    expect(ghWait.statusCode).toBe(200);
    expect(ghWait.json().status).toBe("waiting_for_approval");

    const ghApprove = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/approvals/${ghWait.json().approval.approvalId}/approve`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    expect(ghApprove.statusCode).toBe(200);

    const ghExec = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: ghIssueTool.internalToolId,
        arguments: { owner: "org", repo: "app", title: "Fix OAuth" },
        agentRole: "user_twin",
        approvalId: ghWait.json().approval.approvalId,
      },
    });
    expect(ghExec.statusCode).toBe(200);
    expect(ghExec.json().status).toBe("completed");
    expect(ghExec.json().output.number).toBe(42);

    // 2. Gmail read + draft + CRLF injection block on send_email
    const gmSearch = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.gmail!["search_emails"]!.internalToolId,
        arguments: { query: "from:boss" },
        agentRole: "user_twin",
      },
    });
    expect(gmSearch.statusCode).toBe(200);
    expect(gmSearch.json().status).toBe("completed");

    const gmDraft = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.gmail!["create_draft"]!.internalToolId,
        arguments: { to: "team@example.com", subject: "Weekly sync", body: "Hello team" },
        agentRole: "user_twin",
      },
    });
    expect(gmDraft.statusCode).toBe(200);
    expect(gmDraft.json().status).toBe("completed");

    // CRLF header injection must fail even when approved!
    const sendEmailArgs = {
      to: "victim@example.com\r\nBcc: evil@attacker.com",
      subject: "Hello",
      body: "Hi",
    };
    const sendWait = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.gmail!["send_email"]!.internalToolId,
        arguments: sendEmailArgs,
        agentRole: "user_twin",
      },
    });
    expect(sendWait.json().status).toBe("waiting_for_approval");
    await ctx.app.inject({
      method: "POST",
      url: `/api/v1/approvals/${sendWait.json().approval.approvalId}/approve`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: {},
    });
    const sendCrlfBlocked = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.gmail!["send_email"]!.internalToolId,
        arguments: sendEmailArgs,
        agentRole: "user_twin",
        approvalId: sendWait.json().approval.approvalId,
      },
    });
    expect(sendCrlfBlocked.statusCode).toBe(200);
    expect(sendCrlfBlocked.json().status).toBe("failed");
    expect(sendCrlfBlocked.json().error.code).toBe("crlf_header_injection_rejected");

    // 3. Google Calendar
    const calRes = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.google_calendar!["list_events"]!.internalToolId,
        arguments: { maxResults: 5 },
        agentRole: "user_twin",
      },
    });
    expect(calRes.statusCode).toBe(200);
    expect(calRes.json().status).toBe("completed");
    expect(calRes.json().output.events[0].summary).toBe("Design Sync");

    // 4. Google Drive
    const drvRes = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.google_drive!["list_files"]!.internalToolId,
        arguments: { pageSize: 10 },
        agentRole: "user_twin",
      },
    });
    expect(drvRes.statusCode).toBe(200);
    expect(drvRes.json().status).toBe("completed");
    expect(drvRes.json().output.files[0].name).toBe("Roadmap.pdf");

    // 5. Notion
    const notSearch = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.notion!["search_pages"]!.internalToolId,
        arguments: { query: "Q4" },
        agentRole: "user_twin",
      },
    });
    expect(notSearch.statusCode).toBe(200);
    expect(notSearch.json().status).toBe("completed");

    const notGet = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.notion!["get_page"]!.internalToolId,
        arguments: { pageId: "0123456789abcdef0123456789abcdef" },
        agentRole: "user_twin",
      },
    });
    expect(notGet.statusCode).toBe(200);
    expect(notGet.json().status).toBe("completed");

    // 6. Slack
    const slkList = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: toolsByProvider.slack!["list_channels"]!.internalToolId,
        arguments: {},
        agentRole: "user_twin",
      },
    });
    expect(slkList.statusCode).toBe(200);
    expect(slkList.json().status).toBe("completed");
    expect(slkList.json().output.channels[0].id).toBe("C0123ABCD");
  });

  it("supports optional ManagedConnectorProviderAdapter via ManagedProviderRegistry without Composio", async () => {
    const user = await registerTestUser(ctx.app, "managed-user@example.com", "Managed User");

    const def = await ctx.prisma.connectorDefinition.create({
      data: {
        key: "acme_managed",
        category: "managed",
        name: "Acme Managed",
        description: "Test managed connector",
        authTypesJson: ["oauth2"],
        defaultScopesJson: [],
        isEnabled: true,
        metadataJson: {},
      },
    });

    const conn = await ctx.prisma.connectorConnection.create({
      data: {
        definitionId: def.id,
        providerKey: "acme_managed",
        managedProviderKey: "acme_managed",
        category: "managed",
        userId: user.userId,
        workspaceId: user.workspaceId,
        name: "Acme CRM",
        authType: "oauth2",
        authStatus: "authenticated",
        connectionStatus: "connected",
        externalAccountId: "ext-managed-99",
        configJson: {},
        scopesJson: [],
      },
    });

    const healthRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${conn.id}/health`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().health.healthy).toBe(true);

    const refreshRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/connectors/connections/${conn.id}/tools/refresh`,
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json().tools).toHaveLength(1);
    const tool = refreshRes.json().tools[0];
    expect(tool.isEnabled).toBe(false);
    expect(tool.isUntrustedMetadata).toBe(true);

    await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/connectors/connections/${conn.id}/tools/${tool.id}`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { enabled: true },
    });
    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/connectors/permissions",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        connectionId: conn.id,
        toolId: tool.id,
        agentRole: "user_twin",
        effect: "allow",
        accessMode: "read_only",
      },
    });

    const execUrl = `/internal/v1/users/${user.userId}/connectors/tools/execute`;
    const execRes = await ctx.app.inject({
      method: "POST",
      url: execUrl,
      headers: signTestInternalRequest("POST", execUrl),
      payload: {
        workspaceId: user.workspaceId,
        internalToolId: tool.internalToolId,
        arguments: { accountName: "Globex" },
        agentRole: "user_twin",
      },
    });
    expect(execRes.statusCode).toBe(200);
    expect(execRes.json().status).toBe("completed");
    expect(execRes.json().output).toEqual({
      matchedAccount: "Globex",
      tier: "enterprise",
    });

    const execRow = await ctx.prisma.connectorToolExecution.findUniqueOrThrow({
      where: { id: execRes.json().executionId },
    });
    expect(execRow.providerCostMicroUsd).toBe(250);
    expect(execRow.billedUnits).toBeGreaterThan(0);
  });
});
