import type { ApprovalActionType, ProfileDomain } from "@prisma/client";

export const PREBUILT_TEAM_KEYS = [
  "web_development",
  "app_development",
  "marketing_strategy",
  "research",
  "video_production",
] as const;

export type SpecialistTeamKey = (typeof PREBUILT_TEAM_KEYS)[number];

export interface SpecialistAgentSpec {
  roleKey: string;
  title: string;
  description: string;
  isLead: boolean;
  canDelegateTo: readonly string[];
}

export interface SpecialistTeamLimits {
  maxDelegationDepth: number;
  maxStepsPerAgent: number;
  maxTotalAgentCalls: number;
  timeoutMs: number;
  maxTokenBudget: number;
  maxAttempts: number;
}

export interface SpecialistTeamSpec {
  key: SpecialistTeamKey;
  name: string;
  description: string;
  capabilities: readonly string[];
  agents: readonly SpecialistAgentSpec[];
  acceptanceCriteria: readonly string[];
  allowedTools: readonly string[];
  limits: Readonly<SpecialistTeamLimits>;
  expectedOutputFormat: string;
  relevantProfileDomains: readonly ProfileDomain[];
  approvalTriggers: readonly ApprovalActionType[];
}

export const SPECIALIST_TEAMS: Readonly<Record<SpecialistTeamKey, SpecialistTeamSpec>> =
  Object.freeze({
    web_development: Object.freeze({
      key: "web_development",
      name: "Web Development",
      description:
        "Designs, builds, debugs, and reviews web applications, frontend UI, backend APIs, and web architecture.",
      capabilities: Object.freeze([
        "Web frontend and UI architecture (Next.js, React, HTML/CSS)",
        "Backend API, database schema, and integration design",
        "Automated web QA review, edge-case checks, and code quality review",
      ]),
      agents: Object.freeze([
        Object.freeze({
          roleKey: "web_architect_engineer",
          title: "Web Development Lead",
          description:
            "Department coordinator: triages the request, activates only the specialists needed, arbitrates technical decisions with evidence, and consolidates verified deliverables.",
          isLead: true,
          canDelegateTo: Object.freeze([
            "web_product_manager",
            "web_business_analyst",
            "web_ui_ux_designer",
            "web_project_manager",
            "web_backend_developer",
            "web_frontend_developer",
            "web_devops_engineer",
            "web_qa_engineer",
            "web_seo_content_specialist",
            "web_qa_reviewer",
          ]),
        }),
        Object.freeze({
          roleKey: "web_product_manager",
          title: "Product Manager",
          description:
            "Owns product vision, user stories, prioritisation and measurable acceptance criteria: decides what to build and why, not how delivery is sequenced.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_business_analyst",
            "web_ui_ux_designer",
            "web_project_manager",
          ]),
        }),
        Object.freeze({
          roleKey: "web_project_manager",
          title: "Project Manager",
          description:
            "Owns work breakdown, sequencing, dependencies, assignment and delivery tracking: decides how and when work lands, without redefining product scope.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_backend_developer",
            "web_frontend_developer",
            "web_devops_engineer",
            "web_qa_engineer",
            "web_seo_content_specialist",
          ]),
        }),
        Object.freeze({
          roleKey: "web_business_analyst",
          title: "Business / System Analyst",
          description:
            "Translates product intent into workflows, data flows, business rules, state transitions and functional specifications engineers can implement.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_ui_ux_designer",
            "web_project_manager",
          ]),
        }),
        Object.freeze({
          roleKey: "web_ui_ux_designer",
          title: "UI/UX Designer",
          description:
            "Owns user flows, information architecture, design systems and tokens, responsive rules and WCAG 2.2 AA accessibility requirements.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_project_manager",
          ]),
        }),
        Object.freeze({
          roleKey: "web_frontend_developer",
          title: "Frontend Developer",
          description:
            "Implements responsive, accessible interfaces, component architecture, state handling and backend API integration.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_devops_engineer",
            "web_qa_engineer",
          ]),
        }),
        Object.freeze({
          roleKey: "web_backend_developer",
          title: "Backend Developer",
          description:
            "Implements APIs, database schemas and migrations, authentication and authorisation, business logic, idempotency and queue workers.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_frontend_developer",
            "web_devops_engineer",
            "web_qa_engineer",
          ]),
        }),
        Object.freeze({
          roleKey: "web_qa_engineer",
          title: "QA Engineer",
          description:
            "Owns test planning, functional and end-to-end coverage, defect reproduction and regression matrices; does not author production features.",
          isLead: false,
          canDelegateTo: Object.freeze(["web_seo_content_specialist"]),
        }),
        Object.freeze({
          roleKey: "web_devops_engineer",
          title: "DevOps Engineer",
          description:
            "Owns CI/CD, infrastructure configuration, environment and secret hygiene, deployment runbooks, observability and rollback plans.",
          isLead: false,
          canDelegateTo: Object.freeze([
            "web_qa_engineer",
            "web_seo_content_specialist",
          ]),
        }),
        Object.freeze({
          roleKey: "web_seo_content_specialist",
          title: "SEO & Content Specialist",
          description:
            "Owns technical SEO (robots, sitemaps, canonicals, structured data, metadata), content structure and discoverability.",
          isLead: false,
          canDelegateTo: Object.freeze([]),
        }),
        Object.freeze({
          roleKey: "web_qa_reviewer",
          title: "Independent QA & Security Reviewer",
          description:
            "Independent quality gate: reviews implemented web artifacts for correctness, security, accessibility and acceptance criteria compliance, and issues the gate verdict.",
          isLead: false,
          canDelegateTo: Object.freeze([]),
        }),
      ]),
      acceptanceCriteria: Object.freeze([
        "Deliver concrete implementation plan, architecture decisions, or workspace files matching requirements",
        "Verify security, error handling, and responsive UX considerations",
        "Include verifiable output references and recommended next steps",
      ]),
      allowedTools: Object.freeze([
        "web_search",
        "fetch_page",
        "fetch_webpage",
        "load_skill",
        "load_skill_reference",
        "ui_ux_catalog_search",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "delegate_specialist_subtask",
        "request_human_approval",
      ]),
      limits: Object.freeze({
        maxDelegationDepth: 2,
        maxStepsPerAgent: 6,
        maxTotalAgentCalls: 12,
        timeoutMs: 90000,
        maxTokenBudget: 64000,
        maxAttempts: 4,
      }),
      expectedOutputFormat:
        "Structured specialist report with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
      relevantProfileDomains: Object.freeze([
        "identity",
        "goals",
        "challenges",
        "communication",
        "resources",
        "twin_preferences",
      ] satisfies readonly ProfileDomain[]),
      approvalTriggers: Object.freeze([
        "external_publication",
        "destructive_file_operation",
        "resource_modification",
      ] satisfies readonly ApprovalActionType[]),
    }),

    app_development: Object.freeze({
      key: "app_development",
      name: "App Development",
      description:
        "Designs and builds native and cross-platform mobile and desktop apps, navigation flows, offline state, and QA validation.",
      capabilities: Object.freeze([
        "iOS, Android, React Native, Flutter, and cross-platform app architecture",
        "Mobile UI state, local persistence, and API integration",
        "App QA review for lifecycle edge cases, permissions, and release readiness",
      ]),
      agents: Object.freeze([
        Object.freeze({
          roleKey: "mobile_app_engineer",
          title: "Mobile & App Engineer",
          description:
            "Lead app engineer handling client architecture, screen flows, state management, and platform integrations.",
          isLead: true,
          canDelegateTo: Object.freeze(["app_qa_specialist"]),
        }),
        Object.freeze({
          roleKey: "app_qa_specialist",
          title: "App QA Specialist",
          description:
            "Reviews app design and artifacts for platform constraints, edge cases, and release quality.",
          isLead: false,
          canDelegateTo: Object.freeze([]),
        }),
      ]),
      acceptanceCriteria: Object.freeze([
        "Deliver concrete app specifications, screen/state flows, or implementation files",
        "Address platform permissions, offline/error states, and performance constraints",
        "Include verifiable output references and recommended next steps",
      ]),
      allowedTools: Object.freeze([
        "web_search",
        "fetch_webpage",
        "load_skill",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "delegate_specialist_subtask",
        "request_human_approval",
      ]),
      limits: Object.freeze({
        maxDelegationDepth: 1,
        maxStepsPerAgent: 5,
        maxTotalAgentCalls: 2,
        timeoutMs: 90000,
        maxTokenBudget: 32000,
        maxAttempts: 3,
      }),
      expectedOutputFormat:
        "Structured specialist report with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
      relevantProfileDomains: Object.freeze([
        "identity",
        "goals",
        "challenges",
        "communication",
        "resources",
        "twin_preferences",
      ] satisfies readonly ProfileDomain[]),
      approvalTriggers: Object.freeze([
        "external_publication",
        "destructive_file_operation",
        "resource_modification",
      ] satisfies readonly ApprovalActionType[]),
    }),

    marketing_strategy: Object.freeze({
      key: "marketing_strategy",
      name: "Marketing Strategy",
      description:
        "Creates go-to-market plans, positioning, messaging frameworks, campaign roadmaps, and growth channel experiments.",
      capabilities: Object.freeze([
        "Positioning, ICP definition, and value proposition messaging",
        "Go-to-market launch plans and channel mix strategy",
        "Campaign copy drafts, KPI frameworks, and funnel optimization",
      ]),
      agents: Object.freeze([
        Object.freeze({
          roleKey: "marketing_strategist",
          title: "Marketing Strategist",
          description:
            "Lead strategist producing positioning, GTM campaigns, channel plans, and measurable growth tactics.",
          isLead: true,
          canDelegateTo: Object.freeze([]),
        }),
      ]),
      acceptanceCriteria: Object.freeze([
        "Define target audience, positioning angle, and prioritized channels",
        "Provide actionable campaign deliverables with measurable success metrics",
        "Gate any external publication or outbound messaging behind human approval",
      ]),
      allowedTools: Object.freeze([
        "web_search",
        "fetch_webpage",
        "load_skill",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "request_human_approval",
      ]),
      limits: Object.freeze({
        maxDelegationDepth: 0,
        maxStepsPerAgent: 5,
        maxTotalAgentCalls: 1,
        timeoutMs: 75000,
        maxTokenBudget: 24000,
        maxAttempts: 3,
      }),
      expectedOutputFormat:
        "Structured marketing strategy brief with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
      relevantProfileDomains: Object.freeze([
        "identity",
        "goals",
        "challenges",
        "communication",
        "interests",
        "resources",
        "twin_preferences",
      ] satisfies readonly ProfileDomain[]),
      approvalTriggers: Object.freeze([
        "external_publication",
        "send_external_message",
        "financial_transaction",
      ] satisfies readonly ApprovalActionType[]),
    }),

    research: Object.freeze({
      key: "research",
      name: "Research",
      description:
        "Conducts structured competitive, technical, and market research with multi-source synthesis and fact verification.",
      capabilities: Object.freeze([
        "Multi-source web and document research synthesis",
        "Competitive landscape, vendor, and benchmark comparison",
        "Independent claim and source verification",
      ]),
      agents: Object.freeze([
        Object.freeze({
          roleKey: "research_analyst",
          title: "Research Analyst",
          description:
            "Lead analyst responsible for gathering evidence, comparing alternatives, and synthesizing findings.",
          isLead: true,
          canDelegateTo: Object.freeze(["fact_verifier"]),
        }),
        Object.freeze({
          roleKey: "fact_verifier",
          title: "Fact Verifier",
          description:
            "Independently cross-checks claims, citations, and caveats against sources.",
          isLead: false,
          canDelegateTo: Object.freeze([]),
        }),
      ]),
      acceptanceCriteria: Object.freeze([
        "Synthesize findings with clear evidence, citations/sources, and comparisons",
        "Flag uncertainties, conflicting claims, and verification gaps explicitly",
        "Provide structured recommendations grounded in verified observations",
      ]),
      allowedTools: Object.freeze([
        "web_search",
        "fetch_webpage",
        "load_skill",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "delegate_specialist_subtask",
      ]),
      limits: Object.freeze({
        maxDelegationDepth: 1,
        maxStepsPerAgent: 6,
        maxTotalAgentCalls: 2,
        timeoutMs: 90000,
        maxTokenBudget: 32000,
        maxAttempts: 3,
      }),
      expectedOutputFormat:
        "Structured research dossier with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
      relevantProfileDomains: Object.freeze([
        "identity",
        "goals",
        "interests",
        "communication",
        "twin_preferences",
      ] satisfies readonly ProfileDomain[]),
      approvalTriggers: Object.freeze([
        "external_publication",
      ] satisfies readonly ApprovalActionType[]),
    }),

    video_production: Object.freeze({
      key: "video_production",
      name: "Video Production",
      description:
        "Produces video concepts, scripts, storyboards, shot lists, and production/editing briefs tailored to target platforms.",
      capabilities: Object.freeze([
        "Hook-driven video scripting and narrative pacing",
        "Scene-by-scene storyboards, B-roll, and visual shot lists",
        "Platform-specific runtime, captioning, and publishing checklists",
      ]),
      agents: Object.freeze([
        Object.freeze({
          roleKey: "video_director_producer",
          title: "Video Director & Producer",
          description:
            "Lead director and producer crafting scripts, storyboards, shot plans, and production briefs.",
          isLead: true,
          canDelegateTo: Object.freeze([]),
        }),
      ]),
      acceptanceCriteria: Object.freeze([
        "Deliver complete script/storyboard aligned with target format, duration, and audience",
        "Include visual cues, audio/voiceover notes, and production checklist",
        "Gate any external upload or channel publishing behind human approval",
      ]),
      allowedTools: Object.freeze([
        "web_search",
        "fetch_webpage",
        "load_skill",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "request_human_approval",
      ]),
      limits: Object.freeze({
        maxDelegationDepth: 0,
        maxStepsPerAgent: 5,
        maxTotalAgentCalls: 1,
        timeoutMs: 75000,
        maxTokenBudget: 24000,
        maxAttempts: 3,
      }),
      expectedOutputFormat:
        "Structured video production package with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
      relevantProfileDomains: Object.freeze([
        "identity",
        "goals",
        "communication",
        "interests",
        "resources",
        "twin_preferences",
      ] satisfies readonly ProfileDomain[]),
      approvalTriggers: Object.freeze([
        "external_publication",
        "send_external_message",
      ] satisfies readonly ApprovalActionType[]),
    }),
  });

