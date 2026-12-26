---
title: A long result of the completion Tool failed the Run
date: 2026-12-26
category: logic-errors
module: Agent engine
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
completion decoded that envelope with the Tool's own success schema. This held while a completion Tool
only ever answered a few words, and broke once `completes` let it do ordinary work too.

## How to spot it

A key that is always there is reported missing, and the same call succeeds when it returns less.

## What would have caught it

A scenario whose completion Tool returns more than the bound. There are three now: one that finished
nothing, one that did finish, and one on a host that keeps no copy.

## Prevention

- Code that reads a recorded Tool result handles the cut form. The settled record never promises the whole.
- Judge from the stored copy, so a resumed Run decides the same as the first one.
