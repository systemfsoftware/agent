---
"@systemfsoftware/agent": minor
---

The durable AG-UI projection carries what a host needs to render a whole conversation from AG-UI events alone. `DurableAgUiOptions` (and `DurableAgUiStreamOptions`) take three new optional fields:

- `input`: a schema and a projection for a person's recorded input. It returns the AG-UI events for that input (a user text message, for example), given the record's id, sequence, commit time, input kind, submission id and run id. Input the schema does not decode projects nothing.
- `update`: the same for an emitted agent update's value, given its update id and run id.
- `timestamps`: stamps every canonical event with its record's commit time, in epoch milliseconds, as AG-UI `timestamp`. Provisional draft events carry no timestamp.

Without them the projection is unchanged.

The settlement log now records a failed settlement's host cause. A host that stops a Run settles it `failed` with its own value as `hostFailure`; the log's `effect_agent.settlement.code` and `.message` now come from that value when it carries a `code` or `_tag`, instead of the generic `AgentRunStopped` diagnostic.
