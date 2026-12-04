import { describe, expect, it } from "vitest";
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

describe("web development department catalog", () => {
  const web = getSpecialistTeam("web_development");

  it("exposes the coordinator, nine specialists, and the independent gate", () => {
    expect(web.agents.map((agent) => agent.roleKey).sort()).toEqual(
      [...EXPECTED_WEB_ROLES].sort()
    );
    expect(web.agents.filter((agent) => agent.isLead).map((agent) => agent.roleKey)).toEqual([
      "web_architect_engineer",
    ]);
    const gate = web.agents.find((agent) => agent.roleKey === "web_qa_reviewer");
    expect(gate?.canDelegateTo).toEqual([]);
  });

  it("keeps delegation inside the team without cycles", () => {
    const roles = new Set(web.agents.map((agent) => agent.roleKey));
    for (const agent of web.agents) {
      for (const target of agent.canDelegateTo) {
        expect(roles.has(target)).toBe(true);
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const edges = new Map(web.agents.map((agent) => [agent.roleKey, agent.canDelegateTo]));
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
    expect(web.allowedTools).toContain("load_skill_reference");
    expect(web.allowedTools).toContain("ui_ux_catalog_search");
    expect(web.limits.maxDelegationDepth).toBe(2);
    expect(web.limits.maxTotalAgentCalls).toBe(12);
    expect(web.limits.maxAttempts).toBe(4);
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
