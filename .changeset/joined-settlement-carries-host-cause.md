---
"@systemfsoftware/agent": patch
"@systemfsoftware/agent-testing": none
---

A Submission that joined a host Run now carries the host settlement's `hostStop` or `hostFailure`, so its canonical settlement keeps the host's own stop or failure instead of dropping the cause.
