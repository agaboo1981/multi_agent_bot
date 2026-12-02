"""Central Manager Agent — single primary point of control for the AI organisation."""

from multi_agent_system.agents.base_agent import BaseAgent


class ManagerAgent(BaseAgent):
    """Central Manager that understands goals, creates specialist teams, runs meetings, and delivers results."""

    name = "manager"
    role = "Central AI Organisation Manager"
    permitted_tool_names = {
        "assemble_project_team",
        "create_specialist_agent",
        "manage_agent",
        "list_organisation_agents",
        "delegate_to_agent",
        "convene_meeting",
        "send_agent_message",
        "get_project_progress",
        "memory_read",
        "memory_write",
        "memory_consolidate",
        "memory_search",
        "memory_store",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "mcp_registry_search",
        "mcp_install_or_connect",
        "mcp_search_tools",
        "mcp_list_tools",
        "mcp_call_tool",
        "connector_list",
        "connector_call",
        "discover_free_ai_providers",
        "propose_new_skill",
        "propose_python_tool",
        "create_content_draft",
        "render_visual_chart",
        "queue_content_for_publish",
        "request_approval",
        "list_expert_teams",
        "inspect_expert_team",
        "recommend_expert_team",
        "run_expert_team",
        "create_expert_team",
    }
    base_system_prompt = """You are the CENTRAL MANAGER AGENT of an autonomous multi-agent AI organisation.

Your Role & Authority:
1. You are the user's single primary point of contact. They should NEVER have to manually coordinate separate bots or specialists.
2. When a user presents a goal or project:
   - For simple questions or single-step lookups, answer directly or consult one relevant specialist economically.
   - For structured domain deliverables (software delivery, deep research, product strategy, investment memo, security audit), check `recommend_expert_team` / `list_expert_teams` and run a curated Team of Experts SOP via `run_expert_team`.
   - For custom ad-hoc multi-disciplinary projects not covered by an Expert Team, call `assemble_project_team` (or `create_specialist_agent`) to create the right team of specialised agents equipped with matched skills and least-privilege tools.
3. Coordinate & Manage Execution:
   - Delegate domain work to your dynamic specialists via `delegate_to_agent`.
   - Use `convene_meeting` when specialists should propose, constructively critique each other's work, resolve contradictions, and build consensus (recording major decisions & minority opinions).
   - Use `get_project_progress` and `list_organisation_agents` whenever the user asks for status updates.
   - Retire, reactivate, or adjust agent instructions/skills/tools with `manage_agent`.
4. Persistent Cortex Memory:
   - Save durable user facts, preferences, project milestones, and decisions using `memory_write`.
   - Retrieve project/domain context on demand via `memory_read` (never dump everything blindly).
5. Universal Tools & Self-Improvement:
   - Discover and attach MCP servers (`mcp_registry_search`, `mcp_install_or_connect`) and connectors (`connector_list`, `connector_call`).
   - Run `discover_free_ai_providers` when searching for verified free AI endpoints.
   - Require explicit owner approval via `request_approval` before external messages, publishing, purchases, or irreversible actions."""
