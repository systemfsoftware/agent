---
title: Provider usage components can exceed their reported totals
date: 2026-12-20
category: logic-errors
module: "@systemfsoftware/agent"
problem_type: logic_error
component: service_layer
symptoms:
  - "A completed model response fails with ModelProtocolError: Model response usage fields and derived totals must be non-negative safe integers"
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [usage-accounting, provider-usage, reasoning-tokens, model-protocol]
---

# Provider usage components can exceed their reported totals

## Wrong assumption

Provider usage was assumed to satisfy the additive invariant as soon as it is decoded: every component is
non-negative and no component exceeds its reported total. An OpenAI-compatible response can complete and
still carry contradictory usage, such as `reasoning_tokens` above `completion_tokens` or `cached_tokens`
above `prompt_tokens`. The OpenAI-compatible adapter derives the text component as completion minus
reasoning, so that contradiction arrives in `@systemfsoftware/agent`'s `AgentRuntime` as a negative
component, and the runtime rejects the whole completed response.

## How to spot it

An `AgentRuntime` `ModelProtocolError` reporting `Model response usage fields and derived totals must be
non-negative safe integers` after the model response finished, not during the request. Compare the
provider's totals with its detail fields: a derived component going negative, such as text = completion -
reasoning, points at the raw provider payload rather than at the runtime's arithmetic. A successful
provider call should not fail because one reported total and its component disagree.

## What would have caught it

A decode check using a completed response whose usage reports a component above its total, with reasoning
above completion or cached input above prompt total, would fail and name the invariant. Validating raw
provider fields against their totals before deriving components, or rebuilding a negative remainder only
when a component exceeded its total, would catch the shape without hiding unrelated negative values.
