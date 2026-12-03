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
          title: "Web Architect & Engineer",
          description:
            "Lead engineer responsible for designing and implementing web architecture, frontend pages, and API integrations.",
          isLead: true,
          canDelegateTo: Object.freeze(["web_qa_reviewer"]),
        }),
        Object.freeze({
          roleKey: "web_qa_reviewer",
          title: "Web QA Reviewer",
          description:
            "Reviews implemented web artifacts for correctness, security, accessibility, and acceptance criteria compliance.",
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

export function getSpecialistTeam(key: SpecialistTeamKey): SpecialistTeamSpec {
  return SPECIALIST_TEAMS[key];
}

export function listSpecialistTeams(): SpecialistTeamSpec[] {
  return PREBUILT_TEAM_KEYS.map((key) => SPECIALIST_TEAMS[key]);
}
