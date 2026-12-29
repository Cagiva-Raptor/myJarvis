"""OrchestratorAgent — multi-turn agent with tool-calling loop.

Supports two modes:

- **function_calling** (default): Uses OpenAI-format tool definitions and
  parses ``tool_calls`` from the engine response.
- **structured**: Uses a THOUGHT/TOOL/INPUT/FINAL_ANSWER text format
  (like ReAct) with a canonical system prompt from the orchestrator
  prompt registry.  This is the format used by the SFT/GRPO training
  pipelines, making the Orchestrator a distinctive trainable agent type.
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import re
from typing import Any, Callable, List, Optional

from myjarvis.agents._stubs import AgentContext, AgentResult, ToolUsingAgent
from myjarvis.agents.cancellation import is_cancelled
from myjarvis.core.events import EventBus
from myjarvis.core.registry import AgentRegistry
from myjarvis.core.types import Message, Role, ToolCall, ToolResult
from myjarvis.engine._stubs import InferenceEngine
from myjarvis.tools._stubs import BaseTool

logger = logging.getLogger(__name__)


@AgentRegistry.register("orchestrator")
class OrchestratorAgent(ToolUsingAgent):
    """Multi-turn agent that routes between tools and the LLM.

    Implements a tool-calling loop:
    1. Send messages with tool definitions to the engine.
    2. If the response contains tool_calls, execute them and loop.
    3. If no tool_calls, return the final answer.
    4. Stop after ``max_turns`` iterations.

    In **structured** mode the agent instead uses a
    ``THOUGHT: / TOOL: / INPUT: / FINAL_ANSWER:`` text protocol
    identical to the format used by the orchestrator SFT/GRPO
    training pipelines.
    """

    agent_id = "orchestrator"
    _default_temperature = 0.7
    _default_max_tokens = 1024
    _default_max_turns = 10

    def __init__(
        self,
        engine: InferenceEngine,
        model: str,
        *,
        tools: Optional[List[BaseTool]] = None,
        bus: Optional[EventBus] = None,
        max_turns: Optional[int] = None,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
        mode: str = "function_calling",
        system_prompt: Optional[str] = None,
        prompt_builder: Optional[Any] = None,
        parallel_tools: bool = True,
        interactive: bool = False,
        confirm_callback=None,
        capability_policy: Optional[Any] = None,
        agent_id: Optional[str] = None,
        rate_limiter: Optional[Any] = None,
        before_tool_call: Optional[Callable[[str, dict[str, Any]], bool]] = None,
    ) -> None:
        super().__init__(
            engine,
            model,
            tools=tools,
            bus=bus,
            max_turns=max_turns,
            temperature=temperature,
            max_tokens=max_tokens,
            interactive=interactive,
            confirm_callback=confirm_callback,
            prompt_builder=prompt_builder,
            capability_policy=capability_policy,
            agent_id=agent_id,
            rate_limiter=rate_limiter,
        )
        self._mode = mode
        self._system_prompt = system_prompt
        self._parallel_tools = parallel_tools
        self._before_tool_call = before_tool_call

    def run(
        self,
        input: str,
        context: Optional[AgentContext] = None,
        **kwargs: Any,
    ) -> AgentResult:
        if self._mode == "structured":
            return self._run_structured(input, context, **kwargs)
        return self._run_function_calling(input, context, **kwargs)

    def _cancelled_result(
        self,
        all_tool_results: list[ToolResult],
        turns: int,
        *,
        prompt_tokens: int = 0,
        completion_tokens: int = 0,
    ) -> AgentResult:
        """Stop early when the user cancels the prompt."""
        self._emit_turn_end(turns=turns, cancelled=True)
        return AgentResult(
            content="",
            tool_results=all_tool_results,
            turns=turns,
            metadata={
                "cancelled": True,
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
        )

    # ------------------------------------------------------------------
    # Governance hook
    # ------------------------------------------------------------------

    @staticmethod
    def _governance_denial(tool_name: str, reason: str) -> ToolResult:
        return ToolResult(
            tool_name=tool_name,
            content=(
                f"[Governance] Tool '{tool_name}' was not approved ({reason}). "
                "Adjust your plan and try a different approach."
            ),
            success=False,
        )

    def _check_tool_allowed(self, tc: ToolCall) -> Optional[ToolResult]:
        """Call before_tool_call hook if set.

        Returns None to allow execution, or a denial ToolResult to inject
        instead of running the tool. Invalid arguments and hook failures deny
        execution so a governance integration cannot fail open.
        """
        if self._before_tool_call is None:
            return None

        try:
            tool_args = json.loads(tc.arguments) if tc.arguments else {}
        except (json.JSONDecodeError, TypeError):
            return self._governance_denial(tc.name, "invalid tool arguments")
        if not isinstance(tool_args, dict):
            return self._governance_denial(tc.name, "tool arguments are not an object")

        try:
            allowed = self._before_tool_call(tc.name, tool_args)
        except Exception:
            logger.exception("before_tool_call hook failed for tool %s", tc.name)
            return self._governance_denial(tc.name, "governance check failed")
        if allowed:
            return None
        return self._governance_denial(tc.name, "policy denied the call")

    # ------------------------------------------------------------------
    # Structured mode (THOUGHT/TOOL/INPUT/FINAL_ANSWER)
    # ------------------------------------------------------------------

    def _run_structured(
        self,
        input: str,
        context: Optional[AgentContext] = None,
        **kwargs: Any,
    ) -> AgentResult:
        self._emit_turn_start(input)

        # Build system prompt
        if self._system_prompt:
            sys_prompt = self._system_prompt
        else:
            from myjarvis.learning.intelligence.orchestrator.prompt_registry import (
                build_system_prompt,
            )

            sys_prompt = build_system_prompt(tools=self._tools)

        messages = self._build_messages(input, context, system_prompt=sys_prompt)

        all_tool_results: list[ToolResult] = []
        turns = 0
        promise_content = ""

        for _turn in range(self._max_turns):
            turns += 1

            if is_cancelled():
                return self._cancelled_result(all_tool_results, turns)

            if self._loop_guard:
                messages = self._loop_guard.compress_context(messages)

            result = self._generate(messages)
            content = result.get("content", "")

            if is_cancelled():
                return self._cancelled_result(all_tool_results, turns)

            parsed = self._parse_structured_response(content)

            # FINAL_ANSWER -> done (unless it is just the pre-tool promise)
            if parsed["final_answer"]:
                final_answer = parsed["final_answer"]
                promise_only = bool(all_tool_results) and (
                    not final_answer.strip()
                    or final_answer.strip() == promise_content.strip()
                    or any(
                        phrase in final_answer.lower()
                        for phrase in (
                            "zoek nu",
                            "ik ga",
                            "ik zal",
                            "even kijken",
                            "opzoeken",
                            "i'll look",
                            "i will look",
                            "let me check",
                        )
                    )
                )
                if promise_only:
                    messages.append(
                        Message(role=Role.ASSISTANT, content=content)
                    )
                    messages.append(
                        Message(
                            role=Role.USER,
                            content=(
                                "Now provide your final answer to the user, "
                                "synthesising the tool results above."
                            ),
                        )
                    )
                    if is_cancelled():
                        return self._cancelled_result(all_tool_results, turns)
                    synth = self._generate(messages)
                    final_answer = self._strip_think_tags(
                        synth.get("content", "")
                    )
                    if not final_answer.strip() and all_tool_results:
                        lines = ["I could not complete the lookup. Tool results:"]
                        for tr in all_tool_results:
                            status = "ok" if tr.success else "failed"
                            lines.append(
                                f"- {tr.tool_name}: {status} — {str(tr.content)[:200]}"
                            )
                        final_answer = "\n".join(lines)
                    elif not final_answer.strip():
                        final_answer = (
                            "I could not generate a response. Please try again."
                        )
                self._emit_turn_end(turns=turns)
                return AgentResult(
                    content=final_answer,
                    tool_results=all_tool_results,
                    turns=turns,
                )

            # TOOL -> execute
            if parsed["tool"]:
                if not promise_content:
                    promise_content = content
                messages.append(Message(role=Role.ASSISTANT, content=content))

                tool_call = ToolCall(
                    id=f"orch_{turns}",
                    name=parsed["tool"],
                    arguments=self._normalize_structured_tool_input(
                        parsed["tool"],
                        parsed["input"],
                    ),
                )
                denial = self._check_tool_allowed(tool_call)
                if denial is not None:
                    tool_result = denial
                else:
                    tool_result = self._executor.execute(tool_call)
                all_tool_results.append(tool_result)

                if tool_result.success:
                    observation = f"Observation: {tool_result.content}"
                else:
                    observation = (
                        f"Observation: Tool '{tool_result.tool_name}' failed: "
                        f"{tool_result.content}"
                    )
                messages.append(Message(role=Role.USER, content=observation))
                continue

            # Neither -> treat content as final answer
            if not content.strip() and all_tool_results:
                lines = ["I could not complete the lookup. Tool results:"]
                for tr in all_tool_results:
                    status = "ok" if tr.success else "failed"
                    lines.append(
                        f"- {tr.tool_name}: {status} — {str(tr.content)[:200]}"
                    )
                content = "\n".join(lines)
            elif not content.strip():
                content = "I could not generate a response. Please try again."
            self._emit_turn_end(turns=turns)
            return AgentResult(
                content=content,
                tool_results=all_tool_results,
                turns=turns,
            )

        # Max turns exceeded
        return self._max_turns_result(all_tool_results, turns)

    def _normalize_structured_tool_input(
        self,
        tool_name: str,
        raw_input: str,
    ) -> str:
        """Map unambiguous structured text input to a string parameter."""
        if not raw_input:
            return "{}"

        try:
            parsed_input = json.loads(raw_input)
        except json.JSONDecodeError:
            invalid_json = True
            string_value = raw_input
        else:
            invalid_json = False
            if isinstance(parsed_input, dict):
                return raw_input
            # INPUT is a text protocol. A non-object JSON value such as 42,
            # true, null, or [1, 2] may still be the intended text for a tool's
            # string parameter. Quoted JSON strings are decoded to remove only
            # their surrounding quotes; other values retain their source text.
            string_value = parsed_input if isinstance(parsed_input, str) else raw_input

        tool_spec = None
        for candidate in reversed(self._tools):
            candidate_spec = candidate.spec
            if candidate_spec.name == tool_name:
                tool_spec = candidate_spec
                break
        if tool_spec is None:
            return raw_input

        parameters = tool_spec.parameters
        parameter_container_type = parameters.get("type")
        if parameter_container_type not in (None, "object"):
            return raw_input

        properties = parameters.get("properties", {})
        required = parameters.get("required", [])
        if not isinstance(properties, dict) or not isinstance(required, list):
            return raw_input

        if len(required) == 1 and required[0] in properties:
            parameter_name = required[0]
        elif not required and len(properties) == 1:
            parameter_name = next(iter(properties))
        else:
            return raw_input

        parameter_schema = properties[parameter_name]
        if not isinstance(parameter_schema, dict):
            return raw_input
        parameter_type = parameter_schema.get("type")
        accepts_string = parameter_type == "string" or (
            isinstance(parameter_type, list) and "string" in parameter_type
        )
        if not accepts_string:
            return raw_input

        allow_object_text = (
            tool_spec.metadata.get("structured_allow_object_text") is True
        )
        starts_like_object = raw_input.lstrip("\ufeff \t\r\n").startswith("{")
        if invalid_json and starts_like_object and not allow_object_text:
            return raw_input

        return json.dumps({parameter_name: string_value})

    @staticmethod
    def _parse_structured_response(text: str) -> dict:
        """Parse THOUGHT/TOOL/INPUT/FINAL_ANSWER from model output."""
        result = {
            "thought": "",
            "tool": "",
            "input": "",
            "final_answer": "",
        }

        thought_match = re.search(
            r"THOUGHT:\s*(.+?)(?=\nTOOL:|\nFINAL[_ ]?ANSWER:|\Z)",
            text,
            re.DOTALL | re.IGNORECASE,
        )
        if thought_match:
            result["thought"] = thought_match.group(1).strip()

        final_match = re.search(
            r"FINAL[_ ]?ANSWER:\s*(.+)",
            text,
            re.DOTALL | re.IGNORECASE,
        )
        if final_match:
            result["final_answer"] = final_match.group(1).strip()
            return result

        tool_match = re.search(r"TOOL:\s*(.+)", text, re.IGNORECASE)
        if tool_match:
            result["tool"] = tool_match.group(1).strip()

        input_match = re.search(
            r"INPUT:\s*(.+?)(?=\nTHOUGHT:|\nTOOL:|\nFINAL|\Z)",
            text,
            re.DOTALL | re.IGNORECASE,
        )
        if input_match:
            result["input"] = input_match.group(1).strip()

        return result

    # ------------------------------------------------------------------
    # Function-calling mode (original behaviour)
    # ------------------------------------------------------------------

    def _run_function_calling(
        self,
        input: str,
        context: Optional[AgentContext] = None,
        **kwargs: Any,
    ) -> AgentResult:
        self._emit_turn_start(input)

        # Build initial messages
        messages = self._build_messages(
            input,
            context,
            system_prompt=self._system_prompt,
        )

        # Get OpenAI-format tool definitions
        openai_tools = self._executor.get_openai_tools() if self._tools else []

        all_tool_results: list[ToolResult] = []
        turns = 0
        total_prompt_tokens = 0
        total_completion_tokens = 0
        promise_content = ""
        action_claim_retry_count = 0
        ACTION_CLAIM_MAX_RETRIES = 2

        for _turn in range(self._max_turns):
            turns += 1

            if is_cancelled():
                return self._cancelled_result(
                    all_tool_results,
                    turns,
                    prompt_tokens=total_prompt_tokens,
                    completion_tokens=total_completion_tokens,
                )

            if self._loop_guard:
                messages = self._loop_guard.compress_context(messages)

            # Build generate kwargs
            gen_kwargs: dict[str, Any] = {}
            if openai_tools:
                gen_kwargs["tools"] = openai_tools

            result = self._generate(messages, **gen_kwargs)

            # Accumulate token usage
            usage = result.get("usage", {})
            total_prompt_tokens += usage.get("prompt_tokens", 0)
            total_completion_tokens += usage.get("completion_tokens", 0)

            content = result.get("content", "")
            raw_tool_calls = result.get("tool_calls", [])

            if is_cancelled():
                return self._cancelled_result(
                    all_tool_results,
                    turns,
                    prompt_tokens=total_prompt_tokens,
                    completion_tokens=total_completion_tokens,
                )

            # Remember the pre-tool promise so we can detect when the model
            # repeats it instead of synthesising a final answer.
            if raw_tool_calls and not promise_content:
                promise_content = content

            # No tool calls -> check continuation, then final answer
            if not raw_tool_calls:
                content = self._check_continuation(result, messages)
                content = self._strip_think_tags(content)

                # If the model claims an action but called no tool, retry with
                # an explicit correction. This prevents hallucinated "done"
                # messages for Home Assistant and other actions. Retry up to
                # ACTION_CLAIM_MAX_RETRIES times; after that, do not return
                # the empty promise to the user.
                if (
                    action_claim_retry_count < ACTION_CLAIM_MAX_RETRIES
                    and not all_tool_results
                    and self._looks_like_action_claim(content, input)
                ):
                    action_claim_retry_count += 1
                    logger.warning(
                        "Action claim without tool call (retry %d/%d): %s",
                        action_claim_retry_count,
                        ACTION_CLAIM_MAX_RETRIES,
                        (content or "")[:200],
                    )
                    messages.append(
                        Message(role=Role.ASSISTANT, content=content or promise_content)
                    )
                    messages.append(
                        Message(
                            role=Role.USER,
                            content=(
                                "Je beweerde een actie uit te voeren, maar riep "
                                "geen tool aan. Roep de juiste tool aan of "
                                "corrigeer je antwoord. Beweer nooit een "
                                "voltooide of lopende actie zonder "
                                "tool-resultaat."
                            ),
                        )
                    )
                    continue

                # After exhausting retries, the model still promises an action
                # without calling a tool: replace the empty promise with an
                # honest message so the user is not left waiting.
                if (
                    action_claim_retry_count >= ACTION_CLAIM_MAX_RETRIES
                    and not all_tool_results
                    and self._looks_like_action_claim(content, input)
                ):
                    logger.warning(
                        "Action claim without tool call after %d retries: %s",
                        action_claim_retry_count,
                        (content or "")[:200],
                    )
                    content = (
                        "Ik heb die actie niet uitgevoerd: er is geen tool "
                        "aangeroepen. Probeer het opnieuw of geef een "
                        "duidelijkere opdracht."
                    )

                # Detect a "promise-only" answer: the model repeats its
                # pre-tool promise (or gives a trivially short one) instead
                # of synthesising the tool results. Force one final,
                # tool-free synthesis pass.
                promise_only = bool(all_tool_results) and (
                    not content.strip()
                    or content.strip() == promise_content.strip()
                    or any(
                        phrase in content.lower()
                        for phrase in (
                            "zoek nu",
                            "ik ga",
                            "ik zal",
                            "even kijken",
                            "opzoeken",
                            "i'll look",
                            "i will look",
                            "let me check",
                        )
                    )
                )
                if promise_only:
                    messages.append(
                        Message(role=Role.ASSISTANT, content=content or promise_content)
                    )
                    messages.append(
                        Message(
                            role=Role.USER,
                            content=(
                                "Now provide your final answer to the user, "
                                "synthesising the tool results above. Do not "
                                "promise further lookups."
                            ),
                        )
                    )
                    synth = self._generate(messages)
                    content = self._strip_think_tags(
                        synth.get("content", "")
                    )

                if not content.strip() and all_tool_results:
                    # The model returned nothing usable; report what the
                    # tools actually did so the user is not left waiting.
                    lines = ["I could not complete the lookup. Tool results:"]
                    for tr in all_tool_results:
                        status = "ok" if tr.success else "failed"
                        lines.append(
                            f"- {tr.tool_name}: {status} — {str(tr.content)[:200]}"
                        )
                    content = "\n".join(lines)
                elif not content.strip():
                    content = "I could not generate a response. Please try again."
                self._emit_turn_end(turns=turns, content_length=len(content))
                return AgentResult(
                    content=content,
                    tool_results=all_tool_results,
                    turns=turns,
                    metadata={
                        "prompt_tokens": total_prompt_tokens,
                        "completion_tokens": total_completion_tokens,
                        "total_tokens": total_prompt_tokens + total_completion_tokens,
                    },
                )

            # Build ToolCall objects from raw dicts
            tool_calls = [
                ToolCall(
                    id=tc.get("id", f"call_{i}"),
                    name=tc.get("name", ""),
                    arguments=tc.get("arguments", "{}"),
                )
                for i, tc in enumerate(raw_tool_calls)
            ]

            # Append assistant message with tool calls
            messages.append(
                Message(
                    role=Role.ASSISTANT,
                    content=content,
                    tool_calls=tool_calls,
                )
            )

            # Execute each tool (with loop guard check) and append results
            if self._parallel_tools and len(tool_calls) > 1:
                # Governance callbacks often wrap stateful policy engines and
                # are not assumed to be thread-safe. Evaluate them in request
                # order before dispatching the approved tool work in parallel.
                results_map: dict[int, tuple[ToolCall, ToolResult]] = {}
                approved_calls: list[ToolCall] = []
                for tc in tool_calls:
                    denial = self._check_tool_allowed(tc)
                    if denial is None:
                        approved_calls.append(tc)
                    else:
                        results_map[id(tc)] = (tc, denial)

                def _exec_tool(tc: ToolCall) -> tuple:
                    if self._loop_guard:
                        verdict = self._loop_guard.check_call(
                            tc.name,
                            tc.arguments,
                        )
                        if verdict.blocked:
                            return tc, ToolResult(
                                tool_name=tc.name,
                                content=f"Loop guard: {verdict.reason}",
                                success=False,
                            )
                    return tc, self._executor.execute(tc)

                if approved_calls:
                    with concurrent.futures.ThreadPoolExecutor(
                        max_workers=len(approved_calls),
                    ) as pool:
                        futures = {
                            pool.submit(_exec_tool, tc): tc for tc in approved_calls
                        }
                        for future in concurrent.futures.as_completed(futures):
                            tc_orig = futures[future]
                            results_map[id(tc_orig)] = future.result()

                # Append results in original order
                for tc in tool_calls:
                    _, tool_result = results_map[id(tc)]
                    all_tool_results.append(tool_result)
                    messages.append(
                        Message(
                            role=Role.TOOL,
                            content=tool_result.content,
                            tool_call_id=tc.id,
                            name=tc.name,
                        )
                    )
            else:
                # Sequential execution
                for tc in tool_calls:
                    # Governance hook check before execution
                    denial = self._check_tool_allowed(tc)
                    if denial is not None:
                        all_tool_results.append(denial)
                        messages.append(
                            Message(
                                role=Role.TOOL,
                                content=denial.content,
                                tool_call_id=tc.id,
                                name=tc.name,
                            )
                        )
                        continue

                    # Loop guard check before execution
                    if self._loop_guard:
                        verdict = self._loop_guard.check_call(
                            tc.name,
                            tc.arguments,
                        )
                        if verdict.blocked:
                            tool_result = ToolResult(
                                tool_name=tc.name,
                                content=f"Loop guard: {verdict.reason}",
                                success=False,
                            )
                            all_tool_results.append(tool_result)
                            messages.append(
                                Message(
                                    role=Role.TOOL,
                                    content=tool_result.content,
                                    tool_call_id=tc.id,
                                    name=tc.name,
                                )
                            )
                            continue

                    tool_result = self._executor.execute(tc)
                    all_tool_results.append(tool_result)

                    # Append tool response message
                    messages.append(
                        Message(
                            role=Role.TOOL,
                            content=tool_result.content,
                            tool_call_id=tc.id,
                            name=tc.name,
                        )
                    )

        # Max turns exceeded
        final_content = self._strip_think_tags(content) if content else ""
        if not final_content.strip() and all_tool_results:
            lines = [
                "I could not complete the lookup within the turn limit. "
                "Tool results:"
            ]
            for tr in all_tool_results:
                status = "ok" if tr.success else "failed"
                lines.append(
                    f"- {tr.tool_name}: {status} — {str(tr.content)[:200]}"
                )
            final_content = "\n".join(lines)
        elif not final_content.strip():
            final_content = "Maximum turns reached without a final answer."
        self._emit_turn_end(turns=turns, max_turns_exceeded=True)
        return AgentResult(
            content=final_content or "Maximum turns reached without a final answer.",
            tool_results=all_tool_results,
            turns=turns,
            metadata={
                "max_turns_exceeded": True,
                "prompt_tokens": total_prompt_tokens,
                "completion_tokens": total_completion_tokens,
                "total_tokens": total_prompt_tokens + total_completion_tokens,
            },
        )

    @staticmethod
    def _looks_like_action_claim(content: str, user_input: str) -> bool:
        """Heuristic: answer claims or promises an action, but no tool ran."""
        text = (content or "").lower()
        if not text.strip():
            return False
        user = (user_input or "").lower()

        # Phrases that promise an in-progress or completed action.
        action_phrases = (
            "ik ga", "ik zal", "ik doe", "ik archiveer", "ik verwijder",
            "ik open", "ik start", "ik stop", "ik zet", "nu alsnog", "alnog",
            "wordt nu", "doe het nu", "archiveer ze", "i will", "i'll",
            "going to", "let me", "right now", "right away",
            "gearchiveerd", "archiveren", "archiveer", "gedaan", "uitgevoerd",
            "verwijderd", "geopend", "gestart", "gestopt", "aangezet",
            "uitgezet", "toegevoegd", "opgeslagen", "bijgewerkt",
            "verstuurd", "opened", "started", "stopped", "turned on",
            "turned off", "created", "deleted", "saved", "updated", "sent",
            "called", "archived", "executed", "enabled", "disabled",
        )
        if not any(p in text for p in action_phrases):
            return False

        # Only trigger when the user asked for an action, or the answer
        # itself promises one (covers follow-up turns without action words).
        action_intent_words = (
            "open", "zet", "start", "stop", "maak", "verwijder", "update",
            "archiveer", "archive", "archief", "verplaats", "move",
            "turn on", "turn off", "enable", "disable", "create", "delete",
            "call", "roep", "stuur", "send", "schakel", "activeer",
        )
        user_action = any(w in user for w in action_intent_words)
        promise_markers = (
            "nu", "straks", "direct", "meteen", "alnog", "wordt", "zo ",
            "binnenkort", "ik ga", "ik zal", "ik doe", "ik archiveer",
            "i will", "i'll", "going to", "let me",
        )
        has_promise_marker = any(m in text for m in promise_markers)
        return user_action or has_promise_marker


__all__ = ["OrchestratorAgent"]
