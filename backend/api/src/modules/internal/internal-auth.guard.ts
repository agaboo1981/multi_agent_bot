import type { FastifyReply, FastifyRequest } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import { buildCanonical } from "../../shared/internal-signature.js";

const MAX_TIMESTAMP_SKEW_SECONDS = 60;

export function createInternalAuthGuard(secret: string | undefined) {
  return async function authenticateInternal(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    if (!secret || secret.length < 16) {
      reply.code(503).send({
        error: "internal_auth_unconfigured",
        message: "Internal service authentication secret is not configured.",
      });
      return;
    }

    const rawTimestamp = request.headers["x-internal-timestamp"];
    const rawSignature = request.headers["x-internal-signature"];
    if (typeof rawTimestamp !== "string" || typeof rawSignature !== "string") {
      reply.code(401).send({
        error: "unauthorized",
        message: "Missing internal authentication headers.",
      });
      return;
    }

    const timestamp = Number(rawTimestamp);
    if (!Number.isFinite(timestamp) || !Number.isInteger(timestamp)) {
      reply.code(401).send({
        error: "unauthorized",
        message: "Invalid internal timestamp.",
      });
      return;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestamp) > MAX_TIMESTAMP_SKEW_SECONDS) {
      reply.code(401).send({
        error: "unauthorized",
        message: "Expired internal request timestamp.",
      });
      return;
    }

    const canonical = buildCanonical(timestamp, request.method, request.url);
    const expectedHex = createHmac("sha256", secret).update(canonical).digest("hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const providedHex = rawSignature.trim().toLowerCase();

    if (!/^[0-9a-f]{64}$/.test(providedHex)) {
      reply.code(401).send({
        error: "unauthorized",
        message: "Malformed internal signature.",
      });
      return;
    }

    const providedBuf = Buffer.from(providedHex, "hex");
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      reply.code(401).send({
        error: "unauthorized",
        message: "Invalid internal signature.",
      });
      return;
    }
  };
}
