"""External-framework subprocess backends (Hermes Agent, OpenClaw)."""

from myjarvis.evals.backends.external.hermes_agent import HermesBackend
from myjarvis.evals.backends.external.openclaw import OpenClawBackend

__all__ = ["HermesBackend", "OpenClawBackend"]
