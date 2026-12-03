import type { PrismaClient } from "@prisma/client";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  role: string;
  email: string;
}

interface JwtPayload {
  sub: string;
  workspaceId: string;
  email: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

export function createAuthGuard(prisma: PrismaClient) {
  return async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ error: "unauthorized", message: "Valid bearer token required." });
      return;
    }

    const payload = request.user as Partial<JwtPayload> | undefined;
    if (!payload?.sub || !payload?.workspaceId) {
      reply.code(401).send({ error: "unauthorized", message: "Malformed token claims." });
      return;
    }

    // Verify active user & workspace membership in PostgreSQL (never trust raw client claims alone)
    const membership = await prisma.workspaceMembership.findFirst({
      where: {
        userId: payload.sub,
        workspaceId: payload.workspaceId,
        status: "active",
        user: { status: "active" },
      },
      include: { user: { select: { email: true } } },
    });

    if (!membership) {
      reply.code(403).send({
        error: "forbidden",
        message: "Active workspace membership not found.",
      });
      return;
    }

    request.authContext = {
      userId: membership.userId,
      workspaceId: membership.workspaceId,
      role: membership.role,
      email: membership.user.email,
    };
  };
}
