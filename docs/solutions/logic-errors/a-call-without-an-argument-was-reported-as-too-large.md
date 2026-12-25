---
title: A Code Mode call without an argument was reported as too large
date: 2026-12-25
category: logic-errors
module: Code Mode executors
problem_type: logic_error
component: service_layer
symptoms:
  - "The host-call-argument limit of 262144 bytes was exceeded (0 bytes observed)"
  - "A model rewrites a correct file several times, each time smaller, to get under a limit it never reached"
root_cause: logic_error
resolution_type: code_fix
severity: high
tags: [code-mode, undefined, json, model-ergonomics, limits]
---

# A Code Mode call without an argument was reported as too large

## Problem

A program that called `workspace.check()` ended with a limit error on Cloudflare. The method takes no
input, so leaving the argument out is the natural call. One real build spent about ten model calls
looking for text that was too long, because that is what the error named.

## The wrong assumption

`JSON.stringify` answers `undefined` for a missing value and for one it cannot encode. The interpreter
treated both as an argument over the byte limit, the one refusal it had at that place. This is the
mistake of [a program that returned nothing](a-program-that-returned-nothing-was-reported-as-failed.md)
once more, at the other end of the call.

## How to spot it

A limit error whose observed size is zero. A limit that was not reached is never the reason.

## What would have caught it

Conformance cases for a call without an argument and for an argument that is not JSON. The suite has
both now, for every executor.

## Prevention

- Decide what no value means before encoding, for each value that crosses the boundary.
- Give each refusal its own reason. Do not reuse the nearest one.
