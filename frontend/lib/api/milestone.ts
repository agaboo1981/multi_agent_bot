// The Milestone 1 API seam.
//
// ONE FILE TO UN-MOCK. The interface below mirrors backend/api's real
// endpoints 1:1; `MockMilestoneApi` serves them from localStorage with the
// same payload shapes the Fastify routes return, and `FetchMilestoneApi`
// (bottom) shows the real URLs, headers and error shape, commented out.
//
//   import { api } from "@/lib/api/milestone"  → swap the export, done.

import {
  ALL_PROFILE_DOMAINS,
  ACTIVE_ONBOARDING_VERSION,
  ONBOARDING_V1_QUESTIONS,
  TOTAL_QUESTIONS,
  type OnboardingQuestionSpec,
  type ProfileDomain,
} from "@/lib/onboarding/questions";
import type { MockSession } from "@/lib/api/session";

/* ------------------------------------------------------------------ */
/* Payload types, identical field names to the backend responses     */
/* ------------------------------------------------------------------ */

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

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

export interface MilestoneApi {
  getOnboardingState(session: MockSession): Promise<OnboardingState>;
  saveOnboardingAnswers(
    session: MockSession,
    answers: RawAnswerInput[]
  ): Promise<OnboardingState>;
  getOnboardingProgress(session: MockSession): Promise<OnboardingProgress & { version: string }>;
  completeOnboarding(
    session: MockSession,
    options?: { allowPartial?: boolean }
  ): Promise<StructuredProfile>;
  getProfile(session: MockSession, options?: { includeHistory?: boolean }): Promise<StructuredProfile>;
  updateProfile(session: MockSession, input: PatchProfileInput): Promise<StructuredProfile>;
}

/* ------------------------------------------------------------------ */
/* Interpretation + progress, mirrors onboarding.service.ts          */
/* ------------------------------------------------------------------ */

function buildStructuredInterpretation(
  spec: OnboardingQuestionSpec,
  input: RawAnswerInput
): StructuredInterpretation {
  const selectedOptions = (input.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
  const freeText = (input.text ?? "").trim();
  const skipped = Boolean(input.skipped);

  if (skipped) {
    return {
      questionKey: spec.key,
      domain: spec.targetDomain,
      factKey: spec.targetFactKey,
      selectedOptions: [],
      freeText: "",
      combinedSummary: "",
      keywords: [],
      skipped: true,
    };
  }

  const parts: string[] = [];
  if (selectedOptions.length > 0) parts.push(selectedOptions.join(", "));
  if (freeText) parts.push(freeText);
  const combinedSummary = parts.join(" — ");

  const tokens = combinedSummary
    .toLowerCase()
    .split(/[^a-z0-9_+-]+/)
    .filter((w) => w.length >= 3);
  const keywords = Array.from(new Set(tokens)).slice(0, 16);

  return {
    questionKey: spec.key,
    domain: spec.targetDomain,
    factKey: spec.targetFactKey,
    selectedOptions,
    freeText,
    combinedSummary,
    keywords,
    skipped,
  };
}

function computeProgress(
  questions: OnboardingQuestionSpec[],
  answers: SavedAnswer[],
  onboardingStatus: OnboardingStatus
): OnboardingProgress {
  const byKey = new Map(answers.map((a) => [a.questionKey, a]));
  const totalQuestions = questions.length;
  let answeredCount = 0;
  let skippedCount = 0;
  const missingRequiredKeys: string[] = [];

  for (const q of questions) {
    const ans = byKey.get(q.key);
    if (!ans) {
      if (q.required) missingRequiredKeys.push(q.key);
      continue;
    }
    if (ans.skipped) {
      skippedCount += 1;
      if (q.required) missingRequiredKeys.push(q.key);
    } else {
      answeredCount += 1;
    }
  }

  const completedUnits = answeredCount + skippedCount;
  return {
    onboardingStatus,
    totalQuestions,
    answeredCount,
    skippedCount,
    remainingCount: Math.max(0, totalQuestions - completedUnits),
    missingRequiredKeys,
    percentComplete:
      totalQuestions === 0 ? 100 : Math.round((completedUnits / totalQuestions) * 100),
  };
}

/* ------------------------------------------------------------------ */
/* Mock storage                                                        */
/* ------------------------------------------------------------------ */

const STORE_KEY = "noa.mock.milestone.v1";
const LATENCY = 320;

interface UserState {
  answers: Record<string, { input: RawAnswerInput; updatedAt: string }>;
  completedAt: string | null;
  displayName: string;
}

type Store = Record<string, UserState>;

function readStore(): Store {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(window.localStorage.getItem(STORE_KEY) ?? "{}") as Store;
  } catch {
    return {};
  }
}

