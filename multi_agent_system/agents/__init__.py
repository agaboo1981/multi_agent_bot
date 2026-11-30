"""Agent personas package."""

from multi_agent_system.agents.base_agent import (
    AgentExecutionResult,
    BaseAgent,
    ExecutionContext,
    ToolBinding,
)
from multi_agent_system.agents.bond import BondAgent
from multi_agent_system.agents.friday import FridayAgent
from multi_agent_system.agents.jarvis import JarvisAgent
from multi_agent_system.agents.stark import StarkAgent

__all__ = [
    "AgentExecutionResult",
    "BaseAgent",
    "ExecutionContext",
    "ToolBinding",
    "JarvisAgent",
    "StarkAgent",
    "FridayAgent",
    "BondAgent",
]
