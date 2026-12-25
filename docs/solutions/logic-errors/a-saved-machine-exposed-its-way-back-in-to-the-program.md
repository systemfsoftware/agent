---
title: A saved QuickJS machine exposed its way back in to the program it runs
date: 2026-12-25
category: logic-errors
module: platform-cloudflare Code Mode interpreter
problem_type: logic_error
component: service_layer
symptoms:
  - "A program could read the runtime object from globalThis and settle its own host calls"
  - "A program could overwrite its recorded outcome"
root_cause: scope_issue
resolution_type: code_fix
severity: medium
tags: [code-mode, quickjs, snapshot, isolation, cloudflare-workers]
---

# A saved QuickJS machine exposed its way back in to the program it runs

## Problem

The interpreter restores a saved machine and must find its own functions inside it, to settle the
host calls the program waits for. A value handle does not survive a restore through the public
`quickjs-wasi` API, so the runtime put its object on `globalThis` under a registered symbol.
Everything on `globalThis` is also in the program's reach.

## What didn't work

- **Returning the functions to the host and keeping the handles.** That holds for one step only. The
  next step runs in a restored machine, where those handles do not exist.
- **A hidden name or symbol.** `Reflect.ownKeys(globalThis)` lists every key, enumerable or not.

## Solution

Keep the object in a closure and define a getter for it that is not configurable. The getter calls a
host function, which answers yes only while the interpreter itself is reading the property. The answer
lives outside the machine, so the program cannot change it. Host callbacks are registered by name
again after a restore, so the same getter works in every step.

## Prevention

- Count limits and issue call ids outside the machine. The exposed object could then only mislead the
  program that used it, never raise its limits or reach a tool it was not given.
- Treat every global the runtime adds as part of the program's API. If the program must not call it,
  the host has to refuse it, not hide it.
- The workerd test `runs every program of one owner in one Worker that programs cannot escape or
  exhaust` reads the property from a program, tries to replace it, and breaks `Map.prototype` before it
  makes a call.
