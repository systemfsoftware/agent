---
title: Reuse committed compaction when a durable Attempt resumes
date: 2026-12-23
category: logic-errors
module: "@systemfsoftware/agent"
problem_type: logic_error
component: service_layer
symptoms:
  - "A durable Run that committed compaction before a failed model call fails on resume with CompactionError: Compaction is already committed for this Turn and kind"
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [compaction, durable-resume, run-journal, idempotency]
---

# Reuse committed compaction when a durable Attempt resumes

## Wrong assumption

A replacement Attempt was assumed to recreate pre-call compaction state by observing the journal's compacted view and deciding the same compaction again. The journal comment described that as replaying the batch identity, but `commitCompaction` refuses a second record for an already known `compactionRecordId`, and the interpreter starts every Attempt with `initialCompactionState`. Recovery therefore failed on the compaction record it had committed itself.

The durable journal is the authority for a resumed Turn's compaction allowance. The Attempt must restore the committed kinds, summary-call count, and the already-cleared Tool-result boundary before deciding any further compaction, while `commitCompaction` keeps refusing a real duplicate inside one Attempt. Without the cleared boundary, the default compactor sees cleared results as still eligible and yields `clear-tool-results` again, failing on its own committed kind.

Rollover requests follow `compactContext`'s replacement rule: a requested rollover is skipped only when `summarize` or `rollover` already applied for that Turn. A committed `clear-tool-results` compaction does not suppress a requested rollover; a committed `summarize` compaction does. A pending Tool batch does not restore compaction kinds because its model call already happened; its following Turn cannot have a committed compaction before the batch settles. Both resumed pressure paths use the same rule: a committed clear blocks a repeated prune when token pressure forbids summary or the compactor mode is `prune`, while a still-over-limit context may take one different-kind pass.

## How to spot it

- A resumed Run fails with a `CompactionError` saying compaction is already committed for this Turn and kind after a crash between the compaction append and the model call, including a provider alarm retry.
- The journal projection already carries a compacted view, yet the Attempt still invokes the compactor or attempts another canonical append for the same Turn and kind.
- The failure reaches `commitCompaction` through a changed kind after a committed `clear-tool-results`, a rollover request, or a still-over-limit resumed Turn.
- A pending Tool batch is not this fault: it resumes the declared Tool call without a model call, so it has no compaction decision for that Turn.

## What would have caught it

A durable runtime test that crashes an Attempt immediately after a compaction record commits and before the model call, then resumes it and asserts the Run completes with one record of that kind, no second summary call, and no duplicate usage. Cover all three kinds and a changed kind on resume. Also assert a real duplicate decision inside one Attempt still fails, a requested rollover after committed `clear-tool-results` runs, a requested rollover after committed `summarize` is skipped and the Run continues, and a resumed Turn still over its actual limit can use one different kind without looping. The reproducing scenario needs the default compactor and at least two already-cleared Tool results: prune-then-summarize still over target, token-budget `prune` exhaustion, and transient-context pressure on resume.
