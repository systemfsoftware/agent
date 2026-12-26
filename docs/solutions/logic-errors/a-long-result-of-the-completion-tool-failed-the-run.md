---
title: A long result of the completion Tool failed the Run
date: 2026-12-26
category: logic-errors
module: "@systemfsoftware/agent, AgentRuntime"
problem_type: logic_error
component: service_layer
symptoms:
  - "Completion Tool result failed canonical decoding: Missing key"
  - "A Run fails on its first Turn, only when a Tool printed a lot"
root_cause: logic_error
resolution_type: code_fix
severity: high
tags: [completion, tool-result-bounds, truncation, code-mode]
---

# A long result of the completion Tool failed the Run

## Problem

With one Code Mode tool as both the working tool and the completion Tool, a program that printed more
than `toolResultBounds` ended the whole Run with a decoding error. The program had finished nothing. It
had only listed too much.

## The wrong assumption

The bound replaces a long result with an envelope of its head, its tail and the id of the full copy. The
completion decoded that envelope (`TruncatedToolResult`) with the Tool's own success schema. This held while a completion Tool
only ever answered a few words, and broke once `completes` let it do ordinary work too.

## How to spot it

A key that is always there is reported missing, and the same call succeeds when it returns less.

## What would have caught it

A case whose completion Tool returns more than `ToolResultBounds` allows. `context-economics.test.ts` has
them now: finished nothing, finished, no copy kept, a copy that cannot be read, and pages that do not move on.

## Prevention

- Code that reads a recorded Tool result handles the cut form. The settled record never promises the whole.
- "No copy was kept" is a fact in the record and is the same on every resume. "The copy cannot be read" is
  a failure of `ToolResultStorage`: report it, and never read it as "did not finish".
