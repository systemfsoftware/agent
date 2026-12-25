---
'@systemfsoftware/agent-platform-cloudflare': patch
'@systemfsoftware/agent-platform-bun': patch
'@systemfsoftware/agent-testing': patch
---

A Code Mode program that returns nothing now completes with `null` and keeps its logs. It used to
fail as if it had returned a value that is not JSON.
