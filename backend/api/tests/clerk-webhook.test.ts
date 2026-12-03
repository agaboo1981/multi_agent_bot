import type { WebhookEvent } from "@clerk/fastify/webhooks";
import type { PrismaClient } from "@prisma/client";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  createTestClerkToken,
  createTestPrisma,
  registerTestUser,
  resetDatabase,
  TEST_INTERNAL_SECRET,
} from "./helpers/test-app.js";
import type { FastifyInstance, FastifyRequest } from "fastify";

const TEST_WEBHOOK_SECRET = `whsec_${Buffer.from("super-secret-svix-signing-key-32bytes").toString("base64")}`;

function testClerkResolver(request: FastifyRequest) {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(header.slice("Bearer ".length).trim(), "base64url").toString("utf-8")
    );
    return parsed?.clerkUserId ? parsed : null;
  } catch {
    return null;
  }
}

function signSvixPayload(rawBody: string, secret = TEST_WEBHOOK_SECRET) {
  const svixId = `msg_${Date.now()}`;
  const svixTimestamp = String(Math.floor(Date.now() / 1000));
  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const signature = createHmac("sha256", secretBytes)
    .update(`${svixId}.${svixTimestamp}.${rawBody}`)
    .digest("base64");

  return {
    "svix-id": svixId,
    "svix-timestamp": svixTimestamp,
    "svix-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

describe("Clerk Webhook Sync (Task 10)", () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;

  beforeAll(async () => {
    prisma = createTestPrisma();
    await prisma.$connect();
    await resetDatabase(prisma);
    app = await buildApp({
      prisma,
      clerkAuthResolver: testClerkResolver,
      internalServiceSecret: TEST_INTERNAL_SECRET,
      clerkWebhookSigningSecret: TEST_WEBHOOK_SECRET,
    });
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("rejects invalid webhook signatures with 400", async () => {
    const payload = JSON.stringify({
      type: "user.deleted",
      data: { id: "user_123" },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: {
        "svix-id": "msg_bad",
        "svix-timestamp": String(Math.floor(Date.now() / 1000)),
        "svix-signature": "v1,badsignature",
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode).toBe(400);
  });

  it("marks user inactive on user.deleted so subsequent API calls return 403", async () => {
    const user = await registerTestUser(app, "del@example.com", "DelUser", "user_del_1");

    const rawBody = JSON.stringify({
      type: "user.deleted",
      data: { id: user.clerkUserId, deleted: true },
    } satisfies Partial<WebhookEvent>);

    const whRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: signSvixPayload(rawBody),
      payload: rawBody,
    });
    expect(whRes.statusCode).toBe(200);

    const meRes = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: {
        authorization: `Bearer ${createTestClerkToken({ clerkUserId: user.clerkUserId })}`,
      },
    });
    expect(meRes.statusCode).toBe(403);
  });

  it("updates email and displayName on user.updated only if user has not edited profile displayName", async () => {
    const unedited = await registerTestUser(app, "u1@example.com", "Old Name", "user_upd_1");
    const edited = await registerTestUser(app, "u2@example.com", "Initial Name", "user_upd_2");

    // User 2 customizes their Twin profile display name
    await app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${edited.token}` },
      payload: { displayName: "Custom Nickname" },
    });

    // Update User 1 via Clerk webhook -> both email and profile.displayName update
    const body1 = JSON.stringify({
      type: "user.updated",
      data: {
        id: unedited.clerkUserId,
        first_name: "New",
        last_name: "Name",
        primary_email_address_id: "idn_1",
        email_addresses: [{ id: "idn_1", email_address: "u1-new@example.com" }],
      },
    });
    const res1 = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: signSvixPayload(body1),
      payload: body1,
    });
    expect(res1.statusCode).toBe(200);

    const prof1 = await prisma.userProfile.findUnique({ where: { userId: unedited.userId } });
    const dbUser1 = await prisma.user.findUnique({ where: { id: unedited.userId } });
    expect(dbUser1?.email).toBe("u1-new@example.com");
    expect(prof1?.displayName).toBe("New Name");

    // Update User 2 via Clerk webhook -> email updates, but custom profile displayName is preserved
    const body2 = JSON.stringify({
      type: "user.updated",
      data: {
        id: edited.clerkUserId,
        first_name: "Clerk",
        last_name: "Renamed",
        primary_email_address_id: "idn_2",
        email_addresses: [{ id: "idn_2", email_address: "u2-new@example.com" }],
      },
    });
    const res2 = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: signSvixPayload(body2),
      payload: body2,
    });
    expect(res2.statusCode).toBe(200);

    const prof2 = await prisma.userProfile.findUnique({ where: { userId: edited.userId } });
    const dbUser2 = await prisma.user.findUnique({ where: { id: edited.userId } });
    expect(dbUser2?.email).toBe("u2-new@example.com");
    expect(prof2?.displayName).toBe("Custom Nickname");
  });

  it("returns 204 for unknown users or unhandled event types", async () => {
    const unknownUser = JSON.stringify({
      type: "user.updated",
      data: { id: "user_does_not_exist", first_name: "Ghost", email_addresses: [] },
    });
    const res1 = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: signSvixPayload(unknownUser),
      payload: unknownUser,
    });
    expect(res1.statusCode).toBe(204);

    const otherEvt = JSON.stringify({
      type: "session.created",
      data: { id: "sess_1" },
    });
    const res2 = await app.inject({
      method: "POST",
      url: "/api/webhooks/clerk",
      headers: signSvixPayload(otherEvt),
      payload: otherEvt,
    });
    expect(res2.statusCode).toBe(204);
  });
});