function writeStore(store: Store): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORE_KEY, JSON.stringify(store));
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function emptyDomains(): ProfileDomains {
  const domains = {} as ProfileDomains;
  for (const d of ALL_PROFILE_DOMAINS) domains[d] = [];
  return domains;
}

function serializeFact(
  domain: ProfileDomain,
  key: string,
  value: string,
  sensitivity: SensitivityLevel,
  createdAt: string
): ProfileFact {
  return {
    id: `${domain}:${key}`,
    domain,
    key,
    value,
    source: "onboarding",
    status: "confirmed",
    confidence: 1,
    sensitivity,
    supersededById: null,
    createdAt,
    updatedAt: createdAt,
    lastObservedAt: createdAt,
  };
}

/** Sample content for the demo account so the profile can be seen at full density. */
const DEMO_EMAIL = "demo@noa.app";
const DEMO_ANSWERS: RawAnswerInput[] = [
  {
    questionKey: "identity_intro",
    text: "Product engineer, ten years building developer tools. I work solo and think in systems.",
  },
  {
    questionKey: "current_time_focus",
    selectedOptions: ["Engineering / Building"],
    text: "Building this product full time.",
  },
  { questionKey: "priorities_now", selectedOptions: ["Shipping a product", "Improving productivity & focus"] },
  {
    questionKey: "goals_achieving",
    text: "Get a first version of the Twin in front of real users, then grow it carefully.",
  },
  { questionKey: "challenges_facing", selectedOptions: ["Too many competing priorities", "Consistent execution"] },
  {
    questionKey: "twin_help_areas",
    selectedOptions: ["Architecture & code", "Research & synthesis", "Decision support & critique"],
  },
  { questionKey: "explanation_preference", selectedOptions: ["High-level summary first, details on demand"] },
  { questionKey: "twin_role", selectedOptions: ["Technical co-pilot", "Research partner"] },
  { questionKey: "communication_style", selectedOptions: ["Direct and concise", "Action-oriented with clear next steps"] },
  {
    questionKey: "consider_or_avoid",
    text: "Never commit to anything on my behalf. Route legal and medical questions to professionals.",
  },
];

/* ------------------------------------------------------------------ */
/* Mock implementation                                                 */
/* ------------------------------------------------------------------ */

export class MockMilestoneApi implements MilestoneApi {
  private state(session: MockSession): UserState {
    const store = readStore();
    if (!store[session.id]) {
      // Sample profile for the demo account only; every other account starts empty.
      if (session.email.toLowerCase() === DEMO_EMAIL) {
        const now = new Date().toISOString();
        const answers: UserState["answers"] = {};
        for (const input of DEMO_ANSWERS) {
          answers[input.questionKey] = { input, updatedAt: now };
        }
        store[session.id] = { answers, completedAt: now, displayName: session.displayName };
      } else {
        store[session.id] = { answers: {}, completedAt: null, displayName: session.displayName };
      }
      writeStore(store);
    }
    return store[session.id];
  }

  private save(session: MockSession, state: UserState): void {
    const store = readStore();
    store[session.id] = state;
    writeStore(store);
  }

