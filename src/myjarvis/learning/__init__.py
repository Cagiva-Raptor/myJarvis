"""Learning primitive -- router policies, reward functions, learning."""

from __future__ import annotations

from myjarvis.learning._stubs import (
    QueryAnalyzer,
    RewardFunction,
    RouterPolicy,
    RoutingContext,
)
from myjarvis.learning.agents.agent_evolver import AgentConfigEvolver
from myjarvis.learning.learning_orchestrator import LearningOrchestrator
from myjarvis.learning.optimize.llm_optimizer import LLMOptimizer
from myjarvis.learning.optimize.optimizer import OptimizationEngine
from myjarvis.learning.optimize.store import OptimizationStore
from myjarvis.learning.routing.complexity import (
    ComplexityQueryAnalyzer,
    score_complexity,
)
from myjarvis.learning.routing.heuristic_reward import HeuristicRewardFunction
from myjarvis.learning.routing.router import (
    HeuristicRouter,
    build_routing_context,
)
from myjarvis.learning.training.data import TrainingDataMiner
from myjarvis.learning.training.lora import HAS_TORCH, LoRATrainer, LoRATrainingConfig


def ensure_registered() -> None:
    """Ensure all learning policies are registered in RouterPolicyRegistry."""
    from myjarvis.learning.routing.heuristic_policy import (
        ensure_registered as _reg_heuristic,
    )

    _reg_heuristic()

    from myjarvis.learning.routing.learned_router import (
        ensure_registered as _reg_learned,
    )

    _reg_learned()

    # Intelligence training (optional deps)
    try:
        import myjarvis.learning.intelligence  # noqa: F401
    except ImportError:
        pass

    # Orchestrator-specific training (optional deps)
    try:
        import myjarvis.learning.intelligence.orchestrator  # noqa: F401
    except ImportError:
        pass

    # Agent optimizers (optional deps)
    try:
        import myjarvis.learning.agents.dspy_optimizer  # noqa: F401
    except ImportError:
        pass
    try:
        import myjarvis.learning.agents.gepa_optimizer  # noqa: F401
    except ImportError:
        pass
    try:
        import myjarvis.learning.agents.ace_optimizer  # noqa: F401
    except ImportError:
        pass


__all__ = [
    "AgentConfigEvolver",
    "ComplexityQueryAnalyzer",
    "HAS_TORCH",
    "HeuristicRewardFunction",
    "HeuristicRouter",
    "LLMOptimizer",
    "LearningOrchestrator",
    "LoRATrainer",
    "LoRATrainingConfig",
    "OptimizationEngine",
    "OptimizationStore",
    "QueryAnalyzer",
    "RewardFunction",
    "RouterPolicy",
    "RoutingContext",
    "TrainingDataMiner",
    "build_routing_context",
    "ensure_registered",
    "score_complexity",
]
