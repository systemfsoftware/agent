---
"@systemfsoftware/agent": minor
---

Add `DurableAgUiOptions.stop`, which projects a host-halted settlement's durable `hostStop` through the consumer's schema and plain-words copy as a `RUN_ERROR` with its code and retryability instead of a bare cancelled finish; a failed settlement carries its provider reason's own retryability in the durable failure diagnostic. Write one structured log line per committed settlement, and record generic token usage and cache-token counts as `gen_ai.usage.*` attributes on model spans.