  private savedAnswers(state: UserState): SavedAnswer[] {
    const out: SavedAnswer[] = [];
    for (const spec of ONBOARDING_V1_QUESTIONS) {
      const entry = state.answers[spec.key];
      if (!entry) continue;
      out.push({
        id: `${sessionlessId(spec.key)}`,
        questionKey: spec.key,
        rawAnswer: entry.input,
        structuredInterpretation: buildStructuredInterpretation(spec, entry.input),
        skipped: Boolean(entry.input.skipped),
        updatedAt: entry.updatedAt,
      });
    }
    return out;
  }

  private onboardingStatus(state: UserState): OnboardingStatus {
    if (state.completedAt) return "completed";
    if (Object.keys(state.answers).length > 0) return "in_progress";
    return "not_started";
  }

  private buildState(session: MockSession): OnboardingState {
    const state = this.state(session);
    const answers = this.savedAnswers(state);
    return {
      version: ACTIVE_ONBOARDING_VERSION,
      title: "User Twin Foundation Onboarding",
      description:
        "Ten-question onboarding capturing identity, work focus, priorities, goals, challenges, and Twin preferences.",
      questions: ONBOARDING_V1_QUESTIONS,
      answers,
      progress: computeProgress(ONBOARDING_V1_QUESTIONS, answers, this.onboardingStatus(state)),
    };
  }

  private buildProfile(session: MockSession): StructuredProfile {
    const state = this.state(session);
    const domains = emptyDomains();

    if (state.completedAt) {
      for (const spec of ONBOARDING_V1_QUESTIONS) {
        const entry = state.answers[spec.key];
        if (!entry || entry.input.skipped) continue;
        const interpreted = buildStructuredInterpretation(spec, entry.input);
        if (!interpreted.combinedSummary) continue;
        domains[spec.targetDomain].push(
          serializeFact(
            spec.targetDomain,
            spec.targetFactKey,
            interpreted.combinedSummary,
            spec.key === "consider_or_avoid" ? "medium" : "low",
            entry.updatedAt
          )
        );
        if (
          spec.key === "twin_help_areas" &&
          interpreted.selectedOptions.length > 0
        ) {
          domains.interests.push(
            serializeFact(
              "interests",
              "focus_topics",
              interpreted.selectedOptions.join(", "),
              "low",
              entry.updatedAt
            )
          );
        }
      }
    }

    const answered = Object.keys(state.answers).length;
    return {
      user: { id: session.id, email: session.email, displayName: state.displayName },
      workspaceId: session.workspace.id,
      displayName: state.displayName,
      onboardingStatus: this.onboardingStatus(state),
      onboardingCompletedAt: state.completedAt,
      summary: state.completedAt
        ? {
            version: ACTIVE_ONBOARDING_VERSION,
            answeredCount: answered,
            skippedCount: ONBOARDING_V1_QUESTIONS.filter(
              (q) => state.answers[q.key]?.input.skipped
            ).length,
            partial: false,
          }
        : {},
      domains,
    };
  }

  async getOnboardingState(session: MockSession): Promise<OnboardingState> {
    await delay(LATENCY);
    return this.buildState(session);
  }

