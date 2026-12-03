import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createAuthGuard } from "../auth/auth.guard.js";
import { getStructuredProfile, updateProfile } from "./profile.service.js";

const domainEnum = z.enum([
  "identity",
  "goals",
  "challenges",
  "behaviour",
  "communication",
  "interests",
  "resources",
  "twin_preferences",
]);

const sensitivityEnum = z.enum(["low", "medium", "high"]);

const patchProfileSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    facts: z
      .array(
        z.object({
          domain: domainEnum,
          key: z.string().trim().min(1).max(120),
          value: z.string().trim().min(1).max(4000),
          sensitivity: sensitivityEnum.optional(),
        })
      )
      .max(50)
      .optional(),
  })
  .refine((val) => val.displayName !== undefined || (val.facts && val.facts.length > 0), {
    message: "Provide displayName or at least one fact to update.",
  });

export function registerProfileRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const authenticate = createAuthGuard(prisma);

  app.get("/api/v1/profile", { preHandler: authenticate }, async (request) => {
    const query = request.query as { includeHistory?: string };
    const includeHistory = query?.includeHistory === "true";
    return getStructuredProfile(prisma, request.authContext!, { includeHistory });
  });

  app.patch("/api/v1/profile", { preHandler: authenticate }, async (request) => {
    const body = patchProfileSchema.parse(request.body);
    return updateProfile(prisma, request.authContext!, body);
  });
}
