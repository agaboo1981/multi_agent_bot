import { clerkClient, getAuth } from "@clerk/fastify";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";

export interface AuthContext {
  userId: string;
  clerkUserId: string;
  workspaceId: string;
  role: string;
  email: string | null;
}

export interface ClerkIdentity {
  clerkUserId: string;
  email?: string | null;
  displayName?: string | null;
}

export type ClerkAuthResolver = (
  request: FastifyRequest
) => Promise<ClerkIdentity | null> | ClerkIdentity | null;

export type ClerkUserLookup = (
  clerkUserId: string
) => Promise<{ email?: string | null; displayName?: string | null } | null>;

declare module "fastify" {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

export function defaultClerkAuthResolver(request: FastifyRequest): ClerkIdentity | null {
  const auth = getAuth(request);
  if (!auth.isAuthenticated || !auth.userId) {
    return null;
  }
  const claims = (auth.sessionClaims ?? {}) as Record<string, unknown>;
  const email =
    typeof claims.email === "string"
      ? claims.email
      : typeof claims.primary_email === "string"
        ? claims.primary_email
        : null;
  const fullName =
    typeof claims.full_name === "string"
      ? claims.full_name
      : typeof claims.name === "string"
        ? claims.name
        : typeof claims.first_name === "string"
          ? claims.first_name
          : null;

  return {
    clerkUserId: auth.userId,
    email,
    displayName: fullName,
  };
}

export async function defaultClerkUserLookup(
  clerkUserId: string
): Promise<{ email?: string | null; displayName?: string | null } | null> {
  if (!process.env.CLERK_SECRET_KEY) {
    return null;
  }
  try {
    const user = await clerkClient.users.getUser(clerkUserId);
    const primaryEmail =
      user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ??
      user.emailAddresses[0]?.emailAddress ??
      null;
    const fullName =
      [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
      user.username ||
      null;
    return { email: primaryEmail, displayName: fullName };
  } catch {
    return null;
  }
}

function slugifyWorkspace(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "workspace"}-${randomUUID().slice(0, 8)}`;
}

async function provisionLocalUserAndWorkspace(
  prisma: PrismaClient,
  identity: ClerkIdentity,
  clerkUserLookup?: ClerkUserLookup
) {
  let cleanEmail = identity.email?.trim().toLowerCase() || null;
  let rawDisplayName = identity.displayName?.trim() || null;

  if (!cleanEmail && clerkUserLookup) {
    const fallback = await clerkUserLookup(identity.clerkUserId);
    if (fallback) {
      cleanEmail = fallback.email?.trim().toLowerCase() || cleanEmail;
      rawDisplayName = fallback.displayName?.trim() || rawDisplayName;
    }
  }

  const displayName =
    rawDisplayName ||
    (cleanEmail ? cleanEmail.split("@")[0] : "User");
  const workspaceName = `${displayName}'s Workspace`;

  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          clerkUserId: identity.clerkUserId,
          email: cleanEmail,
          displayName,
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
          displayName,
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

      return user;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const existing = await prisma.user.findUnique({
        where: { clerkUserId: identity.clerkUserId },
      });
      if (existing) return existing;
    }
    throw err;
  }
}

export function createAuthGuard(
  prisma: PrismaClient,
  resolver: ClerkAuthResolver = defaultClerkAuthResolver,
  clerkUserLookup?: ClerkUserLookup
) {
  return async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const identity = await resolver(request);
    if (!identity?.clerkUserId) {
      reply.code(401).send({
        error: "unauthorized",
        message: "Valid Clerk authentication is required.",
      });
      return;
    }

    let user = await prisma.user.findUnique({
      where: { clerkUserId: identity.clerkUserId },
    });

    if (!user) {
      user = await provisionLocalUserAndWorkspace(prisma, identity, clerkUserLookup);
    }

    if (user.status !== "active") {
      reply.code(403).send({
        error: "forbidden",
        message: "User account is inactive.",
      });
      return;
    }

    const headerWorkspaceId = request.headers["x-workspace-id"];
    const requestedWorkspaceId =
      typeof headerWorkspaceId === "string" && headerWorkspaceId.trim()
        ? headerWorkspaceId.trim()
        : null;

    if (
      requestedWorkspaceId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedWorkspaceId)
    ) {
      reply.code(403).send({
        error: "forbidden",
        message: "Invalid workspace identifier.",
      });
      return;
    }

    const membership = await prisma.workspaceMembership.findFirst({
      where: {
        userId: user.id,
        status: "active",
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
    });

    if (!membership) {
      reply.code(403).send({
        error: "forbidden",
        message: "Active workspace membership not found.",
      });
      return;
    }

    request.authContext = {
      userId: user.id,
      clerkUserId: user.clerkUserId,
      workspaceId: membership.workspaceId,
      role: membership.role,
      email: user.email,
    };
  };
}
