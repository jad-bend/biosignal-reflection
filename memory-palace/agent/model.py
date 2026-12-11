"""A smolagents model over OpenAI's Responses API. Chat Completions rejects function tools together with a reasoning
effort on gpt-5.5, so (like the app's server/openaiProvider.ts) the agent uses /v1/responses, with store: false so
OpenAI keeps no copy of the conversation."""

from __future__ import annotations

import json

from smolagents.models import (ChatMessage, ChatMessageToolCall, ChatMessageToolCallFunction, MessageRole, Model, TokenUsage,
                               get_tool_json_schema)


class ResponsesModel(Model):
    def __init__(self, model_id: str, api_key: str, api_base: str | None = None, reasoning_effort: str | None = None,
                 max_output_tokens: int = 8000):
        super().__init__(model_id=model_id)
        from openai import OpenAI
        self.client = OpenAI(api_key=api_key, base_url=api_base)
        self.reasoning_effort, self.max_output_tokens = reasoning_effort, max_output_tokens

    @staticmethod
    def _text(content) -> str:
        if isinstance(content, str):
            return content
        return "\n".join(p.get("text", "") for p in content or [] if isinstance(p, dict) and p.get("type") == "text")

    def generate(self, messages, stop_sequences=None, response_format=None, tools_to_call_from=None, **kwargs) -> ChatMessage:
        kw = self._prepare_completion_kwargs(messages=messages, tools_to_call_from=tools_to_call_from,
                                             custom_role_conversions={MessageRole.TOOL_RESPONSE: MessageRole.USER})
        system, items = [], []
        for m in kw["messages"]:
            role, text = str(m["role"]), self._text(m.get("content"))
            if role in ("system", "developer"):
                system.append(text)
            elif text:
                items.append({"role": "assistant" if role == "assistant" else "user", "content": text})
        params = {"model": self.model_id, "instructions": "\n\n".join(system) or None, "input": items, "store": False,
                  "max_output_tokens": self.max_output_tokens}
        if self.reasoning_effort:
            params["reasoning"] = {"effort": self.reasoning_effort}
        if tools_to_call_from:
            params["tools"] = [{"type": "function", **get_tool_json_schema(t)["function"], "strict": False} for t in tools_to_call_from]
            params["tool_choice"] = "required"
        res = self.client.responses.create(**params)
        calls = [ChatMessageToolCall(id=o.call_id, type="function",
                                     function=ChatMessageToolCallFunction(name=o.name, arguments=json.loads(o.arguments or "{}")))
                 for o in res.output if getattr(o, "type", "") == "function_call"]
        u = res.usage
        return ChatMessage(role=MessageRole.ASSISTANT, content=res.output_text or "", tool_calls=calls or None, raw=None,
                           token_usage=TokenUsage(input_tokens=u.input_tokens, output_tokens=u.output_tokens) if u else None)
