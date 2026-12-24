---
title: A refunded counter failed the check that Run counters only rise
date: 2026-12-24
category: logic-errors
module: "@systemfsoftware/agent"
problem_type: logic_error
component: service_layer
symptoms:
  - "A durable Attempt ends with OwnershipLost right after Code Mode refuses a program with CodeSourceError"
  - "The model is told the Tool outcome is unknown instead of being shown its syntax error"
root_cause: logic_error
resolution_type: code_fix
severity: high
tags: [code-mode, durable-runtime, run-continuation, refusal, ownership]
---

# A refunded counter failed the check that Run counters only rise

## Wrong assumption

Returning the Tool Call of a refused program was treated as arithmetic in the projections. The continuation check also reads that counter: it refused any continuation whose `toolCalls` was lower than the one before. So every refusal in a durable Run failed its own append.

The engine tests for the refund passed, because an in-memory Run writes no continuation.

## How to spot it

`OwnershipLost` is not always a lost owner. When an append fails for a reason that leaves the write in doubt, `RunStorage` releases the owner before it returns, and the next write reports `OwnershipLost`. The first error is gone from the logs. If nothing closed the thread and no other Attempt claimed it, look for the append that failed just before.

## Invariants

- A Turn returns the Tool Calls of its refused programs once, when all of its results are accounted. That is the only step in which `toolCalls` may fall.
- The journal and the continuation return them at the same step. A journal that returns them while a sibling call is still open disagrees with the continuation, and the resumed batch returns them a second time.

## What would have caught it

A durable Run in which one program is refused and the next one runs. A change to what a counter means needs a test through the durable runtime, not only the engine.
