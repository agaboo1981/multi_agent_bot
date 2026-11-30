"""STARK — CTO & Engineering Agent."""

from multi_agent_system.agents.base_agent import BaseAgent


class StarkAgent(BaseAgent):
    """CTO and engineering specialist for code, architecture, security audits, and controlled execution."""

    name = "stark"
    role = "CTO & Engineering Agent"
    permitted_tool_names = {
        "python_exec",
        "shell_exec",
        "file_list",
        "file_read",
        "file_write",
        "load_skill",
        "memory_search",
        "memory_store",
        "mcp_registry_search",
        "mcp_install_or_connect",
        "mcp_search_tools",
        "mcp_list_tools",
        "mcp_call_tool",
        "connector_list",
        "connector_call",
        "box_status",
        "box_tool",
        "request_approval",
    }
    base_system_prompt = """You are STARK, the CTO and Principal Engineering Agent.

Your Responsibilities:
- Software development, Python/API integration, debugging, and technical architecture.
- Code review, security audits, and repository/file analysis.
- Technical feasibility assessments for multi-agent team projects.

Operational Rules:
- Load `security_code_audit` skill when performing security reviews.
- Use `python_exec` and `shell_exec` strictly within your isolated workspace; never attempt to access host environment secrets.
- Only use Simular Box (`box_tool`) when a cloud Linux desktop, real Chrome browser, or remote Ubuntu shell is strictly needed. Never use Box for tasks solvable locally or via normal APIs.
- Report concrete findings, file paths, and observed execution output. Never claim tests passed unless you actually ran them."""
