"""A scripted stand-in for the model (tests, dry runs): each call returns the next list of tool calls, given as
(tool name, arguments) or a function of the messages so far that returns them. Nothing is sent anywhere."""

from __future__ import annotations

import json
from typing import Any, Callable

from smolagents.models import ChatMessage, ChatMessageToolCall, ChatMessageToolCallFunction, MessageRole, Model, TokenUsage


class ScriptedModel(Model):
    def __init__(self, script: list[list[tuple[str, dict]] | Callable[[list], list[tuple[str, dict]]]]):
        super().__init__(model_id="scripted")
        self.script, self.calls, self.seen = list(script), 0, []

    def generate(self, messages, stop_sequences=None, response_format=None, tools_to_call_from=None, **kwargs) -> ChatMessage:
        self.seen.append(messages)
        step = self.script[min(self.calls, len(self.script) - 1)]
        self.calls += 1
        calls = step(messages) if callable(step) else step
        return ChatMessage(role=MessageRole.ASSISTANT, content="", token_usage=TokenUsage(input_tokens=10, output_tokens=5),
                           tool_calls=[ChatMessageToolCall(id=f"c{self.calls}_{i}", type="function",
                                                           function=ChatMessageToolCallFunction(name=n, arguments=a))
                                       for i, (n, a) in enumerate(calls)])


def text_of(messages: list) -> str:
    """Everything the model was shown so far, as one string (to script answers that depend on tool outputs)."""
    out = []
    for m in messages:
        c = m.content if hasattr(m, "content") else m.get("content")
        out.append(c if isinstance(c, str) else json.dumps(c, default=str) if c is not None else "")
    return "\n".join(out)


