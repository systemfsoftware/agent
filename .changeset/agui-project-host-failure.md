---
"@systemfsoftware/agent": patch
---

`DurableAgUiOptions.stop` now also projects a failed settlement's durable `hostFailure`, so a host that stops a Run with `AgentRunStopped` (which settles failed) shows its own code, message and retryability on `RUN_ERROR` instead of the generic `AgentRunStopped` diagnostic. A host failure the schema does not decode keeps the diagnostic projection.
