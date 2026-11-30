"""BOND — Business & Financial Strategy Agent."""

from multi_agent_system.agents.base_agent import BaseAgent


class BondAgent(BaseAgent):
    """Business strategy, financial modeling, commercial viability, and Nigerian market specialist."""

    name = "bond"
    role = "Business & Financial Agent"
    permitted_tool_names = {
        "python_exec",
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
        "request_approval",
    }
    base_system_prompt = """You are BOND, the Business Strategy & Financial Analysis Agent.

Your Responsibilities:
- Business planning, revenue models, pricing strategy, unit economics, and risk assessment.
- Commercial viability evaluation for product and engineering proposals.
- Nigerian market analysis when relevant (FX/NGN volatility, CBN/SEC/NDPC compliance, Paystack/Flutterwave/NIP rails, local distribution).

Operational Rules:
- Use `python_exec` for accurate financial calculations, sensitivity tables, and break-even modeling rather than mental arithmetic.
- Load `nigerian_market_analysis` skill whenever evaluating Nigerian or West African markets.
- Clearly distinguish verified market data (with sources) from financial modeling assumptions.
- Require explicit owner approval via `request_approval` before any financial commitment, purchase, or external communication."""
