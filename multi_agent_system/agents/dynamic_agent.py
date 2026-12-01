"""Dynamic Specialist Worker instantiated from AgentSpec in AgentRegistry."""

from __future__ import annotations

from multi_agent_system.agents.base_agent import BaseAgent, ToolBinding
from multi_agent_system.core.agent_registry import AgentSpec
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.task_manager import TaskManager
from multi_agent_system.memory.hermes_memory import HermesMemoryEngine
from multi_agent_system.memory.memory_manager import SQLiteMemoryManager
from multi_agent_system.skills.skill_manager import SkillManager


class DynamicAgent(BaseAgent):
    """Runtime execution wrapper for any dynamically created specialist AgentSpec."""

    def __init__(
        self,
        spec: AgentSpec,
        gateway: ModelGateway,
        memory: SQLiteMemoryManager,
        skills: SkillManager,
        tasks: TaskManager,
        permissions: PermissionManager,
        tool_registry: dict[str, ToolBinding],
        hermes_memory: HermesMemoryEngine | None = None,
    ) -> None:
        super().__init__(
            gateway=gateway,
            memory=memory,
            skills=skills,
            tasks=tasks,
            permissions=permissions,
            tool_registry=tool_registry,
            hermes_memory=hermes_memory,
        )
        self.spec = spec
        self.name = spec.agent_id
        self.role = spec.role
        self.base_system_prompt = spec.system_instructions
        self.permitted_tool_names = set(spec.allowed_tools)
        self.assigned_skill_names = list(spec.assigned_skills)
