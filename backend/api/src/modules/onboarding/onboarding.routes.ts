import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createAuthGuard } from "../auth/auth.guard.js";
import { getStructuredProfile } from "../profile/profile.service.js";
import {
  completeOnboarding,
  getOnboardingProgress,
  getOnboardingState,
  saveOnboardingAnswers,
} from "./onboarding.service.js";

const answerItemSchema = z.object({
  questionKey: z.string().trim().min(1).max(80),
  text: z.string().max(4000).optional(),
  selectedOptions: z.array(z.string().max(200)).max(25).optional(),
  skipped: z.boolean().optional(),
});

const saveAnswersSchema = z.object({
  answers: z.array(answerItemSchema).min(1).max(20),
});

const completeSchema = z
  .object({
    allowPartial: z.boolean().optional(),
  })
  .optional();

export function registerOnboardingRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const authenticate = createAuthGuard(prisma);

  app.get("/api/v1/onboarding", { preHandler: authenticate }, async (request) => {
    return getOnboardingState(prisma, request.authContext!);
  });

  app.post("/api/v1/onboarding/answers", { preHandler: authenticate }, async (request) => {
    const body = saveAnswersSchema.parse(request.body);
    return saveOnboardingAnswers(prisma, request.authContext!, body.answers);
  });

  app.get("/api/v1/onboarding/progress", { preHandler: authenticate }, async (request) => {
    return getOnboardingProgress(prisma, request.authContext!);
  });

  app.post("/api/v1/onboarding/complete", { preHandler: authenticate }, async (request) => {
    const body = completeSchema.parse(request.body ?? {});
    await completeOnboarding(prisma, request.authContext!, {
      allowPartial: body?.allowPartial ?? false,
    });
    return getStructuredProfile(prisma, request.authContext!);
  });
}
