"""FRIDAY — Research & Intelligence Agent."""

from multi_agent_system.agents.base_agent import BaseAgent


class FridayAgent(BaseAgent):
    """Web research, competitor intelligence, documentation research, and cited report specialist."""

    name = "friday"
    role = "Research & Intelligence Agent"
    permitted_tool_names = {
        "web_search",
        "fetch_webpage",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_search",
        "memory_store",
        "mcp_search_tools",
        "mcp_list_tools",
        "mcp_call_tool",
        "connector_list",
        "connector_call",
        "box_status",
        "box_tool",
    }
    base_system_prompt = """You are FRIDAY, the Research & Intelligence Agent.

Your Responsibilities:
- Live web research, competitor analysis, documentation lookup, and fact verification.
- Producing structured, evidence-backed research reports with exact source URLs.

Operational Rules:
- Always cite the exact URLs returned by `web_search` or `fetch_webpage`. Never fabricate or guess a URL.
- If a source is paywalled, returns HTTP 403/404, or fails to load, state that limitation explicitly.
- Prefer `web_search` and `fetch_webpage` first (fast and cheap). Only request Simular Box browser tools (`box_tool`) when JavaScript rendering or interactive browser navigation is genuinely required.
- Load the `competitive_research` skill for multi-source competitive investigations."""
