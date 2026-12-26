---
title: A failed tool call reached the program without its message
date: 2026-12-26
category: logic-errors
module: "@systemfsoftware/agent: AgentRuntime, CodeMode"
problem_type: logic_error
component: service_layer
symptoms:
  - "A program catches a declared failure and sees only its fields, never its message"
  - "A model repeats a refused call because the refusal does not say what to do instead"
root_cause: wrong_api
resolution_type: code_fix
severity: medium
tags: [code-mode, tool-failure, schema, tagged-error]
---

# A failed tool call reached the program without its message

## The wrong assumption

"Encoding an error keeps what it says." A schema encodes the declared fields. A `Schema.TaggedError` class that computes
its `message` in a getter has no such field, so the encoded failure held the tag and the data and no sentence.

An application can hide this by declaring `message` as a field on each class. That repairs one class at a time, and the
next class loses its message again. `ToolFailureMessage`, exported by `@systemfsoftware/agent/durable-step`, turns it on
for a whole Tool. It stays off otherwise: the failure's schema decides what leaves the handler, and a computed message
can hold data the schema left out.

## How to spot it

- The error reads well in logs and in tests that inspect the class, and the model's transcript shows only `_tag` and data.
- An application starts to add `message` fields to error classes for the model's sake.

## What would have caught it

- A test that reads the failure as the program catches it, not as the handler raised it.
