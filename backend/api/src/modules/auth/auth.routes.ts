import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

export function registerAuthRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler
): void {
  app.get("/api/v1/auth/me", { preHandler: authenticate }, async (request) => {
    const auth = request.authContext!;
    const [profile, workspace] = await Promise.all([
      prisma.userProfile.findUnique({
        where: { userId: auth.userId },
      }),
      prisma.workspace.findUnique({
        where: { id: auth.workspaceId },
      }),
    ]);

    return {
      user: {
        id: auth.userId,
        clerkUserId: auth.clerkUserId,
        email: auth.email,
        displayName: profile?.displayName ?? "User",
      },
      workspace: workspace
        ? {
            id: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
          }
        : { id: auth.workspaceId },
      role: auth.role,
    };
  });
}
