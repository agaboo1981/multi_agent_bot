import type { ApprovalActionType } from "@prisma/client";
import {
  getSpecialistTeam,
  PREBUILT_TEAM_KEYS,
  type SpecialistTeamKey,
} from "./teams.catalog.js";

export type DelegationEvaluation =
  | {
      decision: "direct_twin";
      reason: string;
      twinGuidance: string;
    }
  | {
      decision: "needs_clarification";
      suggestedTeamKey: SpecialistTeamKey;
      clarificationQuestions: string[];
    }
  | {
      decision: "delegated";
      teamKey: SpecialistTeamKey;
      assignedAgentRole: string;
      objective: string;
      acceptanceCriteria: string[];
      allowCollaboration: boolean;
    };

export interface DetectedConsequentialAction {
  actionType: ApprovalActionType;
  title: string;
  description: string;
}

const CASUAL_GREETING_PATTERN =
  /^(hi|hello|hey|yo|hiya|howdy|good\s+(morning|afternoon|evening)|how\s+are\s+you(\s+doing)?|what'?s\s+up|sup|thanks|thank\s+you|bye|goodbye)[!?. ,]*$/i;

const CASUAL_BRAINSTORM_PATTERNS: readonly RegExp[] = [
  /\b(just\s+brainstorming|brainstorming\s+(around|today|ideas\s+with\s+you)?|let'?s\s+(just\s+)?chat|thinking\s+out\s+loud|small\s+talk|casual\s+chat|just\s+chatting|just\s+talking|bounce\s+ideas\s+around|how'?s\s+it\s+going|how\s+are\s+you|who\s+are\s+you|what\s+can\s+you\s+do)\b/i,
];

interface TeamSignalSet {
  strong: readonly RegExp[];
  moderate: readonly RegExp[];
  negative?: readonly RegExp[];
  clarificationQuestions: readonly string[];
}

const TEAM_SIGNALS: Record<SpecialistTeamKey, TeamSignalSet> = {
  web_development: {
    strong: [
      /\b(website|web\s*app|webapp|web\s*page|webpage|landing\s+page|frontend|front-end|next\.?js|react(?!\s+native)|vue\.?js|svelte|tailwind|html\/?css|web\s+dashboard|web\s+portal|e-?commerce\s+site|full-?stack\s+web|rest\s+api|graphql\s+api|backend\s+api|saas\s+dashboard|web\s+ui)\b/i,
    ],
    moderate: [
      /\b(api\s+endpoint|fastify|express|prisma|postgres|postgresql|typescript|responsive\s+ui|css\s+layout|browser\s+ui|web\s+form|signup\s+page)\b/i,
    ],
    clarificationQuestions: [
      "What is the primary purpose and target audience of this website or web app?",
      "Which core pages, user flows, or technical stack requirements must be included?",
      "Are there any specific design constraints, integrations, or deployment targets?",
    ],
  },
  app_development: {
    strong: [
      /\b(mobile\s+app|ios\s+app|android\s+app|react\s+native|flutter|swiftui|kotlin\s+app|expo\s+app|iphone\s+app|ipad\s+app|desktop\s+app|electron\s+app|tauri\s+app|cross-?platform\s+app|native\s+app|mobile\s+application)\b/i,
      /\b(?<!web\s)(build|create|develop|design|make)\s+(an?\s+)?app\b/i,
    ],
    moderate: [
      /\b(app\s+store|play\s+store|push\s+notifications|offline\s+sync|mobile\s+ui|screen\s+flow|xcode|apk|ipa|smartphone|tablet\s+app)\b/i,
    ],
    negative: [/\bweb\s*app\b/i],
    clarificationQuestions: [
      "Which platforms should the app target (iOS, Android, cross-platform mobile, or desktop)?",
      "What are the core screens, user workflows, and offline/data requirements?",
      "Are there specific frameworks (e.g. React Native, Flutter, Swift) or integrations required?",
    ],
  },
  marketing_strategy: {
    strong: [
      /\b(marketing\s+strategy|marketing\s+plan|go-?to-?market|gtm\s+plan|gtm\s+strategy|brand\s+positioning|launch\s+strategy|growth\s+strategy|customer\s+acquisition|ideal\s+customer\s+profile|icp|value\s+proposition|ad\s+campaign|email\s+campaign|social\s+media\s+campaign|content\s+calendar|marketing\s+funnel|seo\s+strategy|marketing)\b/i,
    ],
    moderate: [
      /\b(positioning|messaging\s+framework|campaign|launch\s+copy|target\s+audience|conversion\s+rate|acquisition\s+channel|promotion\s+plan|newsletter\s+strategy)\b/i,
    ],
    clarificationQuestions: [
      "What product, service, or offer is this marketing strategy promoting?",
      "Who is the target audience or ideal customer segment, and what is the primary goal (awareness, signups, revenue)?",
      "What channels, budget range, or launch timeline should the strategy optimize for?",
    ],
  },
  research: {
    strong: [
      /\b(market\s+research|competitive\s+analysis|competitor\s+analysis|literature\s+review|deep\s+dive|benchmark(ing)?|fact-?check|due\s+diligence|landscape\s+analysis|technical\s+evaluation|research\s+report|do\s+research|research)\b/i,
    ],
    moderate: [
      /\b(compare|comparison|investigate|verify\s+claims|citations|sources|evaluate\s+options|pros\s+and\s+cons|trade-?offs|findings)\b/i,
    ],
    clarificationQuestions: [
      "What specific topic, question, or set of alternatives should the research focus on?",
      "What decision will this research inform, and which evaluation criteria matter most?",
      "Are there preferred sources, timeframes, or output formats (e.g., comparison matrix, executive brief)?",
    ],
  },
  video_production: {
    strong: [
      /\b(video\s+production|video\s+script|script\s+a\s+video|storyboard|shot\s+list|b-?roll|explainer\s+video|promo\s+video|product\s+demo\s+video|youtube\s+video|youtube\s+shorts|tiktok\s+video|instagram\s+reels|screencast|make\s+a\s+video|create\s+a\s+video|video\s+concept|video)\b/i,
    ],
    moderate: [
      /\b(voiceover|narration|filming|video\s+editing|trailer|thumbnail|camera\s+angles|scene\s+breakdown|hook\s+and\s+cta)\b/i,
    ],
    clarificationQuestions: [
      "What is the topic and core message of the video, and who is the target viewer?",
      "Which platform and target duration is the video for (e.g., 60s Reels/Shorts, 5-min YouTube walkthrough)?",
      "What style or format do you want (talking head, screencast demo, motion graphics, voiceover B-roll)?",
    ],
  },
};

const GENERIC_NON_SPECIFIC_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "for",
  "with",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "from",
  "into",
  "about",
  "as",
  "is",
  "are",
  "be",
  "it",
  "this",
  "that",
  "these",
  "those",
  "my",
  "our",
  "your",
  "me",
  "us",
  "we",
  "you",
  "i",
  "can",
  "could",
  "would",
  "should",
  "please",
  "help",
  "need",
  "want",
  "like",
  "make",
  "build",
  "create",
  "develop",
  "design",
  "write",
  "do",
  "run",
  "start",
  "plan",
  "put",
  "together",
  "some",
  "something",
  "anything",
  "stuff",
  "things",
  "good",
  "nice",
  "great",
  "simple",
  "quick",
  "new",
  "website",
  "web",
  "site",
  "page",
  "app",
  "application",
  "mobile",
  "marketing",
  "strategy",
  "research",
  "video",
  "project",
  "work",
  "task",
]);

function extractSpecificTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9_+-]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
  return Array.from(new Set(words.filter((w) => !GENERIC_NON_SPECIFIC_WORDS.has(w))));
}

function scoreTeam(request: string, teamKey: SpecialistTeamKey): number {
  const signals = TEAM_SIGNALS[teamKey];
  let score = 0;
  for (const pat of signals.strong) {
    if (pat.test(request)) {
      score += 3;
    }
  }
  for (const pat of signals.moderate) {
    if (pat.test(request)) {
      score += 1;
    }
  }
  if (signals.negative && score > 0) {
    for (const neg of signals.negative) {
      if (neg.test(request)) {
        score = Math.max(0, score - 2);
      }
    }
  }
  return score;
}

export function evaluateDelegationRequest(input: {
  request: string;
  teamKey?: SpecialistTeamKey;
  acceptanceCriteria?: string[];
}): DelegationEvaluation {
  const cleaned = input.request.trim();
  const explicitTeam = input.teamKey;

  if (!explicitTeam) {
    if (
      CASUAL_GREETING_PATTERN.test(cleaned) ||
      CASUAL_BRAINSTORM_PATTERNS.some((p) => p.test(cleaned))
    ) {
      return {
        decision: "direct_twin",
        reason: "casual_conversation_or_brainstorming",
        twinGuidance:
          "Handle directly in User Twin chat rather than spawning a specialist agent team.",
      };
    }
  }

  let selectedTeamKey: SpecialistTeamKey | null = explicitTeam ?? null;

  if (!selectedTeamKey) {
    let bestKey: SpecialistTeamKey | null = null;
    let bestScore = 0;

    for (const key of PREBUILT_TEAM_KEYS) {
      const s = scoreTeam(cleaned, key);
      if (s > bestScore) {
        bestScore = s;
        bestKey = key;
      }
    }

    if (!bestKey || bestScore < 2) {
      return {
        decision: "direct_twin",
        reason: "no_specialist_team_matched",
        twinGuidance:
          "This request is best handled directly by your User Twin without specialist delegation.",
      };
    }
    selectedTeamKey = bestKey;
  }

  const criteriaList = (input.acceptanceCriteria ?? [])
    .map((c) => c.trim())
    .filter(Boolean);
  const combinedForSpecificity = [cleaned, ...criteriaList].join(" ");
  const specificTokens = extractSpecificTokens(combinedForSpecificity);
  const rawWordCount = cleaned.split(/\s+/).filter(Boolean).length;

  const missingEssentialInfo =
    criteriaList.length === 0
      ? specificTokens.length < 3 || rawWordCount <= 3
      : specificTokens.length < 3;

  if (missingEssentialInfo) {
    return {
      decision: "needs_clarification",
      suggestedTeamKey: selectedTeamKey,
      clarificationQuestions: [...TEAM_SIGNALS[selectedTeamKey].clarificationQuestions],
    };
  }

  const team = getSpecialistTeam(selectedTeamKey);
  const leadAgent = team.agents.find((a) => a.isLead) ?? team.agents[0];

  return {
    decision: "delegated",
    teamKey: team.key,
    assignedAgentRole: leadAgent.roleKey,
    objective: cleaned,
    acceptanceCriteria:
      criteriaList.length > 0 ? criteriaList : [...team.acceptanceCriteria],
    allowCollaboration: team.limits.maxDelegationDepth > 0 && team.agents.length > 1,
  };
}

