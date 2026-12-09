---
'@systemfsoftware/agent': minor
---

Add `missingCompletion` to `AgentPolicy`. When an agent requires a completion Tool and the model answers a Turn in plain text, the Run no longer has to fail. With `MissingCompletionPolicy.make({ reminder, limit })`, the Turn's text stays in history, `reminder` follows any follow-up already queued for the Run, and the Run continues. The reminder and consecutive plain-text count survive resume. After `limit` reminders, the next plain-text Turn fails the Run, and a Turn with any Tool Call resets the count. Some providers ignore a forced `tool_choice`, so this is the only way such a Run can recover. Without the field, behaviour is unchanged.
