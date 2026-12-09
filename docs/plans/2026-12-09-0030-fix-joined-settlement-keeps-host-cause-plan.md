---
title: "fix(agent): a joined settlement carries the host's stop and failure"
status: active
date: 2026-12-09
issue: YOU-2326
---

# A joined settlement carries the host's stop and failure

One-unit bounded-defect plan (EXEC-19): cause proven by a code read, one package, no contract change.

## Evidence

`settleOneJoined` (`packages/effect-agent/src/durable/DurableAgentRuntime.ts:3627`) copies the host
`outcome` and `result` onto a joined submission but neither `hostStop` nor `hostFailure`.
`settleRun` (same file, ~3734 and ~3750) already copies `hostStop` for a `stopped` outcome and
`hostFailure` for a `failed` outcome. Consumers (`DurableAgUi.ts` `settleStopped`, ~875) read
`hostStop` to emit `RUN_ERROR` with the stop's code; a joined record without it renders as a
person's cancellation ("Stopped."). Found by younna-ai YOU-2325 (#6479), filed as YOU-2326.

## Package and surface

`@systemfsoftware/agent` (`packages/effect-agent`), `settleOneJoined` only. The joined submission
record already has optional `hostStop`/`hostFailure` fields (line ~1152-1156); no schema change.

### PR1. Copy hostStop and hostFailure onto the joined submission

Mirror `settleRun`'s spreads in `settleOneJoined`: `stopped` → `hostStop`, `failed` with a
`hostFailure` → `hostFailure`. Add one test: a submission joined to a host run that stops with a
`hostStop` settles carrying that `hostStop`, and one joined to a failed run carries its `hostFailure`.
Ship a changeset (patch).

## Done when

`pnpm --filter @systemfsoftware/agent typecheck` and its tests pass, the new test fails on the
unmodified `settleOneJoined` and passes after, and the PR merges.
