import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getSpecialistTeam,
  listSpecialistTeams,
  SPECIALIST_TEAMS,
} from "../src/modules/tasks/teams.catalog.js";

const EXPECTED_WEB_ROLES = [
  "web_architect_engineer",
  "web_product_manager",
  "web_project_manager",
  "web_business_analyst",
  "web_ui_ux_designer",
  "web_frontend_developer",
  "web_backend_developer",
  "web_qa_engineer",
  "web_devops_engineer",
  "web_seo_content_specialist",
  "web_qa_reviewer",
];

const LEGACY_WEB_LIMITS = {
  maxDelegationDepth: 1,
  maxStepsPerAgent: 5,
  maxTotalAgentCalls: 2,
  timeoutMs: 90000,
  maxTokenBudget: 32000,
  maxAttempts: 3,
};

describe("web development department catalog", () => {
  beforeEach(() => {
    process.env.WEB_DEV_TEAM_V2_ENABLED = "true";
  });

  afterEach(() => {
    delete process.env.WEB_DEV_TEAM_V2_ENABLED;
  });

  // The catalog reads the flag at call time, so resolve it per assertion.
  const web = () => getSpecialistTeam("web_development");

  it("exposes the coordinator, nine specialists, and the independent gate", () => {
    expect(web().agents.map((agent) => agent.roleKey).sort()).toEqual(
      [...EXPECTED_WEB_ROLES].sort()
    );
    expect(
      web().agents.filter((agent) => agent.isLead).map((agent) => agent.roleKey)
    ).toEqual(["web_architect_engineer"]);
    const gate = web().agents.find((agent) => agent.roleKey === "web_qa_reviewer");
    expect(gate?.canDelegateTo).toEqual([]);
  });

  it("keeps delegation inside the team without cycles", () => {
    const team = web();
    const roles = new Set(team.agents.map((agent) => agent.roleKey));
    for (const agent of team.agents) {
      for (const target of agent.canDelegateTo) {
        expect(roles.has(target)).toBe(true);
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const edges = new Map(team.agents.map((agent) => [agent.roleKey, agent.canDelegateTo]));
    const walk = (role: string): void => {
      if (visited.has(role)) return;
      expect(visiting.has(role)).toBe(false);
      visiting.add(role);
      for (const target of edges.get(role) ?? []) walk(target);
      visiting.delete(role);
      visited.add(role);
    };
    walk("web_architect_engineer");
  });

  it("allows the new read-only specialist tools and bounded execution limits", () => {
    expect(web().allowedTools).toContain("load_skill_reference");
    expect(web().allowedTools).toContain("ui_ux_catalog_search");
    expect(web().limits.maxDelegationDepth).toBe(2);
    expect(web().limits.maxTotalAgentCalls).toBe(12);
    expect(web().limits.maxAttempts).toBe(4);
  });

  it("restores the original cost bounds when the department is disabled", () => {
    expect(web().agents).toHaveLength(11);
    expect(web().limits.maxTokenBudget).toBe(64000);

    delete process.env.WEB_DEV_TEAM_V2_ENABLED;
    expect(getSpecialistTeam("web_development").limits).toEqual(LEGACY_WEB_LIMITS);
    expect(
      listSpecialistTeams().find((team) => team.key === "web_development")?.limits
    ).toEqual(LEGACY_WEB_LIMITS);

    // Other teams keep their own limits regardless of the flag.
    expect(getSpecialistTeam("research").limits.maxTokenBudget).toBe(32000);
    expect(getSpecialistTeam("video_production").limits.maxTotalAgentCalls).toBe(1);
  });

  it("leaves the other specialist teams intact", () => {
    expect(listSpecialistTeams().map((team) => team.key)).toEqual([
      "web_development",
      "app_development",
      "marketing_strategy",
      "research",
      "video_production",
    ]);
    expect(
      SPECIALIST_TEAMS.app_development.agents.map((agent) => agent.roleKey)
    ).toEqual(["mobile_app_engineer", "app_qa_specialist"]);
    expect(SPECIALIST_TEAMS.marketing_strategy.agents).toHaveLength(1);
    expect(SPECIALIST_TEAMS.research.agents).toHaveLength(2);
    expect(SPECIALIST_TEAMS.video_production.agents).toHaveLength(1);
  });
});
