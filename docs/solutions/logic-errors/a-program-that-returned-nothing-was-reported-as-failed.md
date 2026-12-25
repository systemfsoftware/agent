---
title: A Code Mode program that returned nothing was reported as failed
date: 2026-12-25
category: logic-errors
module: Code Mode executors
problem_type: logic_error
component: service_layer
symptoms:
  - "A program that logged its answer failed with 'The program must return a JSON value'"
  - "A program that wrote and did not return lost its writes in a host that keeps changes only on success"
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [code-mode, undefined, json, model-ergonomics]
---

# A Code Mode program that returned nothing was reported as failed

## Problem

The executors (`dynamicWorkerCodeExecutorLayer` in `@systemfsoftware/agent-platform-cloudflare`,
`microVmCodeExecutorLayer` in `@systemfsoftware/agent-platform-bun`, and the test executor in
`@systemfsoftware/agent-testing`) treated `undefined` like a function or a cyclic object: a result that is not JSON. A
model often writes a program for its effect or its logs and leaves out `return`. The program did what
it was asked, and the model was told that it failed.

## The wrong assumption

`JSON.stringify` answers `undefined` both for a value it cannot encode and for no value at all. One
check on the encoded text therefore joined two different cases: a mistake worth reporting, and an
ordinary function with nothing to say.

## How to spot it

- Tool failures whose logs already hold the answer.
- The next step repeats the same work and only adds `return`.
- A shared conformance suite that tests a bad result with a function and never with a missing one.

## What would have caught it

- A conformance case for a program without `return`. The suite has one now, for every executor.
- Reading a real model's steps after a change of executor. Scripted programs always return something,
  because their authors know the contract.

## Prevention

Decide what no value means before encoding, not after.