export function detectConsequentialAction(
  text: string
): DetectedConsequentialAction | null {
  const normalized = (text || "").trim();
  if (!normalized) return null;

  if (
    /\b(transfer\s+(the\s+)?(funds|money)|make\s+(a\s+)?payment|wire\s+transfer|charge\s+(the\s+)?(card|customer|account)|issue\s+(a\s+)?refund|purchase\s+(the\s+|a\s+)?([a-z0-9_-]+\s+){0,2}?(domain|plan|license|ads?)|spend\s+\$?\d+|pay\s+(the\s+)?([a-z0-9_-]+\s+){0,2}?invoice|execute\s+(a\s+)?trade|billing\s+change|create\s+checkout)\b/i.test(
      normalized
    )
  ) {
    return {
      actionType: "financial_transaction",
      title: "Confirm financial transaction",
      description:
        "This task requests a financial payment, purchase, refund, or funds transfer that requires explicit human approval before execution.",
    };
  }

  if (
    /\b(delete\s+(all|the|existing|production|project)?\s*(files?|repo|repository|database|tables?|records?|folder|directory)|rm\s+-rf|drop\s+(table|database)|wipe\s+(the\s+)?(data|files|disk|database)|purge\s+(all|the|records|files)|overwrite\s+(the\s+)?(production|live|all)|truncate\s+table)\b/i.test(
      normalized
    )
  ) {
    return {
      actionType: "destructive_file_operation",
      title: "Confirm destructive file or data operation",
      description:
        "This task requests deleting, wiping, dropping, or overwriting files or data and requires explicit human approval.",
    };
  }

  if (
    /\b(publish\s+(to|on|the|a|blog|post|article|release|package|video|live|production|site|website)|deploy\s+(to\s+)?(the\s+)?(production|prod|live)|post\s+(to|on)\s+(twitter|x|linkedin|youtube|tiktok|instagram|reddit|hacker\s*news|social\s+media)|push\s+(to\s+)?(main|master|production)|release\s+to\s+npm)\b/i.test(
      normalized
    )
  ) {
    return {
      actionType: "external_publication",
      title: "Confirm external publication or production deployment",
      description:
        "This task requests publishing content or deploying changes externally and requires explicit human approval before proceeding.",
    };
  }

  if (
    /\b(send\s+(out\s+)?((an?|the)\s+)?([a-z0-9_-]+\s+){0,3}?(email|emails|newsletter|campaign|blast|dm|direct\s+message|slack\s+message|sms|text\s+message|outreach)|email\s+(all\s+)?(customers|users|subscribers|clients|leads)|broadcast\s+message)\b/i.test(
      normalized
    )
  ) {
    return {
      actionType: "send_external_message",
      title: "Confirm sending external message",
      description:
        "This task requests sending messages or emails to external recipients and requires explicit human approval.",
    };
  }

  if (
    /\b(modify\s+(the\s+)?(dns|iam|firewall|production\s+config|billing|permissions)|rotate\s+(the\s+|api\s+)?keys?|revoke\s+access|provision\s+(a\s+|the\s+)?(server|cluster|infrastructure)|delete\s+(the\s+)?(cloud|aws|gcp)\s+resource|update\s+(the\s+)?production\s+database)\b/i.test(
      normalized
    )
  ) {
    return {
      actionType: "resource_modification",
      title: "Confirm external resource modification",
      description:
        "This task requests modifying infrastructure, access controls, or external system resources and requires explicit human approval.",
    };
  }

  return null;
}
