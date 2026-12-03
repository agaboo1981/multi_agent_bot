import type { OnboardingVersion, PrismaClient, ProfileDomain } from "@prisma/client";

export const ALL_PROFILE_DOMAINS: readonly ProfileDomain[] = [
  "identity",
  "goals",
  "challenges",
  "behaviour",
  "communication",
  "interests",
  "resources",
  "twin_preferences",
] as const;

export type OnboardingAnswerType =
  | "free_text"
  | "single_choice_with_text"
  | "multi_choice_with_text";

export interface OnboardingQuestionSpec {
  order: number;
  key: string;
  prompt: string;
  description: string;
  answerType: OnboardingAnswerType;
  suggestedOptions: string[];
  allowMultiple: boolean;
  allowFreeText: boolean;
  required: boolean;
  targetDomain: ProfileDomain;
  targetFactKey: string;
}

export const ONBOARDING_V1_QUESTIONS: OnboardingQuestionSpec[] = [
  {
    order: 1,
    key: "identity_intro",
    prompt: "What would you like your Twin to know about you?",
    description: "Share your background, role, context, or anything foundational about who you are.",
    answerType: "free_text",
    suggestedOptions: [],
    allowMultiple: false,
    allowFreeText: true,
    required: true,
    targetDomain: "identity",
    targetFactKey: "background_summary",
  },
  {
    order: 2,
    key: "current_time_focus",
    prompt: "What do you currently spend most of your time doing?",
    description: "Select what fits your daily routine and add specifics if helpful.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Engineering / Building",
      "Running a business",
      "Research & analysis",
      "Content & marketing",
      "Studying / Learning",
      "Managing teams or operations",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "behaviour",
    targetFactKey: "daily_time_focus",
  },
  {
    order: 3,
    key: "priorities_now",
    prompt: "What are your most important priorities right now?",
    description: "Pick your top active priorities or describe them in your own words.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Shipping a product",
      "Growing my business",
      "Career advancement",
      "Learning new skills",
      "Improving productivity & focus",
      "Health & work-life balance",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "goals",
    targetFactKey: "immediate_priorities",
  },
  {
    order: 4,
    key: "goals_achieving",
    prompt: "What are you trying to achieve?",
    description: "Describe the medium-to-long-term outcomes you are working toward.",
    answerType: "free_text",
    suggestedOptions: [],
    allowMultiple: false,
    allowFreeText: true,
    required: true,
    targetDomain: "goals",
    targetFactKey: "core_objectives",
  },
  {
    order: 5,
    key: "challenges_facing",
    prompt: "What challenges are you currently facing?",
    description: "Highlight bottlenecks, constraints, or recurring difficulties.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Time management",
      "Too many competing priorities",
      "Technical complexity",
      "Lack of reliable research or data",
      "Consistent execution",
      "Resource or budget constraints",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "challenges",
    targetFactKey: "active_challenges",
  },
  {
    order: 6,
    key: "twin_help_areas",
    prompt: "What would you like your Twin to help you with?",
    description: "Choose the areas where your Twin should actively support you.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Architecture & code",
      "Research & synthesis",
      "Planning & prioritization",
      "Writing & strategy",
      "Marketing & growth",
      "Decision support & critique",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "resources",
    targetFactKey: "desired_support_areas",
  },
  {
    order: 7,
    key: "explanation_preference",
    prompt: "How do you prefer to receive explanations?",
    description: "Help your Twin match how you think and learn.",
    answerType: "single_choice_with_text",
    suggestedOptions: [
      "Step-by-step with concrete examples",
      "High-level summary first, details on demand",
      "Visual diagrams & structured tables",
      "First-principles technical depth",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "communication",
    targetFactKey: "explanation_preference",
  },
  {
    order: 8,
    key: "twin_role",
    prompt: "What role should your Twin play in your life?",
    description: "Define how proactive or collaborative your Twin should be.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Technical co-pilot",
      "Strategic advisor",
      "Chief of staff / organizer",
      "Research partner",
      "Accountability coach",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "twin_preferences",
    targetFactKey: "twin_role",
  },
  {
    order: 9,
    key: "communication_style",
    prompt: "How should your Twin communicate with you?",
    description: "Choose preferred tone, directness, and formatting.",
    answerType: "multi_choice_with_text",
    suggestedOptions: [
      "Direct and concise",
      "Detailed and thorough",
      "Challenge my assumptions constructively",
      "Warm and encouraging",
      "Action-oriented with clear next steps",
    ],
    allowMultiple: true,
    allowFreeText: true,
    required: true,
    targetDomain: "communication",
    targetFactKey: "communication_style",
  },
  {
    order: 10,
    key: "consider_or_avoid",
    prompt: "Is there anything your Twin should always consider or avoid?",
    description: "Optional guardrails, boundaries, non-negotiables, or sensitive constraints.",
    answerType: "free_text",
    suggestedOptions: [],
    allowMultiple: false,
    allowFreeText: true,
    required: false,
    targetDomain: "twin_preferences",
    targetFactKey: "guardrails_and_constraints",
  },
];

export const ACTIVE_ONBOARDING_VERSION = "v1";

export async function ensureActiveOnboardingVersion(
  prisma: PrismaClient
): Promise<OnboardingVersion> {
  const existing = await prisma.onboardingVersion.findUnique({
    where: { version: ACTIVE_ONBOARDING_VERSION },
  });
  if (existing) {
    return existing;
  }

  return prisma.onboardingVersion.upsert({
    where: { version: ACTIVE_ONBOARDING_VERSION },
    update: {},
    create: {
      version: ACTIVE_ONBOARDING_VERSION,
      title: "User Twin Foundation Onboarding",
      description:
        "Ten-question onboarding capturing identity, work focus, priorities, goals, challenges, and Twin preferences.",
      questionsJson: ONBOARDING_V1_QUESTIONS as unknown as object,
      isActive: true,
    },
  });
}

export function parseQuestionsFromVersion(versionRecord: OnboardingVersion): OnboardingQuestionSpec[] {
  const raw = versionRecord.questionsJson;
  if (!Array.isArray(raw)) {
    return ONBOARDING_V1_QUESTIONS;
  }
  return raw as unknown as OnboardingQuestionSpec[];
}
