---
"@systemfsoftware/agent": minor
---

`DurableAgUiOptions` and `DurableAgUiStreamOptions` take `facts: true`, which adds three AG-UI `CUSTOM` events so a host can read a whole thread from the projection alone:

- `effect_agent.model_response` `{ runId, turnId, turn, usage: [{ provider, model }] }`, emitted after `STEP_STARTED` and before the turn's text, reasoning and tool calls.
- `effect_agent.abort_requested` `{ submissionId, reason }`.
- `effect_agent.submission_settled` `{ submissionId, outcome, runId? }`, emitted before the run's finish or error event.

Without the option, the projection is unchanged.