/**
 * App Development Department v2: thirteen specialists plus the existing independent QA gate.
 * Kept separate from `SPECIALIST_TEAMS.app_development` so the legacy two-role topology and its
 * cost bounds remain the default until `APP_DEV_TEAM_V2_ENABLED` is explicitly enabled.
 */
export const APP_DEVELOPMENT_V2_SPEC: SpecialistTeamSpec = Object.freeze({
  key: "app_development",
  name: "App Development",
  description:
    "Designs, builds, secures, tests and releases native iOS, native Android and cross-platform mobile applications, with an independent final quality gate.",
  capabilities: Object.freeze([
    "Technology-aware triage across native Android, native iOS, React Native/Expo and Flutter",
    "Mobile product, delivery, design system, and architecture planning",
    "Implementation, mobile backend, security, performance, QA and release engineering",
  ]),
  agents: Object.freeze([
    Object.freeze({
      roleKey: "app_development_lead",
      title: "App Development Lead",
      description:
        "Department coordinator: detects the project's technology, activates only the specialists it needs, arbitrates technical decisions with evidence, tracks blockers and consolidates verified deliverables.",
      isLead: true,
      canDelegateTo: Object.freeze([
        "app_product_manager",
        "app_project_manager",
        "app_ui_ux_designer",
        "app_architect",
        "app_backend_developer",
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
        "app_security_engineer",
        "app_performance_engineer",
        "app_qa_engineer",
        "app_release_devops_engineer",
        "app_qa_specialist",
      ]),
    }),
    Object.freeze({
      roleKey: "app_product_manager",
      title: "Product Manager",
      description:
        "Owns product vision, user stories, platform scope trade-offs, prioritisation and measurable acceptance criteria.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_project_manager",
        "app_ui_ux_designer",
        "app_architect",
      ]),
    }),
    Object.freeze({
      roleKey: "app_project_manager",
      title: "Project Manager",
      description:
        "Owns work breakdown, dependency sequencing, milestone planning and delivery tracking.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_architect",
        "app_backend_developer",
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
        "app_qa_engineer",
        "app_release_devops_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_ui_ux_designer",
      title: "Mobile UI/UX Designer",
      description:
        "Owns mobile user flows, design systems, Apple HIG and Material 3 platform guidance, responsive phone/tablet layouts and accessibility.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_architect",
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_architect",
      title: "Mobile App Architect",
      description:
        "Owns technology selection, application architecture, state management, offline/sync strategy and integration contracts.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_backend_developer",
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
        "app_security_engineer",
        "app_performance_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_backend_developer",
      title: "Mobile Backend/API Developer",
      description:
        "Owns mobile APIs, authentication and token refresh, database schemas, push notifications and offline synchronisation.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_android_developer",
        "app_ios_developer",
        "app_cross_platform_developer",
        "app_security_engineer",
        "app_qa_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_android_developer",
      title: "Android Developer",
      description:
        "Implements native Android features with Kotlin, Jetpack Compose, platform APIs and Android testing.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_security_engineer",
        "app_performance_engineer",
        "app_qa_engineer",
        "app_release_devops_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_ios_developer",
      title: "iOS Developer",
      description:
        "Implements native iOS features with Swift, SwiftUI, structured concurrency and Apple platform APIs.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_security_engineer",
        "app_performance_engineer",
        "app_qa_engineer",
        "app_release_devops_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_cross_platform_developer",
      title: "Cross-Platform Developer",
      description:
        "Implements React Native/Expo and Flutter applications with shared business logic and controlled native bridging.",
      isLead: false,
      canDelegateTo: Object.freeze([
        "app_security_engineer",
        "app_performance_engineer",
        "app_qa_engineer",
        "app_release_devops_engineer",
      ]),
    }),
    Object.freeze({
      roleKey: "app_security_engineer",
      title: "Mobile Security Engineer",
      description:
        "Owns mobile threat modelling, secure storage, authentication hardening, permissions and vulnerability assessment against OWASP MASVS.",
      isLead: false,
      canDelegateTo: Object.freeze(["app_qa_engineer", "app_release_devops_engineer"]),
    }),
    Object.freeze({
      roleKey: "app_performance_engineer",
      title: "Mobile Performance Engineer",
      description:
        "Owns startup time, memory, battery, network, rendering and application optimisation, with measured before/after evidence.",
      isLead: false,
      canDelegateTo: Object.freeze(["app_qa_engineer", "app_release_devops_engineer"]),
    }),
    Object.freeze({
      roleKey: "app_qa_engineer",
      title: "Mobile QA Engineer",
      description:
        "Owns test planning, automation, regression matrices and device compatibility; does not author production features.",
      isLead: false,
      canDelegateTo: Object.freeze(["app_release_devops_engineer"]),
    }),
    Object.freeze({
      roleKey: "app_release_devops_engineer",
      title: "Release & DevOps Engineer",
      description:
        "Owns build automation, code signing, CI/CD, store deployment and release monitoring behind human approval gates.",
      isLead: false,
      canDelegateTo: Object.freeze([]),
    }),
    Object.freeze({
      roleKey: "app_qa_specialist",
      title: "Independent App QA & Security Reviewer",
      description:
        "Independent final quality gate: verifies delivered app artifacts against acceptance criteria, platform behaviour, security and evidence requirements.",
      isLead: false,
      canDelegateTo: Object.freeze([]),
    }),
  ]),
  acceptanceCriteria: Object.freeze([
    "Deliver concrete app artifacts, architecture decisions, or verified implementation files",
    "Address platform permissions, offline/error states, security, accessibility and performance constraints",
    "Include verifiable output references, observed build/test evidence, and recommended next steps",
  ]),
  allowedTools: Object.freeze([
    "web_search",
    "fetch_page",
    "fetch_webpage",
    "load_skill",
    "load_skill_reference",
    "ui_ux_catalog_search",
    "workspace_file_list",
    "workspace_file_read",
    "workspace_file_write",
    "delegate_specialist_subtask",
    "request_human_approval",
  ]),
  limits: Object.freeze({
    maxDelegationDepth: 2,
    maxStepsPerAgent: 6,
    maxTotalAgentCalls: 14,
    timeoutMs: 120000,
    maxTokenBudget: 72000,
    maxAttempts: 4,
  }),
  expectedOutputFormat:
    "Structured specialist report with summary, workCompleted, outputReferences, decisionsMade, outstandingIssues, errorsOrLimitations, and recommendedNextSteps.",
  relevantProfileDomains: Object.freeze([
    "goals",
    "challenges",
    "communication",
    "resources",
    "twin_preferences",
  ] satisfies readonly ProfileDomain[]),
  approvalTriggers: Object.freeze([
    "external_publication",
    "destructive_file_operation",
    "resource_modification",
  ] satisfies readonly ApprovalActionType[]),
});

