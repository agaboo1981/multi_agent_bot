import { apiFetch, ApiError, type TokenGetter } from "@/lib/api/client";
import { TOTAL_QUESTIONS, type OnboardingQuestionSpec, type ProfileDomain } from "@/lib/onboarding/questions";

export type FactSource =
  | "onboarding"
  | "conversation"
  | "explicit_user_update"
  | "imported_data";
export type FactStatus = "confirmed" | "inferred" | "disputed" | "superseded";
export type SensitivityLevel = "low" | "medium" | "high";
export type OnboardingStatus = "not_started" | "in_progress" | "completed";

export interface RawAnswerInput {
  questionKey: string;
  text?: string;
  selectedOptions?: string[];
  skipped?: boolean;
}

export interface StructuredInterpretation {
  questionKey: string;
  domain: ProfileDomain;
  factKey: string;
  selectedOptions: string[];
  freeText: string;
  combinedSummary: string;
  keywords: string[];
  skipped: boolean;
}

export interface SavedAnswer {
  id: string;
  questionKey: string;
  rawAnswer: RawAnswerInput;
  structuredInterpretation: StructuredInterpretation | null;
  skipped: boolean;
  updatedAt: string;
}

export interface OnboardingProgress {
  onboardingStatus: OnboardingStatus;
  totalQuestions: number;
  answeredCount: number;
  skippedCount: number;
  remainingCount: number;
  missingRequiredKeys: string[];
  percentComplete: number;
}

export interface OnboardingState {
  version: string;
  title: string;
  description: string;
  questions: OnboardingQuestionSpec[];
  answers: SavedAnswer[];
  progress: OnboardingProgress;
}

export interface ProfileFact {
  id: string;
  domain: ProfileDomain;
  key: string;
  value: string;
  source: FactSource;
  status: FactStatus;
  confidence: number | null;
  sensitivity: SensitivityLevel;
  supersededById: string | null;
  createdAt: string;
  updatedAt: string;
  lastObservedAt: string;
}

export type ProfileDomains = Record<ProfileDomain, ProfileFact[]>;

export interface StructuredProfile {
  user: { id: string; email: string | null; displayName: string };
  workspaceId: string;
  displayName: string;
  onboardingStatus: OnboardingStatus;
  onboardingCompletedAt: string | null;
  summary: Record<string, unknown>;
  domains: ProfileDomains;
}

export interface PatchProfileInput {
  displayName?: string;
  facts?: Array<{
    domain: ProfileDomain;
    key: string;
    value: string;
    sensitivity?: SensitivityLevel;
  }>;
}

export interface AuthMeResponse {
  user: {
    id: string;
    clerkUserId: string;
    email: string | null;
    displayName: string;
  };
  workspace: {
    id: string;
    slug?: string;
    name?: string;
  };
  role: string;
}

export interface MilestoneApi {
  getMe(getToken: TokenGetter, workspaceId?: string): Promise<AuthMeResponse>;
  getOnboardingState(getToken: TokenGetter, workspaceId?: string): Promise<OnboardingState>;
  saveOnboardingAnswers(
    getToken: TokenGetter,
    answers: RawAnswerInput[],
    workspaceId?: string
  ): Promise<OnboardingState>;
  getOnboardingProgress(
    getToken: TokenGetter,
    workspaceId?: string
  ): Promise<{ version: string } & OnboardingProgress>;
  completeOnboarding(
    getToken: TokenGetter,
    options?: { allowPartial?: boolean },
    workspaceId?: string
  ): Promise<StructuredProfile>;
  getProfile(
    getToken: TokenGetter,
    options?: { includeHistory?: boolean },
    workspaceId?: string
  ): Promise<StructuredProfile>;
  updateProfile(
    getToken: TokenGetter,
    input: PatchProfileInput,
    workspaceId?: string
  ): Promise<StructuredProfile>;
}

export class FetchMilestoneApi implements MilestoneApi {
  getMe(getToken: TokenGetter, workspaceId?: string): Promise<AuthMeResponse> {
    return apiFetch<AuthMeResponse>(getToken, "/api/v1/auth/me", { workspaceId });
  }

  getOnboardingState(getToken: TokenGetter, workspaceId?: string): Promise<OnboardingState> {
    return apiFetch<OnboardingState>(getToken, "/api/v1/onboarding", { workspaceId });
  }

  saveOnboardingAnswers(
    getToken: TokenGetter,
    answers: RawAnswerInput[],
    workspaceId?: string
  ): Promise<OnboardingState> {
    return apiFetch<OnboardingState>(getToken, "/api/v1/onboarding/answers", {
      method: "POST",
      body: JSON.stringify({ answers }),
      workspaceId,
    });
  }

  getOnboardingProgress(
    getToken: TokenGetter,
    workspaceId?: string
  ): Promise<{ version: string } & OnboardingProgress> {
    return apiFetch<{ version: string } & OnboardingProgress>(
      getToken,
      "/api/v1/onboarding/progress",
      { workspaceId }
    );
  }

  completeOnboarding(
    getToken: TokenGetter,
    options: { allowPartial?: boolean } = {},
    workspaceId?: string
  ): Promise<StructuredProfile> {
    return apiFetch<StructuredProfile>(getToken, "/api/v1/onboarding/complete", {
      method: "POST",
      body: JSON.stringify(options),
      workspaceId,
    });
  }

  getProfile(
    getToken: TokenGetter,
    options?: { includeHistory?: boolean },
    workspaceId?: string
  ): Promise<StructuredProfile> {
    return apiFetch<StructuredProfile>(
      getToken,
      `/api/v1/profile${options?.includeHistory ? "?includeHistory=true" : ""}`,
      { workspaceId }
    );
  }

  updateProfile(
    getToken: TokenGetter,
    input: PatchProfileInput,
    workspaceId?: string
  ): Promise<StructuredProfile> {
    return apiFetch<StructuredProfile>(getToken, "/api/v1/profile", {
      method: "PATCH",
      body: JSON.stringify(input),
      workspaceId,
    });
  }
}

export const api: MilestoneApi = new FetchMilestoneApi();

export { ApiError, TOTAL_QUESTIONS };
