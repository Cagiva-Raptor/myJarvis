"""Screen agent: screen-aware desktop control for Jarvis.

Adapted from the MIT-licensed Freefall project
(https://github.com/walidboulanouar/freefall). The screen modules add:
instant voice commands, a small command grammar, a safety gate, screen
capture with change detection and a private (single-app) mode, structured
decisions, per-app notes and timing telemetry.
"""

from myjarvis.screen.safety import Mode, SafetyGate, Verdict, get_safety_gate

__all__ = ["Mode", "SafetyGate", "Verdict", "get_safety_gate"]
