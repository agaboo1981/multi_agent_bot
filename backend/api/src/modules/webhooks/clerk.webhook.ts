import { verifyWebhook } from "@clerk/fastify/webhooks";
import type { WebhookEvent } from "@clerk/fastify/webhooks";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookVerifier = (request: FastifyRequest) => Promise<WebhookEvent>;

function verifySvixRaw(
  rawBody: string,
  headers: FastifyRequest["headers"],
  signingSecret: string
): WebhookEvent {
  const svixId = headers["svix-id"];
  const svixTimestamp = headers["svix-timestamp"];
  const svixSignature = headers["svix-signature"];

  if (
    typeof svixId !== "string" ||
    typeof svixTimestamp !== "string" ||
    typeof svixSignature !== "string"
  ) {
    throw new Error("Missing Svix signature headers.");
  }

  const ts = Number(svixTimestamp);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    throw new Error("Invalid or expired Svix timestamp.");
  }

  const secretBody = signingSecret.startsWith("whsec_")
    ? signingSecret.slice("whsec_".length)
    : signingSecret;
  const secretBytes = Buffer.from(secretBody, "base64");
  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expectedSig = createHmac("sha256", secretBytes)
    .update(signedContent)
    .digest("base64");

  const candidates = svixSignature
    .split(" ")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf(",");
      return idx >= 0 ? part.slice(idx + 1) : part;
    });

  const expectedBuf = Buffer.from(expectedSig, "utf-8");
  const matched = candidates.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf-8");
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
  });

  if (!matched) {
    throw new Error("Invalid Svix signature.");
  }

  return JSON.parse(rawBody) as WebhookEvent;
}

function extractPrimaryEmail(data: Record<string, unknown>): string | null {
  const addresses = Array.isArray(data.email_addresses)
    ? (data.email_addresses as Array<{ id?: string; email_address?: string }>)
    : [];
  const primaryId =
    typeof data.primary_email_address_id === "string"
      ? data.primary_email_address_id
      : null;

  const primary =
    (primaryId ? addresses.find((a) => a.id === primaryId) : undefined) ??
    addresses[0];
  const email = primary?.email_address?.trim().toLowerCase();
  return email || null;
}

function extractClerkDisplayName(data: Record<string, unknown>): string | null {
  const first = typeof data.first_name === "string" ? data.first_name.trim() : "";
  const last = typeof data.last_name === "string" ? data.last_name.trim() : "";
  const full = [first, last].filter(Boolean).join(" ").trim();
  if (full) return full;
  if (typeof data.username === "string" && data.username.trim()) {
    return data.username.trim();
  }
  return null;
}

export function registerClerkWebhookRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  options: {
    signingSecret?: string;
    verifier?: WebhookVerifier;
  } = {}
): void {
  app.register(async function clerkWebhookPlugin(scope) {
    // Capture raw request body string so Svix HMAC verification never breaks on whitespace
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, body, done) => {
        done(null, body);
      }
    );

    scope.post("/api/webhooks/clerk", async (request, reply) => {
      const secret =
        options.signingSecret ?? process.env.CLERK_WEBHOOK_SIGNING_SECRET;

      let event: WebhookEvent;
      try {
        if (options.verifier) {
          event = await options.verifier(request);
        } else if (typeof request.body === "string") {
          if (!secret) {
            return reply.code(400).send({
              error: "invalid_webhook_signature",
              message: "Webhook signing secret is not configured.",
            });
          }
          event = verifySvixRaw(request.body, request.headers, secret);
        } else {
          event = await verifyWebhook(request, { signingSecret: secret });
        }
      } catch {
        return reply.code(400).send({
          error: "invalid_webhook_signature",
          message: "Webhook signature verification failed.",
        });
      }

      if (event.type === "user.deleted") {
        const clerkUserId = event.data.id;
        if (clerkUserId) {
          await prisma.user.updateMany({
            where: { clerkUserId },
            data: { status: "inactive" },
          });
        }
        return reply.code(200).send({ received: true });
      }

      if (event.type === "user.updated") {
        const data = event.data as unknown as Record<string, unknown>;
        const clerkUserId = typeof data.id === "string" ? data.id : null;
        if (!clerkUserId) {
          return reply.code(204).send();
        }

        const existingUser = await prisma.user.findUnique({
          where: { clerkUserId },
          include: { profile: true },
        });
        if (!existingUser) {
          return reply.code(204).send();
        }

        const nextEmail = extractPrimaryEmail(data);
        const nextClerkName = extractClerkDisplayName(data);

        await prisma.$transaction(async (tx) => {
          await tx.user.update({
            where: { id: existingUser.id },
            data: {
              ...(nextEmail !== null ? { email: nextEmail } : {}),
              ...(nextClerkName !== null ? { displayName: nextClerkName } : {}),
            },
          });

          if (
            nextClerkName !== null &&
            existingUser.profile &&
            existingUser.profile.displayName === existingUser.displayName
          ) {
            await tx.userProfile.update({
              where: { userId: existingUser.id },
              data: { displayName: nextClerkName },
            });
          }
        });

        return reply.code(200).send({ received: true });
      }

      return reply.code(204).send();
    });
  });
}