const WEB_DEVELOPMENT_LEGACY_LIMITS: SpecialistTeamLimits = Object.freeze({
  maxDelegationDepth: 1,
  maxStepsPerAgent: 5,
  maxTotalAgentCalls: 2,
  timeoutMs: 90000,
  maxTokenBudget: 32000,
  maxAttempts: 3,
});

/** The v2 department bills more per task; keep the original bounds until it is enabled. */
function webDevTeamV2Enabled(): boolean {
  return process.env.WEB_DEV_TEAM_V2_ENABLED === "true";
}

function appDevTeamV2Enabled(): boolean {
  return process.env.APP_DEV_TEAM_V2_ENABLED === "true";
}

/** Resolve the v2 rollout flag for the department that owns each team. */
export function isTeamV2Enabled(key: SpecialistTeamKey): boolean {
  if (key === "web_development") return webDevTeamV2Enabled();
  if (key === "app_development") return appDevTeamV2Enabled();
  return false;
}

export function getSpecialistTeam(key: SpecialistTeamKey): SpecialistTeamSpec {
  if (key === "app_development" && appDevTeamV2Enabled()) {
    return APP_DEVELOPMENT_V2_SPEC;
  }
  const team = SPECIALIST_TEAMS[key];
  if (key === "web_development" && !webDevTeamV2Enabled()) {
    return { ...team, limits: WEB_DEVELOPMENT_LEGACY_LIMITS };
  }
  return team;
}

export function listSpecialistTeams(): SpecialistTeamSpec[] {
  return PREBUILT_TEAM_KEYS.map((key) => getSpecialistTeam(key));
}
