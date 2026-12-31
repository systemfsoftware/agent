---
title: A service type was lost in the published declaration bundle
date: 2026-12-31
category: logic-errors
module: Published package declarations
problem_type: logic_error
component: build_tooling
symptoms:
  - "TS2749: 'CodeExecutor' refers to a value, but is being used as a type here"
  - "ResumableCodeExecutorService execute requirements widened to any"
root_cause: build_tooling
resolution_type: code_fix
severity: high
tags: [declarations, service, typescript, package-exports]
---

# A service type was lost in the published declaration bundle

## Problem

The packed package exported `CodeExecutor`, `CodeExecutionHost`, and `ResumableCodeExecutor` as
values but not as types. Consumers using any of them as a type failed to compile. The published
`ResumableCodeExecutorService` also miscalculated its requirement channel as `any`, which hid a
missing service from the typechecker.

## The wrong assumption

An interface and a separate default-value alias with the same exported name should survive the
declaration bundle. The bundler kept the value from the alias and dropped the interface. For a
generic reference, it substituted the value's internal name, `defaultCodeExecutionHost`, where the
type belonged.

## How to spot it

`TS2749` on an imported service name, or an executor's `execute` requirement channel resolving to
`any`. A source-tree typecheck passes because the interface is still present in source; only the
packed declarations fail.

## What would have caught it

A consumer built from the packed tarball and typechecked with `skipLibCheck: false`. It must use
each service name as a type with and without its service parameter and as a value, and assert that
`ResumableCodeExecutorService` and `CodeExecutorService` expose non-`any` requirement channels.

## Prevention

- Declare a service value under the same name as its interface:
  `export const Service: Service<never> = service()`.
- Do not split same-name type and value exports across an interface declaration and a renamed
  value export.
- Check the packed declaration surface, not only the source tree.
