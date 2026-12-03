import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../../shared/password.js";
import { createAuthGuard } from "./auth.guard.js";

const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(120),
  workspaceName: z.string().trim().min(1).max(120).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

function slugifyWorkspace(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "workspace"}-${randomUUID().slice(0, 8)}`;
}

export function registerAuthRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const authenticate = createAuthGuard(prisma);

  app.post("/api/v1/auth/register", async (request, reply) => {
    const input = registerSchema.parse(request.body);
    const email = input.email.toLowerCase();

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return reply.code(409).send({
        error: "conflict",
        message: "An account with this email already exists.",
      });
    }

    const passwordHash = await hashPassword(input.password);
    const workspaceName = input.workspaceName ?? `${input.displayName}'s Workspace`;

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          passwordHash,
          displayName: input.displayName,
        },
      });

      const workspace = await tx.workspace.create({
        data: {
          name: workspaceName,
          slug: slugifyWorkspace(workspaceName),
          ownerUserId: user.id,
        },
      });

      await tx.workspaceMembership.create({
        data: {
          workspaceId: workspace.id,
          userId: user.id,
          role: "owner",
          status: "active",
        },
      });

      await tx.userProfile.create({
        data: {
          userId: user.id,
          workspaceId: workspace.id,
          displayName: input.displayName,
          onboardingStatus: "not_started",
        },
      });

      await tx.userMemorySettings.create({
        data: {
          userId: user.id,
          workspaceId: workspace.id,
          automaticMemoryEnabled: true,
          askBeforeSensitive: true,
          checkInsEnabled: true,
          checkInFrequencyDays: 7,
        },
      });

      return { user, workspace };
    });

    const token = app.jwt.sign(
      {
        sub: created.user.id,
        workspaceId: created.workspace.id,
        email: created.user.email,
      },
      { expiresIn: "7d" }
    );

    return reply.code(201).send({
      token,
      user: {
        id: created.user.id,
        email: created.user.email,
        displayName: created.user.displayName,
      },
      workspace: {
        id: created.workspace.id,
        slug: created.workspace.slug,
        name: created.workspace.name,
      },
    });
  });

  app.post("/api/v1/auth/login", async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const email = input.email.toLowerCase();

    const user = await prisma.user.findUnique({
      where: { email },
      include: {
        memberships: {
          where: { status: "active" },
          include: { workspace: true },
          orderBy: { createdAt: "asc" },
          take: 1,
        },
      },
    });

    if (!user || user.status !== "active") {
      return reply.code(401).send({
        error: "invalid_credentials",
        message: "Invalid email or password.",
      });
    }

    const ok = await verifyPassword(input.password, user.passwordHash);
    if (!ok || user.memberships.length === 0) {
      return reply.code(401).send({
        error: "invalid_credentials",
        message: "Invalid email or password.",
      });
    }

    const membership = user.memberships[0];
    const token = app.jwt.sign(
      {
        sub: user.id,
        workspaceId: membership.workspaceId,
        email: user.email,
      },
      { expiresIn: "7d" }
    );

    return reply.send({
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
      },
      workspace: {
        id: membership.workspace.id,
        slug: membership.workspace.slug,
        name: membership.workspace.name,
      },
    });
  });

  app.get("/api/v1/auth/me", { preHandler: authenticate }, async (request) => {
    const auth = request.authContext!;
    const profile = await prisma.userProfile.findUnique({
      where: { userId: auth.userId },
      include: { workspace: true },
    });
    return {
      user: {
        id: auth.userId,
        email: auth.email,
        displayName: profile?.displayName ?? "",
      },
      workspace: profile?.workspace
        ? {
            id: profile.workspace.id,
            slug: profile.workspace.slug,
            name: profile.workspace.name,
          }
        : { id: auth.workspaceId },
      role: auth.role,
    };
  });
}