  async saveOnboardingAnswers(
    session: MockSession,
    answers: RawAnswerInput[]
  ): Promise<OnboardingState> {
    await delay(LATENCY);
    if (answers.length < 1 || answers.length > 20) {
      throw new ApiError(400, "validation_error", "Invalid request payload.");
    }
    const known = new Set(ONBOARDING_V1_QUESTIONS.map((q) => q.key));
    const state = this.state(session);

    for (const item of answers) {
      if (!known.has(item.questionKey)) {
        throw new ApiError(400, "invalid_question_key", `Unknown onboarding question key: '${item.questionKey}'.`);
      }
      const spec = ONBOARDING_V1_QUESTIONS.find((q) => q.key === item.questionKey)!;
      const skipped = Boolean(item.skipped);
      if (skipped && spec.required) {
        throw new ApiError(
          400,
          "required_question_cannot_be_skipped",
          `Question '${spec.key}' is required and cannot be skipped.`
        );
      }
      const selected = (item.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
      const text = (item.text ?? "").trim();
      if (!skipped && selected.length === 0 && !text) {
        throw new ApiError(
          400,
          "empty_answer",
          `Answer for '${spec.key}' must include text, selectedOptions, or skipped=true.`
        );
      }
      state.answers[spec.key] = { input: item, updatedAt: new Date().toISOString() };
    }
    this.save(session, state);
    return this.buildState(session);
  }

  async getOnboardingProgress(session: MockSession) {
    const state = await this.getOnboardingState(session);
    return { version: state.version, ...state.progress };
  }

  async completeOnboarding(session: MockSession, options: { allowPartial?: boolean } = {}) {
    await delay(LATENCY);
    const state = this.state(session);
    const answers = this.savedAnswers(state);
    const progress = computeProgress(ONBOARDING_V1_QUESTIONS, answers, "in_progress");
    if (!options.allowPartial && progress.missingRequiredKeys.length > 0) {
      throw new ApiError(
        400,
        "onboarding_incomplete",
        `Required onboarding questions unanswered: ${progress.missingRequiredKeys.join(", ")}`
      );
    }
    state.completedAt = new Date().toISOString();
    this.save(session, state);
    return this.buildProfile(session);
  }

  async getProfile(session: MockSession): Promise<StructuredProfile> {
    await delay(LATENCY);
    return this.buildProfile(session);
  }

  async updateProfile(session: MockSession, input: PatchProfileInput): Promise<StructuredProfile> {
    await delay(LATENCY);
    const state = this.state(session);
    if (input.displayName?.trim()) {
      state.displayName = input.displayName.trim();
      this.save(session, state);
    }
    return this.buildProfile(session);
  }
}

function sessionlessId(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return `ans_${Math.abs(h).toString(36)}`;
}

/* ------------------------------------------------------------------ */
/* Real implementation, ready for the backend                          */
/* ------------------------------------------------------------------ */

/*
export class FetchMilestoneApi implements MilestoneApi {
  // Requires a Clerk session token; the backend's only accepted credential.
  constructor(private getToken: () => Promise<string | null>, private workspaceId?: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = await this.getToken();
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(this.workspaceId ? { "x-workspace-id": this.workspaceId } : {}),
        ...init?.headers,
      },
    });
    if (!res.ok) {
      // Backend error shape: { error: string, message: string }
      const body = await res.json().catch(() => ({ error: "bad_request", message: res.statusText }));
      throw new ApiError(res.status, body.error, body.message);
    }
    return res.json() as Promise<T>;
  }

  getOnboardingState(s) { return this.request("/api/v1/onboarding"); }
  saveOnboardingAnswers(s, answers) {
    return this.request("/api/v1/onboarding/answers", { method: "POST", body: JSON.stringify({ answers }) });
  }
  getOnboardingProgress(s) { return this.request("/api/v1/onboarding/progress"); }
  completeOnboarding(s, options = {}) {
    return this.request("/api/v1/profile", { method: "POST", body: JSON.stringify(options) }); // POST /api/v1/onboarding/complete
  }
  getProfile(s, o) {
    return this.request(`/api/v1/profile${o?.includeHistory ? "?includeHistory=true" : ""}`);
  }
  updateProfile(s, input) {
    return this.request("/api/v1/profile", { method: "PATCH", body: JSON.stringify(input) });
  }
}
*/

/** Swap to `new FetchMilestoneApi(...)` when the backend is connected. */
export const api: MilestoneApi = new MockMilestoneApi();

export const DEMO_ACCOUNT_EMAIL = DEMO_EMAIL;
export { TOTAL_QUESTIONS };
