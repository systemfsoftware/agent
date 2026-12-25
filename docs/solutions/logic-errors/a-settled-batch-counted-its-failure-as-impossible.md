---
title: A resumed Tool batch counted its own failure as impossible
date: 2026-12-25
category: logic-errors
module: "@systemfsoftware/agent"
problem_type: logic_error
component: service_layer
symptoms:
  - "A Run fails on resume with 'Run resume accounting conflicts with the pending Turn and declared Tool Calls'"
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [durable-resume, accounting, completion, tool-batch]
---

# A resumed Tool batch counted its own failure as impossible

## The wrong assumption

A resume check compared consecutive Tool failures with the Tool calls made before the pending batch. That
holds only while the batch is unfinished, because the journal counts a batch's failures once every result has
settled. A resumed batch was assumed to be unfinished. A completion result that settled before its terminal
record is the exception: the batch is whole, and its failures are already counted.

While a completion Tool had to be the only call in its batch, the settled batch held one success and no
failure, so the check never met this case. Letting other Tools share the batch made it reachable.

## How to spot it

- The Run fails without a model or Tool call, straight after a crash.
- Every result of the last batch is in the journal, and at least one is a failure.
- A rule about batch size was relaxed, and code elsewhere relied on the old size without saying so.

## What would have caught it

A crash test whose batch holds a failed call beside the completing one, stopped between the last result and the
terminal record. A batch of successes passes with or without the fault.

## Prevention

When a limit on a batch is lifted, search the resume path for sums that use the batch's size, and test each
crash point with a failure in the batch.
