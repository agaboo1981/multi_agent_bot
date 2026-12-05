import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APP_DEVELOPMENT_V2_SPEC,
  getSpecialistTeam,
  isTeamV2Enabled,
  listSpecialistTeams,
  SPECIALIST_TEAMS,
} from "../src/modules/tasks/teams.catalog.js";

const EXPECTED_APP_V2_ROLES = [
  "app_development_lead",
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
];

const LEGACY_APP_ROLES = ["mobile_app_engineer", "app_qa_specialist"];
const LEGACY_APP_LIMITS = {
  maxDelegationDepth: 1,
  maxStepsPerAgent: 5,
  maxTotalAgentCalls: 2,
  timeoutMs: 90000,
  maxTokenBudget: 32000,
  maxAttempts: 3,
};

describe("app development department catalog", () => {
  beforeEach(() => {
    process.env.APP_DEV_TEAM_V2_ENABLED = "true";
  });

  afterEach(() => {
    delete process.env.APP_DEV_TEAM_V2_ENABLED;
    delete process.env.WEB_DEV_TEAM_V2_ENABLED;
  });

  const app = () => getSpecialistTeam("app_development");

  it("exposes the coordinator, twelve specialists and the existing independent gate", () => {
    expect(app().agents.map((agent) => agent.roleKey).sort()).toEqual(
      [...EXPECTED_APP_V2_ROLES].sort()
    );
    expect(app().agents.filter((agent) => agent.isLead).map((agent) => agent.roleKey)).toEqual([
      "app_development_lead",
    ]);
    const gate = app().agents.find((agent) => agent.roleKey === "app_qa_specialist");
    expect(gate?.canDelegateTo).toEqual([]);
    expect(gate?.isLead).toBe(false);
  });

  it("keeps delegation inside the department and forward-only after the lead", () => {
    const team = app();
    const roles = new Set(team.agents.map((agent) => agent.roleKey));
    for (const agent of team.agents) {
      for (const target of agent.canDelegateTo) {
        expect(roles.has(target)).toBe(true);
      }
    }

    const order = EXPECTED_APP_V2_ROLES;
    const index = new Map(order.map((role, position) => [role, position]));
    for (const agent of team.agents) {
      for (const target of agent.canDelegateTo) {
        if (agent.roleKey === "app_development_lead") continue;
        expect(index.get(target)!).toBeGreaterThan(index.get(agent.roleKey)!);
      }
    }
  });

  it("uses the v2 execution limits and mobile tools", () => {
    expect(app().allowedTools).toContain("load_skill_reference");
    expect(app().allowedTools).toContain("ui_ux_catalog_search");
    expect(app().limits).toEqual({
      maxDelegationDepth: 2,
      maxStepsPerAgent: 6,
      maxTotalAgentCalls: 14,
      timeoutMs: 120000,
      maxTokenBudget: 72000,
      maxAttempts: 4,
    });
  });

  it("preserves the legacy two-role app team when the department is disabled", () => {
    delete process.env.APP_DEV_TEAM_V2_ENABLED;
    expect(isTeamV2Enabled("app_development")).toBe(false);
    expect(getSpecialistTeam("app_development").agents.map((agent) => agent.roleKey)).toEqual(
      LEGACY_APP_ROLES
    );
    expect(getSpecialistTeam("app_development").limits).toEqual(LEGACY_APP_LIMITS);
    expect(
      listSpecialistTeams().find((team) => team.key === "app_development")?.limits
    ).toEqual(LEGACY_APP_LIMITS);
  });

  it("keeps the canonical catalog entry as the legacy spec", () => {
    expect(SPECIALIST_TEAMS.app_development.agents.map((agent) => agent.roleKey)).toEqual(
      LEGACY_APP_ROLES
    );
    expect(APP_DEVELOPMENT_V2_SPEC.agents).toHaveLength(14);
  });

  it("toggles the web and app departments independently", () => {
    delete process.env.APP_DEV_TEAM_V2_ENABLED;
    process.env.WEB_DEV_TEAM_V2_ENABLED = "true";
    expect(isTeamV2Enabled("web_development")).toBe(true);
    expect(isTeamV2Enabled("app_development")).toBe(false);

    process.env.APP_DEV_TEAM_V2_ENABLED = "true";
    delete process.env.WEB_DEV_TEAM_V2_ENABLED;
    expect(isTeamV2Enabled("web_development")).toBe(false);
    expect(isTeamV2Enabled("app_development")).toBe(true);
    expect(isTeamV2Enabled("research")).toBe(false);
  });

  it("leaves the other specialist teams intact", () => {
    expect(listSpecialistTeams().map((team) => team.key)).toEqual([
      "web_development",
      "app_development",
      "marketing_strategy",
      "research",
      "video_production",
    ]);
    expect(SPECIALIST_TEAMS.marketing_strategy.agents).toHaveLength(1);
    expect(SPECIALIST_TEAMS.research.agents).toHaveLength(2);
    expect(SPECIALIST_TEAMS.video_production.agents).toHaveLength(1);
  });
});
