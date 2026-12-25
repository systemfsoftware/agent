---
title: A type stripper added helper functions before the program
date: 2026-12-25
category: logic-errors
module: "@systemfsoftware/agent-platform-cloudflare"
problem_type: logic_error
component: service_layer
symptoms:
  - "A Code Mode program that uses ?. or ?? fails with 'The program must return a JSON value', without one host call"
root_cause: logic_error
resolution_type: code_fix
severity: high
tags: [code-mode, sucrase, optional-chaining, normalization]
---

# A type stripper added helper functions before the program

## The wrong assumption

`dynamicWorkerCodeExecutorLayer` removes TypeScript annotations from a program before it runs. The stripper was
assumed to remove types and nothing else. By default it also rewrites newer JavaScript, `?.` and `??` among it,
into helper functions that it writes before the program.

A program is one function expression. With helpers in front it is several statements, and the step that follows
wraps several statements into a new function that returns the last one. The interpreter then called the wrapper and
got the program back, uncalled, as its result.

## How to spot it

- The failure names the result, yet no host call was made and no log was written.
- The program ends in milliseconds, before work that should take seconds.
- Removing one operator, far from the return, makes it pass.

## What would have caught it

- A conformance case that uses the operators models write most. The suite tested values, limits and failures, and
  every program in it was plain enough to pass through the stripper unchanged.
- Reading the text the interpreter received instead of the text the model sent.

## Prevention

When a tool is chosen to remove one thing, turn off everything else it does, and test with input that would show it.
