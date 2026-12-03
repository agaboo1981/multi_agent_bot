import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import {
  applyNaturalProfileLearning,
  getCheckInPlan,
  submitCheckInResponses,
} from "./learning.service.js";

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

const naturalLearningSchema = z.object({
  userMessage: z.string().trim().min(1).max(16000),
});

const respondCheckInSchema = z.object({
  responses: z
    .array(
      z.object({
        factId: z.string().uuid().optional(),
        domain: domainEnum,
        key: z.string().trim().min(1).max(120),
        action: z.enum(["confirm", "update", "dismiss"]),
        value: z.string().max(4000).optional(),
      })
    )
    .min(1)
    .max(10),
});

export function registerLearningRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  authenticate: preHandlerHookHandler
): void {
  app.post("/api/v1/learning/natural", { preHandler: authenticate }, async (request) => {
    const body = naturalLearningSchema.parse(request.body);
    return applyNaturalProfileLearning(prisma, request.authContext!, body.userMessage);
  });

  app.get("/api/v1/learning/check-ins", { preHandler: authenticate }, async (request) => {
    return getCheckInPlan(prisma, request.authContext!);
  });

  app.post("/api/v1/learning/check-ins/respond", { preHandler: authenticate }, async (request) => {
    const body = respondCheckInSchema.parse(request.body);
    return submitCheckInResponses(prisma, request.authContext!, body.responses);
  });
}
