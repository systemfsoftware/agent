---
title: A Tool Call ID that came back stopped the Run for good
date: 2026-12-28
category: logic-errors
module: '@systemfsoftware/agent'
problem_type: logic_error
component: DurableAgentRuntime
symptoms:
  - "A durable Run fails with 'Tool Call identity is reused within a Run', and every retry fails the same way"
root_cause: wrong_assumption
resolution_type: code_fix
severity: high
tags: [tool-calls, providers, durable-run, retries]
---

# A Tool Call ID that came back stopped the Run for good

## Problem: the wrong assumption

A provider's Tool Call ID was taken to be unique within a Run, so a second call with the same ID was read as damage to the journal.

Many providers promise an ID only within one reply. They number calls from the start each time, so the same ID comes back in the next Turn and names a different call. Nothing is damaged.

The refusal also had no way out. It protects the journal from running one call twice, which is right for a call that is replayed. But the model sends the same ID again on every retry, so a host that retries the Run never gets past it.

## How to spot it

- The error repeats at a steady pace, with a model call before each one.
- The two calls that share an ID have different Tools or arguments, or belong to different Turns.
- It happens with one provider and never with another.

## What would have caught it

A scripted provider that numbers its calls from the start of each reply. Test models tend to give each call a clear, distinct ID, which is the one habit real providers do not share.

A test did pin the refusal. It described what the journal does, and never asked what the person running the agent gets.

## Invariants

- An ID that comes from outside is unique only as far as its source promises. The engine makes the Run's own IDs unique where it reads the reply, before history, events or the journal see them.
- The model sees one ID on a call and on its result.
- The journal still refuses a repeated identity, because past that point it can only mean a fault.
- An error that the same input always causes is never answered with a plain retry.
